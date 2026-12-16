// PersistentPreviewCache by echodotvbs
// disk + download stuff lives in native.ts

import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import * as ModalUtils from "@utils/modal";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findByPropsLazy, findStoreLazy } from "@webpack";
import { Alerts, GuildStore, useEffect, useRef, useState } from "@webpack/common";

import type { PublicEntry } from "./native";

const logger = new Logger("PersistentPreviewCache");
const Native = VencordNative.pluginHelpers.PersistentPreviewCache as PluginNative<typeof import("./native")>;

const EmojiStore = findStoreLazy("EmojiStore");
const StickersStore = findStoreLazy("StickersStore");
const RestAPI = findByPropsLazy("getAPIBaseURL", "get");
const UserSettingsProtoStore = findStoreLazy("UserSettingsProtoStore");

// settings

type CategoryId = "favGifs" | "favStickers" | "favEmojis" | "customEmojis" | "allEmojis" | "allStickers";

const DEFAULTS = {
    preloadFavoriteGifs: true,
    preloadFavoriteStickers: true,
    preloadFavoriteEmojis: true,
    preloadCustomEmojis: false,
    preloadAllServerEmojis: false,
    preloadAllServerStickers: false,
    serveFromCache: true,
    includeStillFrames: true,
    revalidateOnFetch: true,
    revalidateAfterDays: 14,
    concurrency: 6,
    maxFileSizeMB: 100
};
type SettingKey = keyof typeof DEFAULTS;
const ALL_KEYS = Object.keys(DEFAULTS) as SettingKey[];

const CATEGORIES: { id: CategoryId; key: SettingKey; label: string; desc: string; }[] = [
    { id: "favGifs", key: "preloadFavoriteGifs", label: "Favorited GIFs", desc: "Everything in your favorite GIFs (includes media added by Favorite Anything)." },
    { id: "favStickers", key: "preloadFavoriteStickers", label: "Favorited stickers", desc: "Stickers you have favorited." },
    { id: "favEmojis", key: "preloadFavoriteEmojis", label: "Favorited emojis", desc: "Custom emojis you have favorited." },
    { id: "customEmojis", key: "preloadCustomEmojis", label: "Custom server emojis", desc: "Emojis from your servers that are available to use." },
    { id: "allEmojis", key: "preloadAllServerEmojis", label: "All server emojis", desc: "Every emoji of every server you are in, including locked/unavailable ones." },
    { id: "allStickers", key: "preloadAllServerStickers", label: "All server stickers", desc: "Every sticker of every server you are in." }
];
const FAVORITE_CATEGORIES = new Set<CategoryId>(["favGifs", "favStickers", "favEmojis"]);

const settings = definePluginSettings({
    // hidden, the real controls are in the panel
    preloadFavoriteGifs: { type: OptionType.CUSTOM, default: DEFAULTS.preloadFavoriteGifs as boolean },
    preloadFavoriteStickers: { type: OptionType.CUSTOM, default: DEFAULTS.preloadFavoriteStickers as boolean },
    preloadFavoriteEmojis: { type: OptionType.CUSTOM, default: DEFAULTS.preloadFavoriteEmojis as boolean },
    preloadCustomEmojis: { type: OptionType.CUSTOM, default: DEFAULTS.preloadCustomEmojis as boolean },
    preloadAllServerEmojis: { type: OptionType.CUSTOM, default: DEFAULTS.preloadAllServerEmojis as boolean },
    preloadAllServerStickers: { type: OptionType.CUSTOM, default: DEFAULTS.preloadAllServerStickers as boolean },
    serveFromCache: { type: OptionType.CUSTOM, default: DEFAULTS.serveFromCache as boolean },
    includeStillFrames: { type: OptionType.CUSTOM, default: DEFAULTS.includeStillFrames as boolean },
    revalidateOnFetch: { type: OptionType.CUSTOM, default: DEFAULTS.revalidateOnFetch as boolean },
    revalidateAfterDays: { type: OptionType.CUSTOM, default: DEFAULTS.revalidateAfterDays as number },
    concurrency: { type: OptionType.CUSTOM, default: DEFAULTS.concurrency as number },
    maxFileSizeMB: { type: OptionType.CUSTOM, default: DEFAULTS.maxFileSizeMB as number },

    panel: { type: OptionType.COMPONENT, component: () => <Panel /> }
});

function cfg<K extends SettingKey>(k: K): (typeof DEFAULTS)[K] {
    const v = (settings.store as any)[k];
    return v === undefined ? DEFAULTS[k] : v;
}

function setCfg<K extends SettingKey>(k: K, v: (typeof DEFAULTS)[K]) {
    (settings.store as any)[k] = v;
    if (active) syncRuntime();
}

const isCategoryEnabled = (c: CategoryId) => !!cfg(CATEGORIES.find(x => x.id === c)!.key);
const enabledCategoryCount = () => CATEGORIES.filter(c => cfg(c.key)).length;

// state

let active = false;

let localIndex = new Map<string, PublicEntry>();
let indexVersion = 0;
const badKeys = new Set<string>(); // failed to decode, dont serve again this session

interface RunState {
    id: string;
    mode: "refetch" | "uncached";
    phase: "collecting" | "downloading" | "finishing" | "done" | "cancelled" | "error";
    total: number;
    alreadyCached: number;
    downloaded: number;
    revalidated: number;
    removed: number;
    failed: number;
    skippedDisabled: number;
    message: string;
    errors: string[];
    cancelled: boolean;
}
interface Asset { key: string; url: string; categories: CategoryId[]; label: string; }
interface Task { asset: Asset; revalidate: boolean; }

let run: RunState | null = null;
let runLive = false;
let currentQueue: Task[] | null = null;
let panelMounted = 0;
let panelRoot: HTMLElement | null = null;

