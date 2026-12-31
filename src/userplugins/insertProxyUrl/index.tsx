/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import { Settings, SettingsStore } from "@api/Settings";
import { insertTextIntoChatInputBox } from "@utils/discord";
import { Logger } from "@utils/Logger";
import { relaunch } from "@utils/native";
import definePlugin from "@utils/types";
import { Alerts, Menu, RestAPI, showToast } from "@webpack/common";

const logger = new Logger("InsertProxyUrl");

const HOSTS = ["cdn.discordapp.com", "media.discordapp.net"];
const EXTERNAL_HOST = /^images-ext-\d+\.discordapp\.net$/;
const EXTERNAL_PATH = /^\/external\/[^/]+\/(?:(%3F[^/]*)\/)?(https?)\/(.+)$/i;
const ATTACHMENT_PATH = /^\/(?:ephemeral-)?attachments\/\d+\/\d+\/[^/]+$/;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|avif)$/i;
const AV_FILE = /\.(?:mp4|webm|mov|mp3|ogg|wav|flac|m4a)$/i;
const DISCORD_PARAMS = ["ex", "is", "hm", "format", "quality", "width", "height"];
const MEDIA_SELECTOR = "video, audio, source, img, a[href]";
const MESSAGE_BOUNDARY = "[id^='message-accessories'], [id^='message-content'], li";
const ENABLED_PATH = "plugins.InsertProxyUrl.enabled";

interface MediaEntry {
    link: string;
    keys: Set<string>;
}

const isUrl = (raw: unknown): raw is string => typeof raw === "string" && URL.canParse(raw);
const isWebUrl = (raw: unknown): raw is string => isUrl(raw) && /^https?:/i.test(raw);
const isImagePath = (raw: unknown) => isUrl(raw) && IMAGE_FILE.test(new URL(raw).pathname);

function parseAttachmentUrl(raw: unknown) {
    if (!isUrl(raw)) return null;

    const url = new URL(raw);
    return HOSTS.includes(url.hostname) && ATTACHMENT_PATH.test(url.pathname) ? url : null;
}

const isDiscordMedia = (raw: unknown): raw is string =>
    isUrl(raw) && (!!parseAttachmentUrl(raw) || EXTERNAL_HOST.test(new URL(raw).hostname));

// the field name differs between attachments, embeds and components
function getProxy(media: any): string | undefined {
    const proxy = media?.proxy_url ?? media?.proxyURL ?? media?.proxyUrl;
    if (isWebUrl(proxy)) return proxy;

    // some thumbnails only carry the proxied link in `url`
    return isDiscordMedia(media?.url) ? media.url : undefined;
}

// only images get the proxy link, everything else keeps its original host
function pickLink(media: any, isImage: boolean) {
    const proxy = getProxy(media);
    const original = isWebUrl(media?.url) ? media.url : undefined;

    return isImage ? proxy ?? original : original ?? proxy;
}

// recovers the original link from an external proxy link to video or audio
function unproxyExternal(raw: string) {
    const url = new URL(raw);
    if (!EXTERNAL_HOST.test(url.hostname) || !AV_FILE.test(url.pathname)) return raw;

    const match = EXTERNAL_PATH.exec(url.pathname);
    if (!match) return raw;

    const [, query = "", scheme, rest] = match;
    return `${scheme}://${rest}${decodeURIComponent(query)}`;
}

// climbs from the click to the closest media, since video controls cover the video itself
function getNearbyElements(target: Element) {
    for (let el: Element | null = target; el && !el.matches(MESSAGE_BOUNDARY); el = el.parentElement) {
        const media = [...el.querySelectorAll(MEDIA_SELECTOR)];
        if (el.matches(MEDIA_SELECTOR)) media.unshift(el);
        if (media.length) return [target.closest("a"), ...media];
    }

    return [target.closest("a")];
}

function getClickedUrls({ itemSrc, itemHref, src, mediaItem, target }: any) {
    const urls = [itemSrc, itemHref, src, mediaItem?.proxyUrl, mediaItem?.url];

    if (target instanceof Element) {
        for (const el of getNearbyElements(target)) {
            urls.push(el?.getAttribute("src"), el?.getAttribute("href"), el?.getAttribute("poster"));
        }
    }

    return urls.filter(isUrl);
}

// ignores signatures and resize params so different variants of one file match
function toKey(raw: string) {
    const url = new URL(raw);

    if (HOSTS.includes(url.hostname) || EXTERNAL_HOST.test(url.hostname)) {
        DISCORD_PARAMS.forEach(param => url.searchParams.delete(param));
        url.hostname = HOSTS.includes(url.hostname) ? HOSTS[0] : "images-ext.discordapp.net";
    }

    return url.href;
}

