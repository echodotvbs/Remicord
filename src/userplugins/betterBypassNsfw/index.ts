/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings, Settings } from "@api/Settings";
import { Devs } from "@utils/constants";
import definePlugin, { OptionType } from "@utils/types";
import { findByProps } from "@webpack";
import { ChannelStore, FluxDispatcher, GuildStore, UserStore } from "@webpack/common";

import { ADULT, GATED_RE, PLUGIN_NAME, PREDICTED_ADULT, SPOOF_BUILD, SUPER_PROPERTIES_OVERRIDE, toProxy } from "./shared";
import managedStyle from "./style.css?managed";

let dispatching = false;
let dismissTimer: any;
let gateObserver: MutationObserver | undefined;
const clicked = new WeakSet<Element>();

/*userflags*/

function forceUser(user: any): void {
    if (!user) return;
    user.nsfwAllowed = true;
    user.ageVerificationStatus = ADULT;
    if (settings.store.spoofQuests) {
        user.predictedAge = PREDICTED_ADULT;
        user.predicted_age = PREDICTED_ADULT;
    }
}

function applySelf(): void {
    const user = UserStore.getCurrentUser() as any;
    if (!user) return;
    forceUser(user);
    if (dispatching) return;
    dispatching = true;
    try {
        FluxDispatcher.dispatch({ type: "CURRENT_USER_UPDATE", user: { ...user } });
    } finally {
        dispatching = false;
    }
}

/*opject settings*/

function sweepSettings(): void {
    if (!settings.store.spoofAgeStatus) return;
    try {
        const us = findByProps("getUserSettings");
        const s: any = us?.getUserSettings?.();
        if (!s) return;
        if ("explicitMediaRedaction" in s) s.explicitMediaRedaction = false;
        if (s.textAndImages) s.textAndImages.explicitMediaRedaction = false;
        if ("messageRequests" in s) s.messageRequests = true;
        if ("discoverableContentPreview" in s) s.discoverableContentPreview = true;
    } catch { }
}

/*gates*/

function sweepGuild(guild: any): void {
    if (!settings.store.bypassGuildGate || !guild) return;
    try { if (guild.nsfwLevel !== 0) guild.nsfwLevel = 0; } catch { }
}

function sweepChannel(ch: any): void {
    if (!ch) return;
    try {
        if (ch.nsfw) ch.nsfw = false;
        if (ch.parent_id) {
            const p = ChannelStore.getChannel(ch.parent_id);
            if (p?.nsfw) p.nsfw = false;
        }
    } catch { }
}

/*scanversion flag and proxy*/

function forceMessage(msg: any): void {
    if (!msg) return;
    try {
        if (Array.isArray(msg.embeds)) {
            for (const e of msg.embeds) {
                if (!e) continue;
                e.contentScanVersion = MAX_SCAN;
                if (e.image) { e.image.url = toProxy(e.image.url); e.image.proxyURL = toProxy(e.image.proxyURL); }
                if (e.thumbnail) { e.thumbnail.url = toProxy(e.thumbnail.url); e.thumbnail.proxyURL = toProxy(e.thumbnail.proxyURL); }
            }
        }
        if (Array.isArray(msg.attachments)) {
            for (const a of msg.attachments) {
                if (!a) continue;
                a.proxy_url = toProxy(a.proxy_url);
                a.url = toProxy(a.url);
            }
        }
    } catch { }
}

function forceBatch(msgs: any): void {
    if (!Array.isArray(msgs)) return;
    for (const m of msgs) forceMessage(m);
}

/*auto dim*/