const cachedCount = (r: RunState) => r.alreadyCached + r.downloaded + r.revalidated;
const processedCount = (r: RunState) => cachedCount(r) + r.failed + r.removed + r.skippedDisabled;

const noop = () => { };
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Number(n) || lo));

// panel rerender stuff
const listeners = new Set<() => void>();
let emitTimer: ReturnType<typeof setTimeout> | null = null;

function emit(immediate = false) {
    if (immediate) {
        if (emitTimer) { clearTimeout(emitTimer); emitTimer = null; }
        for (const l of [...listeners]) l();
        return;
    }
    if (emitTimer) return;
    emitTimer = setTimeout(() => {
        emitTimer = null;
        for (const l of [...listeners]) l();
    }, 100);
}

function useStoreVersion() {
    const [, force] = useState(0);
    useEffect(() => {
        const l = () => force(n => n + 1);
        listeners.add(l);
        return () => void listeners.delete(l);
    }, []);
}

// no Toasts export in this fork
const ToastModule = findByPropsLazy("showToast", "createToast");

function notify(message: string, type: "MESSAGE" | "SUCCESS" | "FAILURE" = "MESSAGE") {
    try {
        ToastModule.showToast(ToastModule.createToast(message, type.toLowerCase(), { position: 1 }));
    } catch {
        logger.info(message);
    }
}

async function refreshIndex() {
    const raw = await Native.getIndex();
    if (!active) return;
    localIndex = new Map(Object.entries(raw));
    rebuildLoose();
    indexVersion++;
    emit();
}

function indexSet(key: string, entry: PublicEntry) {
    localIndex.set(key, entry);
    if (key.startsWith("url:")) {
        const lk = looseKeyOfUrl(key.slice(4));
        if (lk) looseMap.set(lk, key);
    }
}

function indexDelete(key: string) {
    localIndex.delete(key);
    if (key.startsWith("url:")) {
        const lk = looseKeyOfUrl(key.slice(4));
        if (lk && looseMap.get(lk) === key) looseMap.delete(lk);
    }
}

// url -> cache key

const keyCache = new Map<string, string | null>();

function keyForUrl(raw: string): string | null {
    // fast reject: must look like "https://…"
    if (raw.length < 12 || !raw.startsWith("http")) return null;
    const hit = keyCache.get(raw);
    if (hit !== undefined) return hit;

    let key: string | null = null;
    try {
        const u = new URL(raw);
        if (u.protocol === "https:") {
            key = `url:${u.origin}${u.pathname}${u.search}`;
            if (u.hostname === "cdn.discordapp.com" || u.hostname === "cdn.discordapp.net" || u.hostname === "media.discordapp.net") {
                let m = /^\/emojis\/(\d{15,25})\.(\w+)$/.exec(u.pathname);
                if (m) {
                    const animated = m[2] === "gif" || u.searchParams.get("animated") === "true";
                    key = `emoji:${m[1]}:${animated ? "a" : "s"}`;
                } else if ((m = /^\/stickers\/(\d{15,25})\.(\w+)$/.exec(u.pathname))) {
                    const cls = m[2] === "gif" ? "gif" : m[2] === "json" ? "json" : "img";
                    key = `sticker:${m[1]}:${cls}`;
                }
            }
        }
    } catch { }

    if (keyCache.size > 5000) keyCache.clear();
    keyCache.set(raw, key);
    return key;
}

// ignores the query, treats the discord cdn hosts as one, unwraps /external/ proxy urls
const looseCache = new Map<string, string | null>();
const looseMap = new Map<string, string>(); // loose -> exact

// tenor / giphy / klipy / discord cdn mirrors -> one name each
function canonicalizeHost(host: string, path: string): { host: string; path: string; } {
    if (host === "cdn.discordapp.com" || host === "cdn.discordapp.net" || host === "media.discordapp.net")
        return { host: "discord-cdn", path };

    if (host === "tenor.com" || host.endsWith(".tenor.com") || host === "tenor.co" || host.endsWith(".tenor.co"))
        return { host: "tenor", path };

    if (host === "giphy.com" || host.endsWith(".giphy.com")) {
        const m = /^\/media\/(?:v1\.[^/]+\/)?([A-Za-z0-9]+)\/([^/]+)$/.exec(path);
        if (m) return { host: "giphy", path: `/${m[1]}/${m[2]}` };
        const m2 = /^\/([A-Za-z0-9]+)\.(gif|webp|mp4)$/.exec(path); // i.giphy.com/id.gif
        if (m2) return { host: "giphy", path: `/${m2[1]}/giphy.${m2[2]}` };
        return { host: "giphy", path };
    }

    if (host === "klipy.com" || host.endsWith(".klipy.com")) return { host: "klipy", path };

    return { host, path };
}

function looseKeyOfUrl(raw: string): string | null {
    const hit = looseCache.get(raw);
    if (hit !== undefined) return hit;
    let out: string | null = null;
    try {
        const u = new URL(raw);
        if (u.protocol === "https:") {
            let host = u.hostname.toLowerCase();
            let path = u.pathname;
            if (host === "media.discordapp.net" || /^images-ext-\d+\.discordapp\.net$/.test(host)) {
                const m = /^\/external\/[^/]+\/(?:%3F[^/]*\/|\?[^/]*\/)?(https?)\/([^/]+)(\/.*)?$/i.exec(path);
                if (m) {
                    host = m[2].toLowerCase();
                    path = m[3] ?? "/";
                }
            }
            const c = canonicalizeHost(host, path);
            out = `loose:${c.host}${c.path}`;
        }
    } catch { }
    if (looseCache.size > 5000) looseCache.clear();
    looseCache.set(raw, out);
    return out;
}

function rebuildLoose() {
    looseMap.clear();
    for (const k of localIndex.keys()) {
        if (!k.startsWith("url:")) continue;
        const lk = looseKeyOfUrl(k.slice(4));
        if (lk) looseMap.set(lk, k);
    }
}

