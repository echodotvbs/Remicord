// native half of PersistentPreviewCache
// gets loaded even when the plugin is off, so nothing at top level that does stuff

import { createHash } from "crypto";
import { app, IpcMainInvokeEvent, shell } from "electron";
import { promises as fs } from "fs";
import { isIP } from "net";
import { join } from "path";

// types

export interface PublicEntry {
    mime: string;
    size: number;
    fetchedAt: number;
    categories: string[];
}

export interface DownloadRequest {
    key: string;
    url: string;
    categories: string[];
    revalidate: boolean;
    maxBytes: number;
}

export interface DownloadResult {
    status: "downloaded" | "notmodified" | "gone" | "failed" | "cancelled";
    error?: string;
    entry?: PublicEntry;
}

interface Entry extends PublicEntry {
    file: string;
    sha256: string;
    url: string;
    etag?: string;
    lastModified?: string;
}

// constants

const CACHE_FOLDER = "PersistentPreviewCache";
const INDEX_VERSION = 1;
const FILE_RE = /^[a-f0-9]{64}\.[a-z0-9]{1,8}$/;
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const MAX_ATTEMPTS = 3;
const FLUSH_DELAY_MS = 1000;
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const MIME_TO_EXT: Record<string, string> = {
    "image/gif": ".gif",
    "image/png": ".png",
    "image/apng": ".png",
    "image/webp": ".webp",
    "image/jpeg": ".jpg",
    "image/avif": ".avif",
    "image/svg+xml": ".svg",
    "image/bmp": ".bmp",
    "image/x-icon": ".ico",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "audio/mpeg": ".mp3",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "application/json": ".json"
};
const EXT_TO_MIME: Record<string, string> = Object.fromEntries(
    Object.entries(MIME_TO_EXT).map(([m, e]) => [e, m])
);
EXT_TO_MIME[".jpeg"] = "image/jpeg";

// state

let indexPromise: Promise<Map<string, Entry>> | null = null;
let index: Map<string, Entry> | null = null;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushChain: Promise<void> = Promise.resolve();
let generation = 0; // clearCache bumps this

const abortedRuns = new Set<string>();
const runControllers = new Map<string, Set<AbortController>>();

// paths

const cacheDir = () => join(app.getPath("userData"), CACHE_FOLDER);
const filesDir = () => join(cacheDir(), "files");
const indexPath = () => join(cacheDir(), "index.json");

// helpers

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function isEntry(v: any): v is Entry {
    return !!v && typeof v === "object"
        && typeof v.file === "string" && FILE_RE.test(v.file)
        && typeof v.mime === "string"
        && Number.isFinite(v.size)
        && typeof v.sha256 === "string"
        && typeof v.url === "string"
        && Number.isFinite(v.fetchedAt)
        && Array.isArray(v.categories);
}

const toPublic = (e: Entry): PublicEntry => ({
    mime: e.mime,
    size: e.size,
    fetchedAt: e.fetchedAt,
    categories: [...e.categories]
});

function isCancelled(runId: string, gen: number) {
    return abortedRuns.has(runId) || gen !== generation;
}

function isPrivateHost(host: string): boolean {
    const h = host.replace(/^\[|\]$/g, "").toLowerCase();
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan"))
        return true;
    const v = isIP(h);
    if (v === 0) return false;
    if (v === 6) return true; // no raw ipv6
    const [a, b] = h.split(".").map(Number);
    return a === 0 || a === 10 || a === 127
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 100 && b >= 64 && b <= 127)
        || a >= 224;
}

function assertSafeUrl(raw: string) {
    const u = new URL(raw);
    if (u.protocol !== "https:") throw new Error("Only https URLs can be cached");
    if (u.username || u.password) throw new Error("URLs with credentials are not allowed");
    if (isPrivateHost(u.hostname)) throw new Error("Local/private addresses are not allowed");
}

function sniffMime(b: Buffer): string | null {
    if (b.length < 12) return null;
    const s = (a: number, z: number) => b.toString("latin1", a, z);
    if (s(0, 4) === "GIF8") return "image/gif";
    if (b[0] === 0x89 && s(1, 4) === "PNG") return "image/png";
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (s(0, 4) === "RIFF" && s(8, 12) === "WEBP") return "image/webp";
    if (s(4, 8) === "ftyp") return /^avi[fs]$/.test(s(8, 12)) ? "image/avif" : "video/mp4";
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "video/webm";
    return null;
}

