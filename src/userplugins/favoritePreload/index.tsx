/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { defs } from "@equicordplugins/favoriteAnything/utils";
import { debounce } from "@shared/debounce";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { StickerFormatType } from "@vencord/discord-types/enums";
import { Alerts, Constants, EmojiStore, RestAPI, StickersStore, useEffect, useState, UserSettingsActionCreators, UserSettingsProtoStore } from "@webpack/common";

type Kind = "gifs" | "stickers" | "emojis";
type Mode = "auto" | "missing" | "all";
type Media = HTMLImageElement | HTMLMediaElement | HTMLSourceElement;
type Progress = (done: number, total: number, failed: number) => void;

interface Item {
    key: string;
    url: string;
    kind: Kind;
    eager: boolean;
    preview: boolean;
}

interface Job {
    id: string;
    ui: boolean;
    controller: AbortController;
    onProgress?: Progress;
}

interface Options {
    gifs: boolean;
    stickers: boolean;
    emojis: boolean;
    serverStickers: boolean;
    serverEmojis: boolean;
    maxFileSize: number;
}

interface FrecencySettings {
    favoriteGifs?: { gifs: Record<string, { src: string; format: number; }>; };
    favoriteStickers?: { stickerIds: string[]; };
}

const Native = VencordNative.pluginHelpers.FavoritePreload as PluginNative<typeof import("./native")>;
const logger = new Logger("FavoritePreload");

const KINDS: Kind[] = ["gifs", "stickers", "emojis"];
const DOWNLOAD_CHUNK = 8;
const LOAD_CHUNK = 25;
const MEDIA_TYPES = [HTMLImageElement, HTMLMediaElement, HTMLSourceElement];
const DISCORD_HOSTS = /(^|\.)discord(app)?\.(com|net)$/;
const PROXY_PATH = /^\/external\/[^/]+\/(?:(%3F[^/]*)\/)?(https?)\/(.+)$/;
const MEDIA_SELECTOR = "img[src], video[src], audio[src], source[src]";

const blobs = new Map<string, string>();
const onDisk = new Map<string, Kind>();
const loading = new Map<string, Promise<void>>();
const jobs = new Set<Job>();
const assignments = new WeakMap<Element, string>();
const unhooks: (() => void)[] = [];

let queue: Promise<unknown> = Promise.resolve();
let signature = "";
let started = false;
let paused = false;
let served = 0;
let active: Options;

const settings = definePluginSettings({
    gifs: {
        type: OptionType.BOOLEAN,
        description: "Preload favorite GIFs, media and FavoriteAnything files.",
        default: true,
        restartNeeded: true
    },
    stickers: {
        type: OptionType.BOOLEAN,
        description: "Preload favorite stickers.",
        default: true,
        restartNeeded: true
    },
    emojis: {
        type: OptionType.BOOLEAN,
        description: "Preload favorite emojis, including custom server emojis.",
        default: true,
        restartNeeded: true
    },
    serverStickers: {
        type: OptionType.BOOLEAN,
        description: "Preload every sticker from all your servers.",
        default: false,
        restartNeeded: true
    },
    serverEmojis: {
        type: OptionType.BOOLEAN,
        description: "Preload every emoji from all your servers. This can use a lot of disk space.",
        default: false,
        restartNeeded: true
    },
    maxFileSize: {
        type: OptionType.NUMBER,
        description: "Largest FavoriteAnything file to preload, in MB.",
        default: 50,
        restartNeeded: true
    },
    controls: {
        type: OptionType.COMPONENT,
        description: "Manage the preloaded content.",
        component: Controls
    }
});

function keyOf(src: string): string | null {
    const url = URL.parse(src, location.origin);
    if (url?.protocol !== "https:") return null;

    const proxied = DISCORD_HOSTS.test(url.hostname) && url.pathname.match(PROXY_PATH);
    if (proxied) {
        const [, query = "", protocol, rest] = proxied;
        return keyOf(`${protocol}://${rest}${decodeURIComponent(query)}`);
    }

    const emoji = url.pathname.match(/^\/emojis\/(\d+)\.(\w+)$/);
    if (emoji) {
        const animated = url.searchParams.get("animated") === "true" || emoji[2] === "gif";
        return `emoji:${emoji[1]}:${animated ? "a" : "s"}`;
    }

    const sticker = url.pathname.match(/^\/stickers\/(\d+)\./);
    if (sticker) return `sticker:${sticker[1]}:${url.searchParams.get("passthrough") === "false" ? "s" : "a"}`;

    const host = url.hostname.replace("media.discordapp.net", "cdn.discordapp.com");
    return `gif:${host}${url.pathname}${DISCORD_HOSTS.test(host) ? "" : url.search}`;
}