// exact first, then loose
function resolveKey(url: string): string | null {
    const k = keyForUrl(url);
    if (!k) return null;
    if (localIndex.has(k) || !k.startsWith("url:")) return k;
    const lk = looseKeyOfUrl(url);
    return (lk && looseMap.get(lk)) || k;
}

// what to download

const emojiUrl = (id: string, animated: boolean) =>
    `https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "webp"}?size=128&quality=lossless`;

function stickerUrl(id: string, format: number) {
    if (format === 3) return `https://cdn.discordapp.com/stickers/${id}.json`; // Lottie
    if (format === 4) return `https://media.discordapp.net/stickers/${id}.gif?size=320`;
    return `https://media.discordapp.net/stickers/${id}.png?size=320${format === 2 ? "&passthrough=true" : ""}`;
}

function getFrecency(): any {
    try {
        return UserSettingsProtoStore.frecencyWithoutFetchingLatest ?? UserSettingsProtoStore.settings ?? null;
    } catch {
        return null;
    }
}

function getAllGuildEmojis(): any[] {
    const out: any[] = [];
    const seen = new Set<string>();
    let ids: string[] = [];
    try { ids = Object.keys(GuildStore.getGuilds?.() ?? {}); } catch { }

    for (const gid of ids) {
        let list: any[] = [];
        try { list = EmojiStore.getGuildEmoji?.(gid) ?? []; } catch { }
        if (!list.length) {
            try { list = EmojiStore.getGuilds?.()?.[gid]?.emojis ?? []; } catch { }
        }
        for (const e of list) {
            if (e?.id && !seen.has(e.id)) {
                seen.add(e.id);
                out.push(e);
            }
        }
    }
    return out;
}

function getAllGuildStickers(): any[] {
    try {
        const all = StickersStore.getAllGuildStickers?.();
        if (!all) return [];
        const groups: any[] = all instanceof Map ? [...all.values()] : Object.values(all);
        return groups.flatMap(g => (Array.isArray(g) ? g : g instanceof Map ? [...g.values()] : Object.values(g ?? {})));
    } catch {
        return [];
    }
}

function collectAssets(): Asset[] {
    const map = new Map<string, Asset>();

    const add = (url: string, category: CategoryId, label: string) => {
        const key = keyForUrl(url);
        if (!key) return;
        const ex = map.get(key);
        if (ex) {
            if (!ex.categories.includes(category)) ex.categories.push(category);
        } else {
            map.set(key, { key, url, categories: [category], label });
        }
    };
    const addEmoji = (id: string, animated: boolean, cat: CategoryId, name: string) => {
        add(emojiUrl(id, animated), cat, `:${name}:`);
        if (animated && cfg("includeStillFrames")) add(emojiUrl(id, false), cat, `:${name}: (still)`);
    };
    const addSticker = (s: any, cat: CategoryId) => {
        if (!s?.id) return;
        add(stickerUrl(String(s.id), Number(s.format_type ?? s.formatType ?? 1)), cat, `sticker ${s.name ?? s.id}`);
    };
    const guarded = (fn: () => void) => {
        try { fn(); } catch (e) { logger.error("Collection step failed:", e); }
    };

    const fr = getFrecency();

    if (isCategoryEnabled("favGifs")) guarded(() => {
        const gifs = fr?.favoriteGifs?.gifs ?? {};
        for (const [k, g] of Object.entries<any>(gifs)) {
            const src: string = g?.src ?? k;
            let label = src;
            try { label = new URL(src).pathname.split("/").pop() || src; } catch { }
            add(src, "favGifs", `GIF ${label}`);
        }
    });

    if (isCategoryEnabled("favStickers")) guarded(() => {
        const fs = fr?.favoriteStickers;
        const ids: any[] = fs?.stickerIds ?? fs?.favoriteStickerIds ?? [];
        for (const id of ids) {
            const sticker = StickersStore.getStickerById?.(String(id)) ?? { id: String(id), format_type: 1 };
            addSticker(sticker, "favStickers");
        }
    });

    if (isCategoryEnabled("favEmojis")) guarded(() => {
        for (const raw of fr?.favoriteEmojis?.emojis ?? []) {
            const m = /(\d{15,25})$/.exec(String(raw));
            if (!m) continue; // unicode, skip
            const e = EmojiStore.getCustomEmojiById?.(m[1]);
            addEmoji(m[1], !!e?.animated, "favEmojis", e?.name ?? m[1]);
        }
    });

    if (isCategoryEnabled("customEmojis") || isCategoryEnabled("allEmojis")) guarded(() => {
        for (const e of getAllGuildEmojis()) {
            if (isCategoryEnabled("allEmojis")) addEmoji(e.id, !!e.animated, "allEmojis", e.name ?? e.id);
            if (isCategoryEnabled("customEmojis") && e.available !== false) addEmoji(e.id, !!e.animated, "customEmojis", e.name ?? e.id);
        }
    });

    if (isCategoryEnabled("allStickers")) guarded(() => {
        for (const s of getAllGuildStickers()) addSticker(s, "allStickers");
    });

    return [...map.values()];
}

// fetching

async function refreshDiscordUrl(url: string): Promise<string | null> {
    try {
        const u = new URL(url);
        if ((u.hostname !== "cdn.discordapp.com" && u.hostname !== "cdn.discordapp.net" && u.hostname !== "media.discordapp.net") || !u.pathname.startsWith("/attachments/")) return null;
        const res = await RestAPI.post({ url: "/attachments/refresh-urls", body: { attachment_urls: [url] } });
        return res?.body?.refreshed_urls?.[0]?.refreshed ?? null;
    } catch {
        return null;
    }
}