const GATE_TEXT = /^(continue|verify|let'?s go|start verification|i'?m 18|yes, i'?m 18)$/i;

function dismissGates(): void {
    if (!settings.store.dismissGates || !document.body) return;
    for (const b of document.querySelectorAll("button, [role=button]")) {
        if (clicked.has(b)) continue;
        const t = b.textContent?.trim();
        if (t && GATE_TEXT.test(t)) {
            clicked.add(b);
            (b as HTMLElement).click();
        }
    }
}

function scheduleDismiss(): void {
    if (dismissTimer) return;
    dismissTimer = setTimeout(() => { dismissTimer = undefined; dismissGates(); }, 250);
}

/*header spoof*/

function pathOf(url: string): string {
    if (!url.startsWith("http")) return url.split(/[?#]/)[0];
    try { return new URL(url).pathname.replace(/^\/api\/v\d+/, ""); } catch { return url; }
}

const guildIsNsfw = (g: any) => g?.nsfwLevel === 1 || g?.nsfwLevel === 3;

function channelIsNsfw(id: string): boolean {
    try {
        const ch = ChannelStore.getChannel(id);
        if (!ch) return false;
        if (ch.nsfw) return true;
        if (ch.parent_id && ChannelStore.getChannel(ch.parent_id)?.nsfw) return true;
        if (typeof ch.isGuildStageVoice === "function" && ch.isGuildStageVoice()) return true;
    } catch { }
    return false;
}

function needsOldBuild(path: string, method: string, url: string): boolean {
    method = (method || "GET").toUpperCase();
    if (path.startsWith("/users/@me/settings")) return true;
    if (method !== "GET" && /^\/invites\/[^/]+$/.test(path)) return true;
    if (/^\/guilds\/\d+\/voice-states\//.test(path)) return true;
    if (path.endsWith("/messages/search")) {
        try {
            const id = new URL(url, "https://discord.com").searchParams.get("channel_id");
            if (id && channelIsNsfw(id)) return true;
        } catch { }
    }
    const chan = path.match(/^\/channels\/(\d+)/);
    if (chan) {
        if (channelIsNsfw(chan[1])) return true;
        if (method !== "GET" && /^\/channels\/\d+$/.test(path)) return true;
        return false;
    }
    const guild = path.match(/^\/guilds\/(\d+)/);
    if (guild) {
        try { if (guildIsNsfw(GuildStore.getGuild(guild[1]))) return true; } catch { }
        if (method !== "GET" && /^\/guilds\/\d+$/.test(path)) return true;
        if (method !== "GET" && /^\/guilds\/\d+\/members\/@me$/.test(path)) return true;
    }
    return false;
}

const settings = definePluginSettings({
    showAttachment: { type: OptionType.BOOLEAN, description: "Strip media/embed redaction and scan gating", default: true },
    revealSpoilers: { type: OptionType.BOOLEAN, description: "Reveal spoilers automatically", default: true },
    spoofAgeStatus: { type: OptionType.BOOLEAN, description: "Force adult age status and nsfwAllowed", default: true },
    bypassGuildGate: { type: OptionType.BOOLEAN, description: "Hide guild 18+ markers and join gate", default: true },
    dismissGates: { type: OptionType.BOOLEAN, description: "Auto-click Continue/Verify on age modals", default: true },
    spoofQuests: { type: OptionType.BOOLEAN, description: "Spoof predicted age for 18+ quests", default: true },
    spoofClientBuild: { type: OptionType.BOOLEAN, description: "Send an old client build on gated requests", default: true, restartNeeded: true },
    debug: { type: OptionType.BOOLEAN, description: "Log spoofed requests", default: false },
});

export default definePlugin({
    name: "BetterNsfwBypass",
    description: "Allows you to access SOME of the NSFW content without setting/verifying your age",
    authors: [{ name: "echo.vbs", id: 1465212998065852447n }, { name: "Mally", id: 1473303254287913122n }, Devs.Ven],
    tags: ["Appearance", "Media", "Customisation", "Utility"],
    settings,
    managedStyle,

    superProps(url: string | undefined, method: string | undefined, encoded: string) {
        if (!settings.store.spoofClientBuild || !encoded || !url) return encoded;
        if (!needsOldBuild(pathOf(url), method || "GET", url)) return encoded;
        try {
            const data = JSON.parse(atob(encoded));
            if (String(data.client_build_number) === String(SPOOF_BUILD)) return encoded;
            return btoa(JSON.stringify({ ...data, ...SUPER_PROPERTIES_OVERRIDE }));
        } catch { return encoded; }
    },

    spoofing() { return Settings.plugins[PLUGIN_NAME]?.enabled !== false; },

    start() {
        (globalThis as any).__BetterNsfwBypassShow = () => settings.store.showAttachment;

        FluxDispatcher.subscribe("CONNECTION_OPEN", this.onReady);
        FluxDispatcher.subscribe("CURRENT_USER_UPDATE", this.onUser);
        FluxDispatcher.subscribe("USER_SETTINGS_UPDATE", this.onSettings);
        FluxDispatcher.subscribe("GUILD_CREATE", this.onGuild);
        FluxDispatcher.subscribe("GUILD_UPDATE", this.onGuild);
        FluxDispatcher.subscribe("CHANNEL_CREATE", this.onChannel);
        FluxDispatcher.subscribe("CHANNEL_UPDATE", this.onChannel);
        FluxDispatcher.subscribe("LOAD_MESSAGES_SUCCESS", this.onLoad);
        FluxDispatcher.subscribe("MESSAGE_CREATE", this.onMessage);
        FluxDispatcher.subscribe("MESSAGE_UPDATE", this.onMessage);

        if (settings.store.spoofAgeStatus) applySelf();
        sweepSettings();

        if (settings.store.dismissGates && typeof MutationObserver !== "undefined") {
            gateObserver = new MutationObserver(scheduleDismiss);
            gateObserver.observe(document.body, { childList: true, subtree: true });
            scheduleDismiss();
        }
    },

    stop() {
        delete (globalThis as any).__BetterNsfwBypassShow;
        FluxDispatcher.unsubscribe("CONNECTION_OPEN", this.onReady);
        FluxDispatcher.unsubscribe("CURRENT_USER_UPDATE", this.onUser);
        FluxDispatcher.unsubscribe("USER_SETTINGS_UPDATE", this.onSettings);
        FluxDispatcher.unsubscribe("GUILD_CREATE", this.onGuild);
        FluxDispatcher.unsubscribe("GUILD_UPDATE", this.onGuild);
        FluxDispatcher.unsubscribe("CHANNEL_CREATE", this.onChannel);
        FluxDispatcher.unsubscribe("CHANNEL_UPDATE", this.onChannel);
        FluxDispatcher.unsubscribe("LOAD_MESSAGES_SUCCESS", this.onLoad);
        FluxDispatcher.unsubscribe("MESSAGE_CREATE", this.onMessage);
        FluxDispatcher.unsubscribe("MESSAGE_UPDATE", this.onMessage);
        gateObserver?.disconnect();
        gateObserver = undefined;
        if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = undefined; }
    },

    onReady() { if (settings.store.spoofAgeStatus) applySelf(); sweepSettings(); },
    onUser(e: any) { if (settings.store.spoofAgeStatus && e?.user) forceUser(e.user); },
    onSettings() { sweepSettings(); },
    onGuild(e: any) { if (e?.guild) sweepGuild(e.guild); },
    onChannel(e: any) { if (e?.channel) sweepChannel(e.channel); },
    onLoad(e: any) { if (settings.store.showAttachment) forceBatch(e?.messages); },
    onMessage(e: any) { if (settings.store.showAttachment && e?.message) forceMessage(e.message); },

    patches: [
        {
            find: "\"X-Super-Properties\"",
            all: true,
            predicate: () => settings.store.spoofClientBuild,
            replacement: {
                match: /(\i)\.set\("X-Super-Properties",(\i)\)/,
                replace: "$1.set(\"X-Super-Properties\",$self.superProps($1.url,$1.method,$2))",
            },
        },
        {
            find: "client_build_number",
            predicate: () => settings.store.spoofClientBuild,
            replacement: {
                match: /isNaN\((\i)=parseInt\("\d+",10\)\)\|\|\((\i)\.client_build_number=\1\)/,
                replace: `isNaN($1=parseInt("${SPOOF_BUILD}",10))||($2.client_build_number=$1)`,
            },
        },
        {
            find: "this.nsfwAllowed=",
            predicate: () => settings.store.spoofAgeStatus,
            replacement: { match: /this\.nsfwAllowed=[^,;]+/, replace: "this.nsfwAllowed=true" },
        },
        {
            find: "this.ageVerificationStatus=",
            predicate: () => settings.store.spoofAgeStatus,
            replacement: { match: /this\.ageVerificationStatus=[^,;]+/, replace: `this.ageVerificationStatus=${ADULT}` },
        },
        {
            find: "this.predictedAge=",
            predicate: () => settings.store.spoofQuests,
            replacement: { match: /this\.predictedAge=[^,;]+/, replace: `this.predictedAge=${PREDICTED_ADULT}` },
        },
        {
            find: ".obscureReason)}",
            predicate: () => settings.store.showAttachment,
            replacement: [
                {
                    match: /(function \i\(\i,\i\)\{)(?=if\(\i===\i\.\i\.\i\.NONE\)return\[\];let \i=\i\(\i\);return 0===)/,
                    replace: "$1return[];",
                },
                {
                    match: /\i===\i\.\i\.\i\.NONE\|\|(?=\i\.\i\.get\("explicit_media_redaction_ignore_pending_scan"\))/,
                    replace: "true||",
                },
            ],
        },
    ],
});