function collect() {
    const { favoriteGifs, favoriteStickers }: FrecencySettings = UserSettingsProtoStore.frecencyWithoutFetchingLatest;
    const items = new Map<string, Item>();

    function add(kind: Kind, key: string | null, url: string, eager: boolean, preview = true) {
        if (key && !items.has(key)) items.set(key, { key, url, kind, eager, preview });
    }

    function addSticker(id: string, eager: boolean) {
        const sticker = StickersStore.getStickerById(id);
        if (!sticker || sticker.format_type === StickerFormatType.LOTTIE) return;

        const ext = sticker.format_type === StickerFormatType.GIF ? "gif" : "png";
        const url = `https://media.discordapp.net/stickers/${id}.${ext}?size=320`;
        if (sticker.format_type === StickerFormatType.PNG) return add("stickers", `sticker:${id}:s`, url, eager);

        add("stickers", `sticker:${id}:s`, `${url}&passthrough=false`, eager);
        add("stickers", `sticker:${id}:a`, `${url}&passthrough=true`, eager);
    }

    function addEmoji(id: string, animated: boolean, eager: boolean) {
        const url = `https://cdn.discordapp.com/emojis/${id}.webp?size=128&quality=lossless`;
        add("emojis", `emoji:${id}:s`, url, eager);
        if (animated) add("emojis", `emoji:${id}:a`, `${url}&animated=true`, eager);
    }

    if (active.gifs) {
        for (const { src, format } of Object.values(favoriteGifs?.gifs ?? {})) {
            const absolute = URL.parse(src, location.origin)?.href ?? src;
            add("gifs", keyOf(src), absolute, true);
            if (format) continue;

            const file = defs.decode(URL.parse(src)?.hash.slice(1) ?? "")?.data;
            if (!file?.url || file.size > active.maxFileSize * 1024 ** 2) continue;

            const preview = /^(image|video|audio)\//.test(file.content_type ?? "");
            add("gifs", keyOf(file.url), file.url, true, preview);
        }
    }

    if (active.stickers) favoriteStickers?.stickerIds.forEach(id => addSticker(id, true));

    if (active.emojis) {
        for (const emoji of EmojiStore.getDisambiguatedEmojiContext().favorites ?? []) {
            if ("id" in emoji && emoji.id) addEmoji(emoji.id, emoji.animated, true);
        }
    }

    if (active.serverStickers) {
        for (const stickers of StickersStore.getAllGuildStickers().values()) {
            stickers.forEach(sticker => addSticker(sticker.id, false));
        }
    }

    if (active.serverEmojis) {
        for (const guild of Object.values(EmojiStore.getGuilds())) {
            guild.emojis.forEach(emoji => addEmoji(emoji.id, emoji.animated, false));
        }
    }

    return [...items.values()];
}

function isAttachment(url: URL) {
    return (url.hostname === "cdn.discordapp.com" || url.hostname === "media.discordapp.net") && url.pathname.startsWith("/attachments/");
}

async function signUrls(items: Item[]) {
    const unsigned = new Map<Item, string>();
    for (const item of items) {
        const url = URL.parse(item.url);
        if (url && isAttachment(url)) unsigned.set(item, url.origin + url.pathname);
    }

    const signed = new Map<string, string>();
    if (unsigned.size) {
        try {
            const { body } = await RestAPI.post({
                url: Constants.Endpoints.ATTACHMENTS_REFRESH_URLS,
                body: { attachment_urls: [...unsigned.values()] }
            });
            for (const { original, refreshed } of body.refreshed_urls) signed.set(original, refreshed);
        } catch (error) {
            logger.warn("Could not refresh attachment URLs", error);
        }
    }

    return items.map(({ key, url, ...item }) => {
        const original = URL.parse(url);
        return { key, url: (original && signed.get(original.origin + original.pathname)) ?? url };
    });
}

function release(keep: (key: string) => boolean = () => false) {
    for (const [key, url] of blobs) {
        if (keep(key)) continue;
        URL.revokeObjectURL(url);
        blobs.delete(key);
    }
}

async function loadBlobs(kind: Kind, keys: string[], signal?: AbortSignal) {
    for (let i = 0; i < keys.length && !signal?.aborted; i += LOAD_CHUNK) {
        for (const { key, type, data } of await Native.load(kind, keys.slice(i, i + LOAD_CHUNK))) {
            if (!started) return;

            const old = blobs.get(key);
            if (old) URL.revokeObjectURL(old);
            blobs.set(key, URL.createObjectURL(new Blob([data], { type })));
        }
    }
}

function isLazy(kind: Kind) {
    return (kind === "stickers" && active.serverStickers) || (kind === "emojis" && active.serverEmojis);
}