async function startRun(mode: "refetch" | "uncached") {
    if (!active || runLive || panelMounted === 0) return;

    const r: RunState = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        mode,
        phase: "collecting",
        total: 0,
        alreadyCached: 0,
        downloaded: 0,
        revalidated: 0,
        removed: 0,
        failed: 0,
        skippedDisabled: 0,
        message: "Collecting items…",
        errors: [],
        cancelled: false
    };
    run = r;
    runLive = true;
    confirmOpen = false;
    emit(true);

    // check after every await
    const live = () => active && runLive && run === r && !r.cancelled && panelMounted > 0;

    try {
        await Native.beginRun(r.id);
        await Native.reconcile();
        if (!live()) return;
        await refreshIndex();
        if (!live()) return;

        const assets = collectAssets();
        if (!live()) return;
        r.total = assets.length;

        if (!assets.length) {
            r.phase = "done";
            r.message = "Nothing to fetch: no items were found for the enabled categories.";
            runLive = false;
            emit(true);
            return;
        }

        const staleMs = Math.max(1, cfg("revalidateAfterDays")) * 86_400_000;
        const now = Date.now();
        const queue: Task[] = [];
        const toTag: { key: string; categories: string[]; }[] = [];

        for (const asset of assets) {
            const cached = localIndex.get(asset.key);
            if (mode === "refetch" || !cached) queue.push({ asset, revalidate: false });
            else if (cfg("revalidateOnFetch") && now - cached.fetchedAt > staleMs) queue.push({ asset, revalidate: true });
            else {
                r.alreadyCached++;
                toTag.push({ key: asset.key, categories: asset.categories });
            }
        }
        currentQueue = queue;

        if (toTag.length) await Native.tagAssets(toTag);
        if (!live()) return;

        r.phase = "downloading";
        r.message = mode === "refetch" ? "Re-downloading all enabled content…" : "Downloading missing content…";
        emit(true);

        const maxBytes = clamp(cfg("maxFileSizeMB"), 1, 1024) * 1024 * 1024;

        const worker = async () => {
            while (live()) {
                const task = queue.shift();
                if (!task) return;

                // category got turned off mid run
                if (!task.asset.categories.some(isCategoryEnabled)) {
                    r.skippedDisabled++;
                    emit();
                    continue;
                }

                const attempt = async (url: string) => {
                    try {
                        return await Native.downloadAsset(r.id, {
                            key: task.asset.key,
                            url,
                            categories: task.asset.categories,
                            revalidate: task.revalidate,
                            maxBytes
                        });
                    } catch (e) {
                        return { status: "failed" as const, error: String(e) };
                    }
                };

                let res = await attempt(task.asset.url);
                // attachment links expire, grab a fresh one and retry once
                if (live() && res.status === "failed" && /HTTP 4\d\d/.test(res.error ?? "")) {
                    const fresh = await refreshDiscordUrl(task.asset.url);
                    if (!live()) return;
                    if (fresh && fresh !== task.asset.url) res = await attempt(fresh);
                }
                if (!live()) return;

                switch (res.status) {
                    case "downloaded":
                        r.downloaded++;
                        if (res.entry) indexSet(task.asset.key, res.entry);
                        break;
                    case "notmodified":
                        r.revalidated++;
                        if (res.entry) indexSet(task.asset.key, res.entry);
                        break;
                    case "gone":
                        r.removed++;
                        indexDelete(task.asset.key);
                        break;
                    case "cancelled":
                        return;
                    default:
                        r.failed++;
                        if (r.errors.length < 50) r.errors.push(`${task.asset.label}: ${res.error ?? "failed"}`);
                }
                emit();
            }
        };

        await Promise.all(Array.from({ length: clamp(cfg("concurrency"), 1, 16) }, worker));
        if (!live()) return;

        r.phase = "finishing";
        r.message = "Saving index…";
        emit(true);
        await Native.flushIndex();
        if (!live()) return;
        await refreshIndex();
        if (!live()) return;

        const parts = [`${r.downloaded} downloaded`];
        if (r.alreadyCached) parts.push(`${r.alreadyCached} already cached`);
        if (r.revalidated) parts.push(`${r.revalidated} verified up to date`);
        if (r.removed) parts.push(`${r.removed} no longer exist upstream`);
        if (r.skippedDisabled) parts.push(`${r.skippedDisabled} skipped (category disabled)`);
        if (r.failed) parts.push(`${r.failed} failed`);

        r.phase = "done";
        r.message = `Done: ${cachedCount(r)} of ${r.total} files cached (${parts.join(", ")}).`;
        runLive = false;
        emit(true);
        notify(`Preview cache: ${cachedCount(r)} of ${r.total} files cached`, r.failed ? "MESSAGE" : "SUCCESS");
        if (active) syncRuntime();
    } catch (e) {
        logger.error("Fetch run failed:", e);
        if (live()) {
            r.phase = "error";
            r.message = `Fetch failed: ${e instanceof Error ? e.message : String(e)}`;
            runLive = false;
            emit(true);
        }
    } finally {
        if (run === r && runLive) runLive = false;
        if (run === r) currentQueue = null;
        emit(true);
    }
}

function cancelRun(reason: string, notifyUser = true) {
    const r = run;
    if (!r || !runLive) return;

    r.cancelled = true;
    runLive = false;
    r.phase = "cancelled";
    confirmOpen = false;
    if (currentQueue) currentQueue.length = 0;
    currentQueue = null;
    r.message = `Cancelled (${reason}): ${cachedCount(r)} of ${r.total} files cached.`;

    // tell native too
    try {
        void Native.abortRun(r.id).catch(noop);
        void Native.abortAll().catch(noop);
        void Native.flushIndex().then(() => (active ? refreshIndex() : undefined)).catch(noop);
    } catch { }

    emit(true);
    if (notifyUser) notify(r.message);
}