function normalizeMime(ct: string | null): string | null {
    if (!ct) return null;
    const m = ct.split(";")[0].trim().toLowerCase();
    if (!m || m === "application/octet-stream" || m === "binary/octet-stream") return null;
    return m;
}

function urlExt(url: string): string | null {
    try {
        const m = /\.([a-z0-9]{1,5})$/i.exec(new URL(url).pathname);
        return m ? `.${m[1].toLowerCase()}` : null;
    } catch {
        return null;
    }
}

function extFor(mime: string, url: string): string {
    return MIME_TO_EXT[mime] ?? urlExt(url) ?? ".bin";
}

// index persistence

async function readIndexFromDisk(): Promise<Map<string, Entry>> {
    await fs.mkdir(filesDir(), { recursive: true });
    const map = new Map<string, Entry>();
    try {
        const parsed = JSON.parse(await fs.readFile(indexPath(), "utf8"));
        if (parsed?.version === INDEX_VERSION && parsed.entries && typeof parsed.entries === "object") {
            for (const [k, v] of Object.entries(parsed.entries)) if (isEntry(v)) map.set(k, v);
        }
    } catch (e: any) {
        if (e?.code !== "ENOENT") {
            // corrupt, keep it around
            await fs.rename(indexPath(), `${indexPath()}.corrupt-${Date.now()}`).catch(() => { });
        }
    }
    return map;
}

function loadIndex(): Promise<Map<string, Entry>> {
    return (indexPromise ??= readIndexFromDisk().then(m => (index = m)));
}

async function writeIndex() {
    if (!index) return;
    const tmp = `${indexPath()}.tmp`;
    const payload = JSON.stringify({ version: INDEX_VERSION, entries: Object.fromEntries(index) });
    await fs.mkdir(cacheDir(), { recursive: true });
    await fs.writeFile(tmp, payload);
    await fs.rename(tmp, indexPath());
}

function scheduleFlush() {
    dirty = true;
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushNow();
    }, FLUSH_DELAY_MS);
}

function flushNow(): Promise<void> {
    if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
    }
    flushChain = flushChain.then(async () => {
        if (!dirty) return;
        dirty = false;
        try {
            await writeIndex();
        } catch (e) {
            dirty = true;
            console.error("[PersistentPreviewCache] failed to write index:", e);
        }
    });
    return flushChain;
}

// file helpers

async function ensureFile(name: string, buf: Buffer) {
    const target = join(filesDir(), name);
    try {
        const st = await fs.stat(target);
        if (st.size === buf.length) return; // same hash, same file
    } catch { }

    await fs.mkdir(filesDir(), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
        await fs.writeFile(tmp, buf);
        await fs.rename(tmp, target);
    } catch (e) {
        await fs.rm(tmp, { force: true }).catch(() => { });
        throw e;
    }
}

async function deleteFileIfUnreferenced(file: string, exceptKey?: string) {
    if (!index) return;
    for (const [k, e] of index) if (k !== exceptKey && e.file === file) return;
    await fs.rm(join(filesDir(), file), { force: true }).catch(() => { });
}

async function dropEntry(key: string) {
    const idx = await loadIndex();
    const e = idx.get(key);
    if (!e) return;
    idx.delete(key);
    scheduleFlush();
    await deleteFileIfUnreferenced(e.file);
}

// network

async function withController<T>(runId: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let set = runControllers.get(runId);
    if (!set) runControllers.set(runId, (set = new Set()));
    set.add(controller);
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        return await fn(controller.signal);
    } finally {
        clearTimeout(timer);
        set.delete(controller);
        if (!set.size) runControllers.delete(runId);
    }
}

async function safeFetch(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        assertSafeUrl(current);
        const res = await fetch(current, { headers, signal, redirect: "manual" });
        if (res.status >= 300 && res.status < 400 && res.status !== 304) {
            const loc = res.headers.get("location");
            try { await res.body?.cancel(); } catch { }
            if (!loc) throw new Error(`HTTP ${res.status} redirect without a location`);
            current = new URL(loc, current).toString();
            continue;
        }
        return res;
    }
    throw new Error("Too many redirects");
}

async function readLimited(res: Response, max: number, signal: AbortSignal): Promise<Buffer> {
    const declared = Number(res.headers.get("content-length"));
    if (declared && declared > max) throw new Error("File exceeds the size limit");

    if (!res.body) {
        const ab = await res.arrayBuffer();
        if (ab.byteLength > max) throw new Error("File exceeds the size limit");
        return Buffer.from(ab);
    }

    const reader = (res.body as any).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (; ;) {
        if (signal.aborted) throw new Error("Aborted");
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > max) {
            try { await reader.cancel(); } catch { }
            throw new Error("File exceeds the size limit");
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks);
}