async function restoreCache() {
    for (const kind of KINDS) {
        if (!active[kind] && !isLazy(kind)) continue;

        const keys = await Native.keys(kind);
        keys.forEach(key => onDisk.set(key, kind));
        if (!isLazy(kind)) await loadBlobs(kind, keys);
    }
}

async function run(mode: Mode, { id, controller: { signal }, onProgress }: Job) {
    if (!started || signal.aborted || (mode === "auto" && paused)) return;

    const items = collect();
    const next = JSON.stringify(items);
    if (mode === "auto" && next === signature) return;

    const groups: { kind: Kind; eager: boolean; list: Item[]; todo: Item[]; }[] = [];
    for (const eager of [true, false]) {
        for (const kind of KINDS) {
            const list = items.filter(item => item.kind === kind && item.eager === eager);
            if (!list.length) continue;

            const missing = new Set(await Native.missing(kind, list.map(item => item.key)));
            const todo = mode === "all" ? list : list.filter(item => missing.has(item.key));
            groups.push({ kind, eager, list, todo });

            for (const { key, preview } of list) {
                if (preview && !missing.has(key)) onDisk.set(key, kind);
            }
        }
    }

    const total = groups.reduce((sum, group) => sum + group.todo.length, 0);
    let done = 0;
    let failed = 0;
    onProgress?.(done, total, failed);

    for (const { kind, eager, list } of groups) {
        if (!eager) continue;

        const cached = list.filter(item => onDisk.has(item.key) && !blobs.has(item.key));
        await loadBlobs(kind, cached.map(item => item.key), signal);
    }

    for (const { kind, eager, todo } of groups) {
        for (let i = 0; i < todo.length; i += DOWNLOAD_CHUNK) {
            const chunk = await signUrls(todo.slice(i, i + DOWNLOAD_CHUNK));
            if (signal.aborted) return;

            failed += await Native.download(id, kind, chunk);
            done += chunk.length;
            onProgress?.(done, total, failed);

            const keys = todo.slice(i, i + DOWNLOAD_CHUNK).filter(item => item.preview).map(item => item.key);
            keys.forEach(key => onDisk.set(key, kind));
            if (eager) {
                await loadBlobs(kind, keys, signal);
            } else {
                for (const key of keys) {
                    const url = blobs.get(key);
                    if (url) URL.revokeObjectURL(url);
                    blobs.delete(key);
                }
            }
        }
    }

    if (signal.aborted) return;

    if (mode === "all") {
        for (const kind of KINDS) {
            const keys = items.filter(item => item.kind === kind).map(item => item.key);
            if (keys.length) await Native.prune(kind, keys);
        }
    }
    if (failed) logger.warn(`${failed} files could not be downloaded`);

    signature = next;
    scan(document.body);
}

function enqueue(task: () => Promise<void>) {
    return queue = queue.then(task).catch(error => logger.error(error));
}

function refresh(mode: Mode = "auto", ui = false, onProgress?: Progress) {
    if (ui) {
        paused = false;
        for (const job of jobs) {
            if (!job.ui) job.controller.abort();
        }
    }

    const job: Job = { id: crypto.randomUUID(), ui, controller: new AbortController(), onProgress };
    jobs.add(job);
    job.controller.signal.addEventListener("abort", () => void Native.cancel(job.id), { once: true });

    return enqueue(() => run(mode, job).finally(() => jobs.delete(job)));
}

function abortJobs(uiOnly: boolean) {
    for (const job of jobs) {
        if (uiOnly && !job.ui) continue;
        job.controller.abort();
        paused = true;
    }
}

function clearCache() {
    abortJobs(false);
    paused = true;

    return enqueue(async () => {
        await Native.clear();
        release();
        onDisk.clear();
        signature = "";
    });
}

const scheduleRefresh = debounce(() => void refresh(), 2000);

function cachedKey(src: string) {
    const key = keyOf(src);
    if (!key) return null;
    if (onDisk.has(key)) return key;

    const still = key.replace(/:a$/, ":s");
    return onDisk.has(still) ? still : null;
}

function redirect(el: Element, src: string, assign: (url: string) => void) {
    assignments.set(el, src);

    const key = cachedKey(src);
    const kind = key && onDisk.get(key);
    if (!key || !kind) return assign(src);

    const commit = () => {
        if (assignments.get(el) !== src) return;

        const url = blobs.get(key);
        if (url) served++;
        else onDisk.delete(key);

        assign(url ?? src);
        if (el instanceof HTMLSourceElement && el.parentElement instanceof HTMLMediaElement) el.parentElement.load();
    };

    if (blobs.has(key)) return commit();

    let pending = loading.get(key);
    if (!pending) {
        pending = loadBlobs(kind, [key]).finally(() => loading.delete(key));
        loading.set(key, pending);
    }
    pending.then(commit, commit);
}