async function clearCache() {
    if (!active) return;
    cancelRun("cache cleared", false);
    try {
        await Native.clearCache();
    } catch (e) {
        logger.error("Clearing cache failed:", e);
        notify("Failed to clear the preview cache.", "FAILURE");
        return;
    }
    if (!active) return;
    revokeAllBlobs();
    localIndex = new Map();
    looseMap.clear();
    badKeys.clear();
    keyCache.clear();
    run = null;
    indexVersion++;
    emit(true);
    notify("Preview cache cleared.", "SUCCESS");
}

// close guard. best effort, unmount cancels anyway

const GUARD_EVENTS = ["keydown", "pointerdown", "mousedown", "mouseup", "click"] as const;
let guardInstalled = false;
let confirmOpen = false;
let lastBlockTs = 0;
let bypassUntil = 0;

function shouldBlock(e: Event): boolean {
    if (e instanceof KeyboardEvent) return e.key === "Escape";

    const target = e.target;
    if (!(target instanceof Element) || !panelRoot) return false;
    if (panelRoot.contains(target)) return false;

    const dialog = panelRoot.closest('[role="dialog"]');
    if (!dialog) return false; // not a modal, unmount cancels anyway

    if (dialog.contains(target)) {
        const btn = target.closest('button, [role="button"]');
        if (!btn || !dialog.contains(btn)) return false;
        const label = `${btn.getAttribute("aria-label") ?? ""} ${btn.textContent ?? ""}`;
        return /close|cancel|save|done/i.test(label);
    }
    // probably the backdrop, ignore other dialogs/menus
    return !target.closest('[role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"], [class*="toast" i]');
}

function guardHandler(e: Event) {
    if (!active || !runLive || !panelRoot || !panelRoot.isConnected) return;
    const now = performance.now();
    if (now < bypassUntil) return;
    if (confirmOpen && now - lastBlockTs > 700) return;
    if (!shouldBlock(e)) return;

    lastBlockTs = now;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (!confirmOpen && (e.type === "keydown" || e.type === "mousedown" || e.type === "click")) askCloseConfirm();
}

function installCloseGuard() {
    if (guardInstalled) return;
    guardInstalled = true;
    for (const t of GUARD_EVENTS) window.addEventListener(t, guardHandler, true);
}

function removeCloseGuard() {
    if (!guardInstalled) return;
    guardInstalled = false;
    for (const t of GUARD_EVENTS) window.removeEventListener(t, guardHandler, true);
}

function closeSettingsModal() {
    bypassUntil = performance.now() + 1500;
    try {
        const fn = (ModalUtils as any).closeAllModals;
        if (typeof fn === "function") {
            fn();
            return;
        }
    } catch { }
    (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true })
    );
}

function askCloseConfirm() {
    if (confirmOpen || !runLive || !run) return;
    confirmOpen = true;
    const r = run;
    Alerts.show({
        title: "Cancel the running fetch?",
        body: `A fetch is still running (${cachedCount(r)} of ${r.total} files cached). Closing settings cancels it immediately. Files that are already cached are kept.`,
        confirmText: "Cancel fetch & close",
        cancelText: "Keep fetching",
        onConfirm() {
            confirmOpen = false;
            cancelRun("settings closed");
            closeSettingsModal();
        },
        onCancel() {
            confirmOpen = false;
        },
        onCloseCallback() {
            confirmOpen = false;
        }
    } as any);
}

// serving cached files

const PLACEHOLDER = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

type Attr = "src" | "poster";

const blobUrls = new Map<string, string>();
const allBlobs = new Set<string>();
const pendingLoads = new Map<string, Promise<string | null>>();
const origAttr: Record<Attr, WeakMap<Element, string>> = { src: new WeakMap(), poster: new WeakMap() };
const tokensBy: Record<Attr, WeakMap<Element, number>> = { src: new WeakMap(), poster: new WeakMap() };
const errorHandlers = new WeakMap<Element, () => void>();
let tokenCounter = 0;
let patched = false;
let warmToken = 0;

const patches: { proto: any; prop: Attr; desc: PropertyDescriptor; setter: any; }[] = [];
let savedSetAttribute: typeof Element.prototype.setAttribute | null = null;
let ourSetAttribute: any = null;

// diagnostics
const stats = { served: 0, missed: 0 };
const recentMisses: string[] = [];
const IGNORED_MISS = /discordapp\.(?:com|net)\/(?:avatars|icons|banners|role-icons|guilds|app-icons|avatar-decoration-presets|assets|splashes|discovery-splashes|embed\/avatars|clan-badges|guild-tag-badges)\//;

function recordMiss(url: string, key: string) {
    stats.missed++;
    if (key.startsWith("url:") && !IGNORED_MISS.test(url) && !recentMisses.includes(url)) {
        recentMisses.push(url);
        if (recentMisses.length > 40) recentMisses.shift();
    }
    if (panelMounted > 0) emit();
}

function resetDiagnostics() {
    stats.served = 0;
    stats.missed = 0;
    recentMisses.length = 0;
    emit(true);
}

const anyCategoryEnabled = () => CATEGORIES.some(c => cfg(c.key));
const shouldServe = () => active && patched && cfg("serveFromCache") && localIndex.size > 0 && anyCategoryEnabled();

function isServable(key: string) {
    if (badKeys.has(key)) return false;
    const e = localIndex.get(key);
    return !!e && e.categories.some(c => CATEGORIES.some(x => x.id === c && cfg(x.key)));
}

function revokeAllBlobs() {
    for (const u of allBlobs) URL.revokeObjectURL(u);
    allBlobs.clear();
    blobUrls.clear();
    pendingLoads.clear();
}