// ipc

export async function beginRun(_: IpcMainInvokeEvent, runId: string) {
    abortedRuns.delete(runId);
}

export async function abortRun(_: IpcMainInvokeEvent, runId: string) {
    abortedRuns.add(runId);
    for (const c of runControllers.get(runId) ?? []) c.abort();
}

export async function abortAll(_: IpcMainInvokeEvent) {
    for (const [id, set] of runControllers) {
        abortedRuns.add(id);
        for (const c of set) c.abort();
    }
}

export async function getIndex(_: IpcMainInvokeEvent): Promise<Record<string, PublicEntry>> {
    const idx = await loadIndex();
    const out: Record<string, PublicEntry> = {};
    for (const [k, e] of idx) out[k] = toPublic(e);
    return out;
}

export async function getCacheInfo(_: IpcMainInvokeEvent) {
    const idx = await loadIndex();
    const seen = new Set<string>();
    let bytes = 0;
    for (const e of idx.values()) {
        if (seen.has(e.file)) continue;
        seen.add(e.file);
        bytes += e.size;
    }
    return { dir: cacheDir(), count: idx.size, files: seen.size, bytes };
}

// drops the entry if size/hash is off
export async function readFile(_: IpcMainInvokeEvent, key: string): Promise<{ mime: string; data: Uint8Array; } | null> {
    if (typeof key !== "string") return null;
    const idx = await loadIndex();
    const e = idx.get(key);
    if (!e) return null;
    try {
        const buf = await fs.readFile(join(filesDir(), e.file));
        if (buf.length !== e.size || sha256(buf) !== e.sha256) throw new Error("integrity check failed");
        return { mime: e.mime, data: new Uint8Array(buf) };
    } catch {
        await dropEntry(key);
        return null;
    }
}

export async function downloadAsset(_: IpcMainInvokeEvent, runId: string, req: DownloadRequest): Promise<DownloadResult> {
    if (abortedRuns.has(runId)) return { status: "cancelled" };
    if (!req || typeof req.key !== "string" || req.key.length > 600 || typeof req.url !== "string" || !Array.isArray(req.categories))
        return { status: "failed", error: "Invalid request" };

    const gen = generation;
    const idx = await loadIndex();
    const existing = idx.get(req.key);
    const categories = req.categories.filter(c => typeof c === "string").slice(0, 16);
    const maxBytes = Math.max(1024, Math.min(Number(req.maxBytes) || 100 * 1024 * 1024, 1024 ** 3));

    const headers: Record<string, string> = { Accept: "*/*", "User-Agent": BROWSER_UA };
    if (req.revalidate && existing) {
        if (existing.etag) headers["If-None-Match"] = existing.etag;
        if (existing.lastModified) headers["If-Modified-Since"] = existing.lastModified;
    }

    let lastError = "Unknown error";

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (isCancelled(runId, gen)) return { status: "cancelled" };

        try {
            const out = await withController(runId, async signal => {
                const res = await safeFetch(req.url, headers, signal);

                if (res.status === 304 && existing) {
                    try { await res.body?.cancel(); } catch { }
                    return { kind: "notmodified" as const };
                }
                if (res.status === 404 || res.status === 410) {
                    try { await res.body?.cancel(); } catch { }
                    return { kind: "gone" as const };
                }
                if (!res.ok) {
                    try { await res.body?.cancel(); } catch { }
                    return { kind: "http" as const, status: res.status };
                }

                const contentType = res.headers.get("content-type");
                if (/^text\/html/i.test(contentType ?? "")) {
                    try { await res.body?.cancel(); } catch { }
                    return { kind: "bad" as const, error: "Server returned a web page instead of media" };
                }

                const data = await readLimited(res, maxBytes, signal);
                return {
                    kind: "data" as const,
                    data,
                    contentType,
                    etag: res.headers.get("etag") ?? undefined,
                    lastModified: res.headers.get("last-modified") ?? undefined
                };
            });

            if (isCancelled(runId, gen)) return { status: "cancelled" };

            switch (out.kind) {
                case "notmodified": {
                    if (!existing || gen !== generation) return { status: "cancelled" };
                    existing.fetchedAt = Date.now();
                    existing.categories = [...new Set([...existing.categories, ...categories])];
                    scheduleFlush();
                    return { status: "notmodified", entry: toPublic(existing) };
                }
                case "gone": {
                    if (existing && req.revalidate) {
                        await dropEntry(req.key);
                        return { status: "gone" };
                    }
                    return { status: "failed", error: "HTTP 404/410 (asset no longer exists)" };
                }
                case "bad":
                    return { status: "failed", error: out.error };
                case "http": {
                    lastError = `HTTP ${out.status}`;
                    if (out.status === 429 || out.status >= 500) break; // retry
                    return { status: "failed", error: lastError };
                }
                case "data": {
                    const buf = out.data;
                    if (!buf.length) return { status: "failed", error: "Empty response" };

                    const mime = sniffMime(buf) ?? normalizeMime(out.contentType)
                        ?? EXT_TO_MIME[urlExt(req.url) ?? ""] ?? "application/octet-stream";
                    const hash = sha256(buf);
                    const file = `${hash}${extFor(mime, req.url)}`;

                    // check again before writing
                    if (isCancelled(runId, gen)) return { status: "cancelled" };
                    await ensureFile(file, buf);

                    if (gen !== generation) {
                        // cache got cleared meanwhile
                        await fs.rm(join(filesDir(), file), { force: true }).catch(() => { });
                        return { status: "cancelled" };
                    }

                    const previousFile = existing?.file;
                    const entry: Entry = {
                        file,
                        mime,
                        size: buf.length,
                        sha256: hash,
                        url: req.url,
                        etag: out.etag,
                        lastModified: out.lastModified,
                        fetchedAt: Date.now(),
                        categories: [...new Set([...(existing?.categories ?? []), ...categories])]
                    };
                    idx.set(req.key, entry);
                    scheduleFlush();

                    if (previousFile && previousFile !== file) await deleteFileIfUnreferenced(previousFile, req.key);
                    return { status: "downloaded", entry: toPublic(entry) };
                }
            }
        } catch (e) {
            if (isCancelled(runId, gen)) return { status: "cancelled" };
            lastError = errMsg(e);
            if (/size limit|not allowed|Only https|Invalid URL/i.test(lastError)) return { status: "failed", error: lastError };
        }

        if (attempt < MAX_ATTEMPTS) {
            await sleep(400 * attempt);
        }
    }

    return { status: "failed", error: lastError };
}