function getMediaEntries(message: any) {
    const entries = new Map<string, MediaEntry>();

    function add(link: string | undefined, ...aliases: unknown[]) {
        if (!link) return;

        const key = toKey(link);
        const entry = entries.get(key) ?? { link, keys: new Set([key]) };
        aliases.filter(isUrl).forEach(alias => entry.keys.add(toKey(alias)));
        entries.set(key, entry);
    }

    // components nest media at varying depths (galleries, sections, containers, files)
    function addComponents(node: any) {
        if (!node || typeof node !== "object") return;

        if (node.proxy_url || node.proxyURL || node.proxyUrl) {
            const isImage = node.contentType?.startsWith("image/") ?? isImagePath(node.url);
            add(pickLink(node, isImage), node.url, getProxy(node));
        } else {
            Object.values(node).forEach(addComponents);
        }
    }

    const sources = [message, ...message.messageSnapshots?.map(s => s.message) ?? []];

    for (const { attachments, embeds, components } of sources) {
        for (const a of attachments ?? []) {
            const isImage = a.content_type?.startsWith("image/") ?? IMAGE_FILE.test(a.filename ?? "");
            add(pickLink(a, isImage), a.url, getProxy(a));
        }

        for (const embed of embeds ?? []) {
            const { video, image, thumbnail, images } = embed;
            const hasVideo = !!getProxy(video);

            // a video's thumbnail is its poster, not a separate file
            if (hasVideo) add(pickLink(video, false), video.url, getProxy(video), thumbnail?.url, thumbnail?.proxyURL, embed.url);

            for (const media of [image, hasVideo ? null : thumbnail, ...images ?? []]) {
                if (getProxy(media)) add(pickLink(media, true), media.url, getProxy(media), embed.url);
            }
        }

        addComponents(components);
    }

    return [...entries.values()];
}

function findLinks(props: any): string[] {
    const clicked = getClickedUrls(props);
    const entries = props.message ? getMediaEntries(props.message) : [];

    for (const url of clicked) {
        const key = toKey(url);
        const match = entries.find(e => e.keys.has(key));
        if (match) return [match.link];
    }

    // the image viewer has no message data, so work from its source
    const direct = clicked.find(isDiscordMedia);
    if (direct) return [unproxyExternal(direct)];

    // nothing specific was clicked, so offer everything on the message
    return entries.map(e => e.link);
}

const getExpiry = (url: URL) => parseInt(url.searchParams.get("ex") ?? "0", 16) * 1000;

async function requestFreshUrl(url: URL) {
    try {
        // sent without the old signature so Discord signs it again
        const { body } = await RestAPI.post({
            url: "/attachments/refresh-urls",
            body: { attachment_urls: [`https://cdn.discordapp.com${url.pathname}`] }
        });
        return parseAttachmentUrl(body.refreshed_urls?.[0]?.refreshed);
    } catch (e) {
        logger.warn("Failed to refresh attachment URL", e);
        return null;
    }
}

function toShareUrl(url: URL) {
    // media.discordapp.net links can't be downloaded from the embed, cdn ones still preview fine
    const link = new URL(url.pathname, "https://cdn.discordapp.com");

    // drops resize/format params so the link points to the original file
    for (const key of ["ex", "is", "hm"]) {
        const value = url.searchParams.get(key);
        if (value) link.searchParams.set(key, value);
    }

    return link.href;
}

async function insertLink(raw: string) {
    const url = parseAttachmentUrl(raw);

    // external links are inserted untouched
    if (!url) {
        insertTextIntoChatInputBox(raw + " ");
        return;
    }

    const fresh = await requestFreshUrl(url);
    const best = fresh && getExpiry(fresh) >= getExpiry(url) ? fresh : url;

    if (getExpiry(best) <= Date.now()) {
        showToast({ text: "Couldn't get a valid link for this attachment", variant: "critical" });
        return;
    }

    insertTextIntoChatInputBox(toShareUrl(best) + " ");
}

function ProxyIcon() {
    return (
        <svg aria-hidden role="img" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
            <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
        </svg>
    );
}

const getFileName = (url: string) => new URL(url).pathname.split("/").pop() || "file";

const contextMenuPatch: NavContextMenuPatchCallback = (children, props) => {
    // the patch stays registered until restart, so check the toggle every time
    if (!Settings.plugins.InsertProxyUrl?.enabled) return;

    const links = props ? findLinks(props) : [];
    if (!links.length) return;

    const single = links.length === 1;

    const item = (
        <Menu.MenuItem
            id="vc-insert-proxy-url"
            key="vc-insert-proxy-url"
            label="Insert Proxy URL"
            leadingAccessory={{ type: "icon", icon: ProxyIcon }}
            action={single ? () => insertLink(links[0]) : undefined}
        >
            {single ? null : links.map((url, i) => (
                <Menu.MenuItem
                    id={`vc-insert-proxy-url-${i}`}
                    key={url}
                    label={`${i + 1}. ${getFileName(url)}`}
                    action={() => insertLink(url)}
                />
            ))}
        </Menu.MenuItem>
    );

    const group = findGroupChildrenByChildId(["open-native-link", "copy-native-link"], children);
    if (group) group.push(item);
    else children.push(<Menu.MenuGroup>{item}</Menu.MenuGroup>);
};

function promptRestart() {
    Alerts.show({
        title: "Restart required",
        body: "InsertProxyUrl was toggled. Fully restart Discord to apply the change.",
        confirmText: "Restart now",
        cancelText: "Later",
        onConfirm: relaunch
    });
}

export default definePlugin({
    name: "InsertProxyUrl",
    description: "Right click an attachment or embed to insert its link into the chatbox",
    tags: ["Media", "Utility"],
    authors: [{ name: "echo.vbs", id: 1465212998065852447n }],
    requiresRestart: true,
    contextMenus: {
        "message": contextMenuPatch,
        "image-context": contextMenuPatch
    },
    start() {
        SettingsStore.addChangeListener(ENABLED_PATH, promptRestart);
    }
});