function loadBlob(key: string): Promise<string | null> {
    const ready = blobUrls.get(key);
    if (ready) return Promise.resolve(ready);
    const pending = pendingLoads.get(key);
    if (pending) return pending;

    const p = (async () => {
        if (!shouldServe()) return null;
        const res = await Native.readFile(key);
        if (!res) {
            indexDelete(key); // bad file on disk
            return null;
        }
        if (!shouldServe()) return null;
        const url = URL.createObjectURL(new Blob([res.data], { type: res.mime }));
        blobUrls.set(key, url);
        allBlobs.add(url);
        return url;
    })()
        .catch(() => null)
        .finally(() => pendingLoads.delete(key));

    pendingLoads.set(key, p);
    return p;
}

function applyBlob(el: Element, attr: Attr, blobUrl: string, original: string, key: string, apply: (v: string) => void) {
    apply(blobUrl);
    if (attr !== "src") return;

    const prev = errorHandlers.get(el);
    if (prev) el.removeEventListener("error", prev);

    const token = tokensBy.src.get(el);
    const onError = () => {
        el.removeEventListener("error", onError);
        errorHandlers.delete(el);
        if (tokensBy.src.get(el) !== token || origAttr.src.get(el) !== original) return;
        // wont decode, back to the network
        badKeys.add(key);
        blobUrls.delete(key);
        origAttr.src.delete(el);
        tokensBy.src.set(el, ++tokenCounter);
        apply(original);
    };
    errorHandlers.set(el, onError);
    el.addEventListener("error", onError);
}

function redirectAttr(el: Element, attr: Attr, value: unknown, apply: (v: string) => void) {
    const url = value == null ? "" : String(value);
    const tag = el.tagName;
    const orig = origAttr[attr];
    const toks = tokensBy[attr];
    const token = ++tokenCounter;
    toks.set(el, token); // newest set wins

    const eligible = attr === "src" ? tag === "IMG" || tag === "VIDEO" : tag === "VIDEO";
    if (!url || !eligible || !shouldServe()) {
        orig.delete(el);
        apply(url);
        return;
    }

    const key = resolveKey(url);
    if (!key || !isServable(key)) {
        orig.delete(el);
        if (key) recordMiss(url, key);
        apply(url);
        return;
    }

    orig.set(el, url);
    const ready = blobUrls.get(key);
    if (ready) {
        stats.served++;
        applyBlob(el, attr, ready, url, key, apply);
        return;
    }

    // not loaded yet, dont touch the network
    if (attr === "src" && tag === "IMG") apply(PLACEHOLDER);
    else el.removeAttribute(attr);

    loadBlob(key).then(blob => {
        if (toks.get(el) !== token) return; // src changed again
        if (!blob || !shouldServe()) {
            orig.delete(el);
            apply(url);
            return;
        }
        stats.served++;
        applyBlob(el, attr, blob, url, key, apply);
    });
}

function patchProp(proto: any, prop: Attr): boolean {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc?.get || !desc.set) return false;
    const setter = function (this: Element, v: any) {
        redirectAttr(this, prop, v, x => desc.set!.call(this, x));
    };
    Object.defineProperty(proto, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get(this: Element) { return origAttr[prop].get(this) ?? desc.get!.call(this); },
        set: setter
    });
    patches.push({ proto, prop, desc, setter });
    return true;
}

function installInterceptors() {
    if (patched) return;
    patched = true;
    const ok = patchProp(HTMLImageElement.prototype, "src") && patchProp(HTMLMediaElement.prototype, "src");
    if (!ok) {
        logger.warn("Unexpected DOM descriptors; instant loading disabled.");
        uninstallInterceptors();
        return;
    }
    patchProp(HTMLVideoElement.prototype, "poster");

    // react goes through setAttribute
    const orig = Element.prototype.setAttribute;
    savedSetAttribute = orig;
    ourSetAttribute = function (this: Element, name: string, value: string) {
        if (patched && (name === "src" || name === "poster")) {
            const tag = this.tagName;
            if (tag === "IMG" || tag === "VIDEO") {
                redirectAttr(this, name, value, v => orig.call(this, name, v));
                return;
            }
        }
        return orig.call(this, name, value);
    };
    Element.prototype.setAttribute = ourSetAttribute;
}

function uninstallInterceptors() {
    patched = false; // wrappers go inert if something else wrapped us
    for (const p of patches) {
        if (Object.getOwnPropertyDescriptor(p.proto, p.prop)?.set === p.setter) Object.defineProperty(p.proto, p.prop, p.desc);
    }
    patches.length = 0;
    if (savedSetAttribute && Element.prototype.setAttribute === ourSetAttribute) Element.prototype.setAttribute = savedSetAttribute;
    savedSetAttribute = null;
    ourSetAttribute = null;
    warmToken++;
}

// preload favs into memory so the first open is fast
async function warmFavorites() {
    const token = ++warmToken;
    const keys: string[] = [];
    for (const [k, e] of localIndex)
        if (e.categories.some(c => FAVORITE_CATEGORIES.has(c as CategoryId) && isCategoryEnabled(c as CategoryId))) keys.push(k);

    const list = keys.slice(0, 1500);
    for (let i = 0; i < list.length; i += 6) {
        if (token !== warmToken || !shouldServe()) return;
        await Promise.all(list.slice(i, i + 6).map(loadBlob));
    }
}

// the one place that decides whats running
function syncRuntime() {
    if (!active) {
        uninstallInterceptors();
        return;
    }
    if (cfg("serveFromCache") && anyCategoryEnabled()) {
        installInterceptors();
        void warmFavorites();
    } else {
        uninstallInterceptors();
    }
}

// ui