// add categories to stuff thats already cached
export async function tagAssets(_: IpcMainInvokeEvent, items: { key: string; categories: string[]; }[]) {
    const idx = await loadIndex();
    let changed = false;
    for (const it of items ?? []) {
        const e = idx.get(it?.key);
        if (!e || !Array.isArray(it.categories)) continue;
        const merged = [...new Set([...e.categories, ...it.categories.filter(c => typeof c === "string")])];
        if (merged.length !== e.categories.length) {
            e.categories = merged;
            changed = true;
        }
    }
    if (changed) scheduleFlush();
}

export async function removeEntry(_: IpcMainInvokeEvent, key: string) {
    if (typeof key === "string") await dropEntry(key);
}

// drop entries with missing files, remove leftover tmp files
export async function reconcile(_: IpcMainInvokeEvent) {
    const idx = await loadIndex();
    let removed = 0;
    for (const [k, e] of [...idx]) {
        try {
            await fs.access(join(filesDir(), e.file));
        } catch {
            idx.delete(k);
            removed++;
        }
    }
    try {
        for (const name of await fs.readdir(filesDir()))
            if (name.endsWith(".tmp")) await fs.rm(join(filesDir(), name), { force: true });
    } catch { }
    if (removed) scheduleFlush();
    return { removed };
}

export async function flushIndex(_: IpcMainInvokeEvent) {
    await flushNow();
}

export async function openCacheFolder(_: IpcMainInvokeEvent): Promise<string | null> {
    await fs.mkdir(cacheDir(), { recursive: true });
    const err = await shell.openPath(cacheDir());
    return err || null;
}

export async function clearCache(_: IpcMainInvokeEvent) {
    generation++;
    for (const [id, set] of runControllers) {
        abortedRuns.add(id);
        for (const c of set) c.abort();
    }
    if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
    }
    await flushChain.catch(() => { });
    dirty = false;
    await fs.rm(cacheDir(), { recursive: true, force: true });
    await fs.mkdir(filesDir(), { recursive: true });
    index = null;
    indexPromise = null;
}