function hookSources() {
    for (const { prototype } of MEDIA_TYPES) {
        const descriptor = Object.getOwnPropertyDescriptor(prototype, "src");
        const set = descriptor?.set;
        if (!set) continue;

        Object.defineProperty(prototype, "src", {
            ...descriptor,
            set(this: Element, value: string) {
                redirect(this, String(value), url => set.call(this, url));
            }
        });
        unhooks.push(() => Object.defineProperty(prototype, "src", descriptor));
    }

    const original = Element.prototype.setAttribute;
    function setAttribute(this: Element, name: string, value: string) {
        if (name !== "src" || !MEDIA_TYPES.some(type => this instanceof type)) return original.call(this, name, value);
        redirect(this, String(value), url => original.call(this, name, url));
    }

    Element.prototype.setAttribute = setAttribute;
    unhooks.push(() => {
        if (Element.prototype.setAttribute === setAttribute) Element.prototype.setAttribute = original;
    });
}

function swap(el: Media) {
    const { src } = el;
    if (cachedKey(src)) el.src = src;
}

function scan(node: Node) {
    if (!(node instanceof Element)) return;

    if (node.matches(MEDIA_SELECTOR)) swap(node as Media);
    node.querySelectorAll<Media>(MEDIA_SELECTOR).forEach(swap);
}

const observer = new MutationObserver(records => {
    for (const { type, target, addedNodes } of records) {
        if (type === "attributes") scan(target);
        else addedNodes.forEach(scan);
    }
});

function Controls() {
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState("");

    const showUsage = (prefix = "") => Native.stats().then(({ count, bytes }) => {
        const usage = `${count} files, ${(bytes / 1024 ** 2).toFixed(1)} MB, ${served} previews served from cache`;
        setStatus(prefix ? `${prefix}. ${usage}` : usage);
    });

    useEffect(() => {
        showUsage();
        return () => abortJobs(true);
    }, []);

    async function fetchContent(mode: Mode) {
        setBusy(true);
        setStatus("Checking...");

        let result = "Stopped";
        await refresh(mode, true, (done, total, failed) => {
            setStatus(`Fetching ${done} of ${total}`);
            if (done < total) return;
            result = total ? `Fetched ${total - failed} of ${total}` : "Everything is already cached";
        });

        await showUsage(result);
        setBusy(false);
    }

    function confirmClear() {
        Alerts.show({
            title: "Clear preloaded content?",
            body: "This permanently deletes every preloaded file from disk. Your favorites are not affected.",
            confirmText: "Clear",
            confirmColor: "danger",
            cancelText: "Cancel",
            onConfirm: async () => {
                await clearCache();
                await showUsage();
            }
        });
    }

    return (
        <div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <Button variant="secondary" onClick={() => Native.openFolder()}>Open Folder</Button>
                <Button variant="secondary" disabled={busy} onClick={() => fetchContent("missing")}>Fetch Uncached</Button>
                <Button variant="secondary" disabled={busy} onClick={() => fetchContent("all")}>Refetch All</Button>
                <Button variant="dangerPrimary" onClick={confirmClear}>Clear Cache</Button>
            </div>
            <Paragraph style={{ marginTop: "8px" }}>{status}</Paragraph>
        </div>
    );
}

export default definePlugin({
    name: "FavoritePreload",
    description: "Keeps your favorite GIFs, stickers, emojis and files on disk so their previews load instantly.",
    tags: ["Emotes", "Utility"],
    authors: [{ name: "echo.vbs", id: 1465212998065852447n }],
    requiresRestart: true,
    settings,

    flux: {
        CONNECTION_OPEN: scheduleRefresh,
        USER_SETTINGS_PROTO_UPDATE: scheduleRefresh,
        GUILD_EMOJIS_UPDATE: scheduleRefresh,
        GUILD_STICKERS_UPDATE: scheduleRefresh
    },

    start() {
        const { gifs, stickers, emojis, serverStickers, serverEmojis, maxFileSize } = settings.store;
        active = { gifs, stickers, emojis, serverStickers, serverEmojis, maxFileSize };
        started = true;
        paused = false;
        hookSources();
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
        UserSettingsActionCreators.FrecencyUserSettingsActionCreators.loadIfNecessary();
        enqueue(restoreCache);
        refresh();
    },

    stop() {
        started = false;
        abortJobs(false);
        observer.disconnect();
        unhooks.splice(0).forEach(unhook => unhook());
        release();
        onDisk.clear();
        signature = "";
    }
});