const PANEL_CSS = `
.ppc{--t:var(--text-default,var(--text-normal,#dbdee1));--h:var(--text-strong,var(--header-primary,#f2f3f5));--m:var(--text-muted,#949ba4);--line:var(--border-subtle,var(--background-modifier-accent,rgba(255,255,255,.08)));--brand:var(--background-brand,var(--brand-500,#5865f2));--gray:var(--button-secondary-background,#4e5058);--input:var(--input-background,var(--background-base-lowest,#1e1f22));--red:var(--button-danger-background,#da373c);--green:var(--green-360,#23a55a);color:var(--t);font-size:14px;line-height:18px;padding-bottom:8px}
.ppc-title{color:var(--m);font-size:12px;font-weight:700;letter-spacing:.02em;text-transform:uppercase;margin:20px 0 4px}
.ppc-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 0;border-bottom:1px solid var(--line)}
.ppc-label{color:var(--h);font-weight:500}
.ppc-note{color:var(--m);font-size:12px;line-height:16px}
.ppc-btn{height:32px;padding:0 16px;border:none;border-radius:8px;background:var(--brand);color:#fff;font:inherit;font-weight:500;cursor:pointer}
.ppc-btn.gray{background:var(--gray);color:var(--button-secondary-text,#fff)}
.ppc-btn.red{background:var(--red)}
.ppc-btn:hover:not(:disabled){filter:brightness(1.1)}
.ppc-btn:disabled{opacity:.5;cursor:not-allowed}
.ppc-btns{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.ppc-switch{position:relative;flex-shrink:0;width:40px;height:24px;border-radius:12px;background:#80848e;cursor:pointer;transition:background .15s}
.ppc-switch::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:transform .15s}
.ppc-switch[aria-checked="true"]{background:var(--green)}
.ppc-switch[aria-checked="true"]::after{transform:translateX(16px)}
.ppc-switch[aria-disabled="true"]{opacity:.5;cursor:not-allowed}
.ppc-input{width:56px;height:32px;padding:0 8px;border:1px solid transparent;border-radius:8px;background:var(--input);color:var(--h);font:inherit;text-align:center;outline:none}
.ppc-input:focus{border-color:var(--brand)}
.ppc-input.bad{border-color:var(--red)}
.ppc-input:disabled{opacity:.5}
.ppc-bar{height:6px;margin-top:12px;border-radius:3px;background:var(--gray);overflow:hidden}
.ppc-bar div{height:100%;background:var(--brand);transition:width .2s}
.ppc-bar.bad div{background:var(--red)}
.ppc-log{max-height:140px;overflow:auto;margin-top:4px;color:var(--m);font-size:12px;line-height:16px;word-break:break-all}
.ppc summary{margin-top:6px;color:var(--m);font-size:12px;cursor:pointer}
`;

const formatBytes = (n: number) =>
    n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;

function Toggle({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string; }) {
    const flip = () => !disabled && onChange(!checked);
    return (
        <div
            className="ppc-switch"
            role="switch"
            aria-checked={checked}
            aria-disabled={!!disabled}
            aria-label={label}
            tabIndex={0}
            onClick={flip}
            onKeyDown={e => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); flip(); } }}
        />
    );
}

function Btn({ children, onClick, disabled, kind }: { children: any; onClick: () => void; disabled?: boolean; kind?: "gray" | "red"; }) {
    return <button type="button" className={`ppc-btn${kind ? ` ${kind}` : ""}`} disabled={disabled} onClick={onClick}>{children}</button>;
}

// whole numbers only, saves as you type when valid, reverts on blur if not
function NumberField({ value, min, max, onChange, disabled }: { value: number; min: number; max: number; onChange: (v: number) => void; disabled?: boolean; }) {
    const [text, setText] = useState(String(value));
    useEffect(() => setText(String(value)), [value]);

    const n = Number(text);
    const valid = /^\d+$/.test(text) && n >= min && n <= max;

    return (
        <input
            className={`ppc-input${valid ? "" : " bad"}`}
            inputMode="numeric"
            maxLength={String(max).length}
            value={text}
            disabled={disabled}
            aria-invalid={!valid}
            onChange={e => {
                const v = e.target.value.replace(/\D/g, "");
                setText(v);
                const num = Number(v);
                if (v && num >= min && num <= max) onChange(num);
            }}
            onBlur={() => { if (!valid) setText(String(value)); }}
        />
    );
}

function SettingRow({ label, note, children }: { label: string; note?: string; children: any; }) {
    return (
        <div className="ppc-row">
            <div style={{ minWidth: 0 }}>
                <div className="ppc-label">{label}</div>
                {note && <div className="ppc-note">{note}</div>}
            </div>
            {children}
        </div>
    );
}

