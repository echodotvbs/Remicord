/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DATA_DIR } from "@main/utils/constants";
import { createHash } from "crypto";
import { type IpcMainInvokeEvent, shell } from "electron";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "fs/promises";
import { extname, join, parse } from "path";

export type Kind = "gifs" | "stickers" | "emojis";

interface Item {
    key: string;
    url: string;
}

const ROOT = join(DATA_DIR, "FavoritePreload");
const DIRS: Record<Kind, string> = {
    gifs: join(ROOT, "gifs"),
    stickers: join(ROOT, "stickers"),
    emojis: join(ROOT, "emojis"),
};
const TYPES: Record<string, string> = {
    gif: "image/gif",
    webp: "image/webp",
    png: "image/png",
    apng: "image/apng",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    avif: "image/avif",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    ogg: "audio/ogg",
    wav: "audio/wav",
    flac: "audio/flac",
    m4a: "audio/mp4",
};
const INDEX = "index.json";
const PARALLEL = 8;
const TIMEOUT = 120_000;

const jobs = new Map<string, AbortController>();

const hash = (key: string) => createHash("sha1").update(key).digest("hex");

async function readIndex(kind: Kind) {
    await mkdir(DIRS[kind], { recursive: true });
    const files = new Set(await readdir(DIRS[kind]));
    const json = await readFile(join(DIRS[kind], INDEX), "utf8").then(JSON.parse).catch(() => ({}));
    return new Map(Object.entries<string>(json).filter(([, name]) => files.has(name)));
}

async function writeIndex(kind: Kind, index: Map<string, string>) {
    const path = join(DIRS[kind], INDEX);
    await writeFile(`${path}.part`, JSON.stringify(Object.fromEntries(index), null, 4));
    await rename(`${path}.part`, path);
}

const fileName = (key: string, ext: string) => `${key.replace(/[^\w-]+/g, "_").slice(0, 60)}_${hash(key).slice(0, 12)}.${ext}`;

function extensionFor(url: string, type: string) {
    const fromType = Object.keys(TYPES).find(ext => TYPES[ext] === type);
    const fromUrl = extname(new URL(url).pathname).slice(1).toLowerCase();
    return fromType ?? (/^[a-z0-9]{1,8}$/.test(fromUrl) && fromUrl !== "part" ? fromUrl : "bin");
}

async function downloadFile(kind: Kind, { key, url }: Item, signal: AbortSignal) {
    const part = join(DIRS[kind], `${hash(key)}.part`);
    const combined = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]);

    try {
        const res = await fetch(url, { signal: combined });
        if (!res.ok || !res.body) throw new Error(`${res.status} for ${url}`);

        const type = res.headers.get("content-type")?.split(";")[0] ?? "";
        const name = fileName(key, extensionFor(url, type));

        await writeFile(part, res.body, { signal: combined });
        await rename(part, join(DIRS[kind], name));
        return name;
    } catch (error) {
        await rm(part, { force: true });
        throw error;
    }
}

export async function keys(_: IpcMainInvokeEvent, kind: Kind) {
    return [...(await readIndex(kind)).keys()];
}

export async function missing(_: IpcMainInvokeEvent, kind: Kind, wanted: string[]) {
    const index = await readIndex(kind);
    return wanted.filter(key => !index.has(key));
}

export async function download(_: IpcMainInvokeEvent, jobId: string, kind: Kind, items: Item[]) {
    const controller = new AbortController();
    jobs.set(jobId, controller);
    let failed = 0;

    try {
        const index = await readIndex(kind);
        const todo = items.filter(item => item.url.startsWith("https://"));

        for (let i = 0; i < todo.length && !controller.signal.aborted; i += PARALLEL) {
            await Promise.all(todo.slice(i, i + PARALLEL).map(async item => {
                try {
                    const name = await downloadFile(kind, item, controller.signal);
                    const previous = index.get(item.key);
                    if (previous && previous !== name) await rm(join(DIRS[kind], previous), { force: true });
                    index.set(item.key, name);
                } catch {
                    failed++;
                }
            }));
        }

        await writeIndex(kind, index);
    } finally {
        jobs.delete(jobId);
    }

    return failed;
}

export function cancel(_: IpcMainInvokeEvent, jobId: string) {
    jobs.get(jobId)?.abort();
}

export async function prune(_: IpcMainInvokeEvent, kind: Kind, wanted: string[]) {
    const index = await readIndex(kind);
    const keep = new Set(wanted);
    for (const key of index.keys()) {
        if (!keep.has(key)) index.delete(key);
    }

    const names = new Set([INDEX, ...index.values()]);
    const stale = (await readdir(DIRS[kind])).filter(name => !names.has(name));
    await Promise.all(stale.map(name => rm(join(DIRS[kind], name), { force: true })));
    await writeIndex(kind, index);
}

export async function load(_: IpcMainInvokeEvent, kind: Kind, wanted: string[]) {
    const index = await readIndex(kind);
    const files: { key: string; type: string; data: Uint8Array<ArrayBuffer>; }[] = [];

    for (const key of wanted) {
        const name = index.get(key);
        if (!name) continue;

        const data = await readFile(join(DIRS[kind], name));
        files.push({ key, type: TYPES[parse(name).ext.slice(1)] ?? "application/octet-stream", data: new Uint8Array(data) });
    }

    return files;
}

export async function stats() {
    let count = 0;
    let bytes = 0;

    for (const kind of Object.keys(DIRS) as Kind[]) {
        for (const name of (await readIndex(kind)).values()) {
            const info = await stat(join(DIRS[kind], name)).catch(() => null);
            if (!info) continue;
            count++;
            bytes += info.size;
        }
    }

    return { count, bytes };
}

export async function openFolder() {
    await mkdir(ROOT, { recursive: true });
    await shell.openPath(ROOT);
}

export function clear() {
    return rm(ROOT, { recursive: true, force: true });
}