function Panel() {
    useStoreVersion();
    settings.use(ALL_KEYS as any);

    const rootRef = useRef<HTMLDivElement>(null);
    const [info, setInfo] = useState<{ dir: string; count: number; bytes: number; } | null>(null);

    const running = runLive;
    const phase = run?.phase;

    // unmount = settings closed somehow, cancel
    useEffect(() => {
        panelMounted++;
        panelRoot = rootRef.current;
        installCloseGuard();
        return () => {
            panelMounted = Math.max(0, panelMounted - 1);
            if (panelMounted === 0) {
                panelRoot = null;
                removeCloseGuard();
                if (runLive) cancelRun("settings closed");
            }
        };
    }, []);

    useEffect(() => {
        if (!active || runLive) return;
        let stale = false;
        Native.getCacheInfo().then(i => { if (!stale) setInfo(i); }).catch(noop);
        return () => { stale = true; };
    }, [phase, indexVersion, active]);

    const counts: Record<string, number> = {};
    for (const e of localIndex.values()) for (const c of e.categories) counts[c] = (counts[c] ?? 0) + 1;

    const canAct = active && !running && enabledCategoryCount() > 0;
    const r = run;
    const pct = r && r.total ? Math.min(100, (processedCount(r) / r.total) * 100) : 0;

    const confirmClear = () => {
        Alerts.show({
            title: "Clear preview cache?",
            body: `This permanently deletes ${info ? `${info.count} cached files (${formatBytes(info.bytes)})` : "all cached files"} and cancels any running fetch. This can't be undone.`,
            confirmText: "Clear cache",
            cancelText: "Cancel",
            onConfirm: () => void clearCache()
        } as any);
    };

    const openFolder = async () => {
        try {
            const err = await Native.openCacheFolder();
            if (err) notify(`Could not open the cache folder: ${err}`, "FAILURE");
        } catch {
            notify("Could not open the cache folder.", "FAILURE");
        }
    };

    return (
        <div ref={rootRef} className="ppc">
            <style>{PANEL_CSS}</style>

            {!active && <div className="ppc-note" style={{ marginTop: 8 }}>The plugin is off. Turn it on to use the cache.</div>}

            <div className="ppc-title">Preload</div>
            {CATEGORIES.map(c => (
                <SettingRow key={c.id} label={c.label} note={active ? `${c.desc} ${counts[c.id] ?? 0} cached.` : c.desc}>
                    <Toggle label={c.label} checked={!!cfg(c.key)} onChange={v => setCfg(c.key, v as any)} />
                </SettingRow>
            ))}

            <div className="ppc-title">Options</div>
            <SettingRow label="Use cached previews" note="Load from the local cache instead of the network when possible.">
                <Toggle label="Use cached previews" checked={cfg("serveFromCache")} onChange={v => setCfg("serveFromCache", v)} />
            </SettingRow>
            <SettingRow label="Cache still frames of animated emojis" note="Adds one extra file per animated emoji.">
                <Toggle label="Cache still frames" checked={cfg("includeStillFrames")} onChange={v => setCfg("includeStillFrames", v)} />
            </SettingRow>
            <SettingRow label="Re-verify old files" note="Checks older files for changes when fetching uncached.">
                <Toggle label="Re-verify old files" checked={cfg("revalidateOnFetch")} onChange={v => setCfg("revalidateOnFetch", v)} />
            </SettingRow>
            <SettingRow label="Re-verify after (days)" note="1 to 365">
                <NumberField value={cfg("revalidateAfterDays")} min={1} max={365} onChange={v => setCfg("revalidateAfterDays", v)} disabled={!cfg("revalidateOnFetch")} />
            </SettingRow>
            <SettingRow label="Parallel downloads" note="1 to 16">
                <NumberField value={cfg("concurrency")} min={1} max={16} onChange={v => setCfg("concurrency", v)} />
            </SettingRow>
            <SettingRow label="Max file size (MB)" note="1 to 1024">
                <NumberField value={cfg("maxFileSizeMB")} min={1} max={1024} onChange={v => setCfg("maxFileSizeMB", v)} />
            </SettingRow>

            <div className="ppc-title">Cache</div>
            <div className="ppc-note" style={{ wordBreak: "break-all" }}>
                {active && info ? `${info.count} files, ${formatBytes(info.bytes)} · ${info.dir}` : "-"}
            </div>
            <div className="ppc-btns">
                <Btn disabled={!canAct} onClick={() => void startRun("refetch")}>Refetch All</Btn>
                <Btn disabled={!canAct} onClick={() => void startRun("uncached")}>Fetch Uncached Only</Btn>
                {running && <Btn kind="gray" onClick={() => cancelRun("cancelled by user")}>Cancel</Btn>}
                <Btn kind="gray" disabled={!active} onClick={() => void openFolder()}>Open Cache Folder</Btn>
                <Btn kind="red" disabled={!active} onClick={confirmClear}>Clear Cache</Btn>
            </div>

            {r && (
                <div>
                    <div className={`ppc-bar${r.phase === "cancelled" || r.phase === "error" ? " bad" : ""}`}><div style={{ width: `${pct}%` }} /></div>
                    <div className="ppc-label" style={{ marginTop: 8 }}>
                        {cachedCount(r)} of {r.total} files cached{r.failed ? `, ${r.failed} failed` : ""}
                    </div>
                    <div className="ppc-note">{r.message}</div>
                    {r.errors.length > 0 && (
                        <details>
                            <summary>Errors ({r.errors.length})</summary>
                            <div className="ppc-log">{r.errors.slice(-20).map((e, i) => <div key={i}>{e}</div>)}</div>
                        </details>
                    )}
                </div>
            )}

            <div className="ppc-title">Diagnostics</div>
            <div className="ppc-note">{stats.served} loaded from cache, {stats.missed} from the network</div>
            {recentMisses.length > 0 && (
                <details>
                    <summary>Recent uncached media ({recentMisses.length})</summary>
                    <div className="ppc-log">{[...recentMisses].reverse().slice(0, 25).map((u, i) => <div key={i}>{u}</div>)}</div>
                </details>
            )}
            <div className="ppc-btns">
                <Btn kind="gray" disabled={!active} onClick={resetDiagnostics}>Reset</Btn>
            </div>
        </div>
    );
}

// plugin

export default definePlugin({
    name: "PersistentPreviewCache",
    description: "Caches full previews of favorited GIFs, stickers and emojis (plus server emojis/stickers) on disk and loads them instantly from there in Discord's pickers.",
    authors: [{ name: "echodotvbs", id: 1465212998065852447n }],
    settings,

    async start() {
        active = true;
        try {
            await refreshIndex();
        } catch (e) {
            logger.error("Could not load the cache index:", e);
        }
        if (!active) return;
        syncRuntime();
        emit(true);
    },

    stop() {
        active = false;
        warmToken++;

        cancelRun("plugin disabled", false);
        try { void Native.abortAll().catch(noop); } catch { }

        uninstallInterceptors();
        removeCloseGuard();
        revokeAllBlobs();

        localIndex = new Map();
        badKeys.clear();
        keyCache.clear();
        looseCache.clear();
        looseMap.clear();
        resetDiagnostics();
        run = null;
        runLive = false;
        currentQueue = null;
        confirmOpen = false;

        if (emitTimer) {
            clearTimeout(emitTimer);
            emitTimer = null;
        }
        emit(true);
    }
});
