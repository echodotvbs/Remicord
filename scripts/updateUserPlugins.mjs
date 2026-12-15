/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Remicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// updates a fixed list of userplugins from LostMorality/cordmuffin
// usage: pnpm updateuserp [--dry-run] [--only a,b] [--force] [--atomic] [--keep-extra] [-v]

import "./checkNodeVersion.js";

import { createHash, randomBytes } from "crypto";
import { appendFileSync, existsSync, realpathSync } from "fs";
import fsp from "fs/promises";
import { basename, dirname, join, resolve, sep } from "path";
import { fileURLToPath } from "url";

const UPSTREAM = Object.freeze({
    owner: "LostMorality",
    repo: "cordmuffin",
    pluginRoot: "custom-creations"
});

// dir = folder name upstream. nothing outside this list gets touched
const PLUGINS = Object.freeze([
    { name: "BadgeTierViewer", dir: "badgeTierViewer" },
    { name: "Discrub Loader", dir: "discrubLoader" },
    { name: "GameIdler", dir: "gameIdler" },
    { name: "HDRStreamFix", dir: "hdrStreamFix" },
    { name: "HideClientBadges", dir: "hideClientBadges" },
    { name: "OfficialCustomTypingIndicator", dir: "officialCustomTypingIndicator" },
    { name: "PlatformSpooferPlus", dir: "platformSpooferPlus" },
    { name: "QuestRunner", dir: "questRunner" },
    { name: "ShrinkUploads", dir: "shrinkUploads" },
    { name: "StreamIdler", dir: "streamIdler" }
]);

const ALLOWED_HOSTS = new Set(["api.github.com", "raw.githubusercontent.com"]);
const USER_AGENT = "remicord-userplugin-updater";

const NET = Object.freeze({
    timeoutMs: 30_000,
    attempts: 4,
    baseDelayMs: 600,
    maxWaitMs: 30_000,
    concurrency: 6,
    integrityAttempts: 3
});

const LIMITS = Object.freeze({
    filesPerPlugin: 300,
    bytesPerFile: 5 * 1024 * 1024,
    bytesPerPlugin: 25 * 1024 * 1024
});

const KEEP_BACKUP_RUNS = 3;
const KEEP_LOG_FILES = 10;
const LOCK_STALE_MS = 60 * 60_000;
// os junk, ignored when checking for local changes
const JUNK_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TARGET_ROOT = join(ROOT, "src", "userplugins");
// has to stay out of src/userplugins, the build imports every non-dot entry in there
const WORK_DIR = join(ROOT, "node_modules", ".cache", "remicord-userplugin-updater");
const STAGING_DIR = join(WORK_DIR, "staging");
const BACKUP_DIR = join(WORK_DIR, "backups");
const LOG_DIR = join(WORK_DIR, "logs");
const JOURNAL_FILE = join(WORK_DIR, "journal.json");
const LOCK_FILE = join(WORK_DIR, "lock");

const ctx = { abort: new AbortController(), interrupted: false, verbose: false, logFile: null };

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const ANSI = { reset: "\x1b[0m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m" };
const LEVEL_COLOR = { INFO: "", STEP: ANSI.cyan, OK: ANSI.green, WARN: ANSI.yellow, ERROR: ANSI.red, DEBUG: ANSI.dim };

function emit(level, msg) {
    const now = new Date();
    const clock = now.toTimeString().slice(0, 8);
    const tag = level.padEnd(5);
    const out = level === "ERROR" ? console.error : console.log;
    out(useColor
        ? `${ANSI.dim}[${clock}]${ANSI.reset} ${LEVEL_COLOR[level]}${tag}${ANSI.reset} ${msg}`
        : `[${clock}] ${tag} ${msg}`);
    if (ctx.logFile) {
        try {
            appendFileSync(ctx.logFile, `${now.toISOString()} ${tag} ${msg}\n`);
        } catch {
            ctx.logFile = null;
        }
    }
}

const log = {
    info: m => emit("INFO", m),
    step: m => emit("STEP", m),
    ok: m => emit("OK", m),
    warn: m => emit("WARN", m),
    error: m => emit("ERROR", m),
    debug: m => ctx.verbose && emit("DEBUG", m)
};

class InterruptedError extends Error {
    constructor() {
        super("Interrupted");
        this.name = "InterruptedError";
    }
}

// retrying wont fix these
class PermanentError extends Error {
    constructor(message) {
        super(message);
        this.name = "PermanentError";
    }
}

function throwIfInterrupted() {
    if (ctx.interrupted) throw new InterruptedError();
}

function sleep(ms) {
    return new Promise((resolveSleep, reject) => {
        const { signal } = ctx.abort;
        if (signal.aborted) return reject(new InterruptedError());
        const onAbort = () => {
            clearTimeout(timer);
            reject(new InterruptedError());
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolveSleep();
        }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

// not abortable on purpose, rollback still needs this after ctrl+c
const plainSleep = ms => new Promise(r => setTimeout(r, ms));

const gitBlobSha = buf => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
const toLf = buf => buf.includes(0x0d) ? Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1") : buf;
const errText = e => (e?.cause?.code ?? e?.code ?? e?.message ?? String(e));
const shortSha = sha => sha.slice(0, 7);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const isJunk = rel => JUNK_FILES.has(basename(rel).toLowerCase());

async function exists(p) {
    try {
        await fsp.lstat(p);
        return true;
    } catch (e) {
        if (e.code === "ENOENT") return false;
        throw e;
    }
}

const rmForce = p => fsp.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

// windows throws EPERM/EBUSY for a bit while an editor or antivirus has the folder open
async function renameRetry(src, dst) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fsp.rename(src, dst);
        } catch (e) {
            const transient = e.code === "EPERM" || e.code === "EBUSY" || e.code === "EACCES";
            if (!transient || attempt >= 6) throw e;
            await plainSleep(150 * attempt);
        }
    }
}

// plain rename, or copy + rename when node_modules is on another volume (docker etc).
// the temp name starts with a dot so the build skips it
async function moveDir(src, dst) {
    await fsp.mkdir(dirname(dst), { recursive: true });
    try {
        return await renameRetry(src, dst);
    } catch (e) {
        if (e.code !== "EXDEV") throw e;
    }
    const tmp = join(dirname(dst), `.${basename(dst)}.partial-${randomBytes(4).toString("hex")}`);
    try {
        await fsp.cp(src, tmp, { recursive: true, errorOnExist: true, force: false });
        await renameRetry(tmp, dst);
    } catch (e) {
        await rmForce(tmp).catch(() => { });
        throw e;
    }
    await rmForce(src);
}

async function writeJsonAtomic(file, data) {
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
    await renameRetry(tmp, file);
}

function createLimiter(max) {
    let active = 0;
    const queue = [];
    const pump = () => {
        if (active >= max || !queue.length) return;
        active++;
        const { fn, resolveJob, rejectJob } = queue.shift();
        fn().then(resolveJob, rejectJob).finally(() => {
            active--;
            pump();
        });
    };
    return fn => new Promise((resolveJob, rejectJob) => {
        queue.push({ fn, resolveJob, rejectJob });
        pump();
    });
}

function classifyHttp(res) {
    const status = res.status;
    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const retryAfter = Number(res.headers.get("retry-after"));

    const rateLimited = status === 429 || (status === 403 && (remaining === "0" || Number.isFinite(retryAfter) && retryAfter > 0));
    if (rateLimited) {
        let waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000
            : Number.isFinite(reset) && reset > 0 ? reset * 1000 - Date.now() + 1000
                : NET.baseDelayMs * 4;
        waitMs = Math.max(waitMs, 1000);
        if (waitMs <= NET.maxWaitMs) return { retry: true, delay: waitMs, message: `rate limited (HTTP ${status}), waiting ${Math.ceil(waitMs / 1000)}s` };
        const when = Number.isFinite(reset) && reset > 0 ? ` Limit resets at ${new Date(reset * 1000).toLocaleTimeString()}.` : "";
        return { retry: false, message: `GitHub rate limit reached.${when} Set a GITHUB_TOKEN environment variable to raise the limit, or try again later.` };
    }
    if (status === 408 || status >= 500) return { retry: true, message: `HTTP ${status}` };
    if (status === 404) return { retry: false, message: "HTTP 404 (not found)" };
    return { retry: false, message: `HTTP ${status}` };
}

async function request(url, kind) {
    const { hostname } = new URL(url);
    if (!ALLOWED_HOSTS.has(hostname)) throw new PermanentError(`Refusing to contact non-GitHub host "${hostname}"`);

    const headers = { "User-Agent": USER_AGENT, Accept: kind === "api" ? "application/vnd.github+json" : "*/*" };
    if (kind === "api") {
        headers["X-GitHub-Api-Version"] = "2022-11-28";
        const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
        if (token) headers.Authorization = `Bearer ${token}`;
    }

    const label = url.replace(/^https:\/\//, "").replace(/^raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\//, "raw/");
    let lastError;
    for (let attempt = 1; attempt <= NET.attempts; attempt++) {
        throwIfInterrupted();
        let delay = NET.baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
        try {
            const res = await fetch(url, {
                headers,
                redirect: "follow",
                signal: AbortSignal.any([ctx.abort.signal, AbortSignal.timeout(NET.timeoutMs)])
            });
            const finalHost = new URL(res.url || url).hostname;
            if (!ALLOWED_HOSTS.has(finalHost)) throw new PermanentError(`Request was redirected to non-GitHub host "${finalHost}"`);
            if (res.ok) return Buffer.from(await res.arrayBuffer());

            const verdict = classifyHttp(res);
            await res.body?.cancel().catch(() => { });
            if (!verdict.retry) throw new PermanentError(verdict.message);
            lastError = new Error(verdict.message);
            delay = verdict.delay ?? delay;
        } catch (e) {
            if (e instanceof PermanentError) throw e;
            if (ctx.interrupted) throw new InterruptedError();
            lastError = e;
        }
        if (attempt < NET.attempts) {
            log.warn(`${label}: ${errText(lastError)}; retry ${attempt}/${NET.attempts - 1} in ${(delay / 1000).toFixed(1)}s`);
            await sleep(delay);
        }
    }
    throw new Error(`${label}: gave up after ${NET.attempts} attempts (${errText(lastError)})`);
}

async function apiJson(url) {
    const buf = await request(url, "api");
    try {
        return JSON.parse(buf.toString("utf8"));
    } catch {
        throw new Error(`Invalid JSON from ${url}`);
    }
}

const SHA1 = /^[0-9a-f]{40}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function assertSafeRelPath(rel) {
    // eslint-disable-next-line no-control-regex
    if (!rel || rel.startsWith("/") || /[\\:*?"<>|\u0000-\u001f]/.test(rel)) throw new Error(`unsafe path "${rel}"`);
    for (const seg of rel.split("/")) {
        if (!seg || seg === "." || seg === ".." || /[. ]$/.test(seg) || WINDOWS_RESERVED.test(seg) || seg.toLowerCase() === ".git") {
            throw new Error(`unsafe path "${rel}"`);
        }
    }
}

async function resolveUpstream() {
    const { owner, repo, pluginRoot } = UPSTREAM;
    const base = `https://api.github.com/repos/${owner}/${repo}`;

    log.step(`Resolving upstream ${owner}/${repo}`);
    const meta = await apiJson(base);
    if (String(meta.full_name).toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
        throw new Error(`Upstream identity mismatch: expected ${owner}/${repo} but GitHub says "${meta.full_name}". The repo may have been renamed or moved; refusing to continue.`);
    }
    if (meta.fork !== false) throw new Error(`${owner}/${repo} is reported as a fork; refusing to use it.`);
    if (meta.disabled) throw new Error(`${owner}/${repo} is disabled on GitHub.`);
    if (meta.archived) log.warn("Upstream repository is archived; there will be no new updates.");

    const branch = meta.default_branch;
    if (typeof branch !== "string" || !branch) throw new Error("GitHub did not report a default branch.");

    const commit = await apiJson(`${base}/commits/${encodeURIComponent(branch)}`);
    if (!SHA1.test(commit.sha ?? "")) throw new Error("GitHub returned an invalid commit SHA.");
    const subject = String(commit.commit?.message ?? "").split("\n")[0].slice(0, 80);
    const date = String(commit.commit?.committer?.date ?? "").slice(0, 10);
    log.info(`Latest ${branch}: ${shortSha(commit.sha)}${date ? ` (${date})` : ""}${subject ? ` "${subject}"` : ""}`);

    const rootTree = await apiJson(`${base}/git/trees/${commit.sha}`);
    const rootEntry = rootTree.tree?.find(e => e.path === pluginRoot && e.type === "tree" && SHA1.test(e.sha));
    if (!rootEntry) throw new Error(`Upstream no longer has a "${pluginRoot}" folder at ${shortSha(commit.sha)}.`);

    const tree = await apiJson(`${base}/git/trees/${rootEntry.sha}?recursive=1`);
    if (tree.truncated) throw new Error(`Upstream "${pluginRoot}" listing was truncated by GitHub; refusing to work from an incomplete tree.`);
    if (!Array.isArray(tree.tree)) throw new Error("GitHub returned an unexpected tree format.");

    return { sha: commit.sha, branch, entries: tree.tree };
}

function indexPlugin(upstream, plugin) {
    const prefix = `${plugin.dir}/`;
    if (!upstream.entries.some(e => e.path === plugin.dir && e.type === "tree")) {
        throw new Error(`"${plugin.dir}" does not exist upstream at ${shortSha(upstream.sha)} (renamed or removed?)`);
    }

    const expected = new Map();
    let total = 0;
    for (const e of upstream.entries) {
        if (!e.path.startsWith(prefix)) continue;
        if (e.type === "tree") continue;
        if (e.type !== "blob" || e.mode === "120000") throw new Error(`unsupported entry "${e.path}" (${e.type}, mode ${e.mode}); refusing to install symlinks or submodules`);
        if (!SHA1.test(e.sha ?? "") || !Number.isInteger(e.size) || e.size < 0) throw new Error(`malformed tree entry for "${e.path}"`);
        if (e.size > LIMITS.bytesPerFile) throw new Error(`"${e.path}" is ${e.size} bytes, over the ${LIMITS.bytesPerFile} byte safety limit`);

        const rel = e.path.slice(prefix.length);
        assertSafeRelPath(rel);
        expected.set(rel, { sha: e.sha, size: e.size, mode: e.mode });
        total += e.size;
    }

    if (!expected.size) throw new Error("upstream folder is empty");
    if (expected.size > LIMITS.filesPerPlugin) throw new Error(`${expected.size} files exceeds the safety limit of ${LIMITS.filesPerPlugin}`);
    if (total > LIMITS.bytesPerPlugin) throw new Error(`${total} bytes exceeds the safety limit of ${LIMITS.bytesPerPlugin}`);
    if (![...expected.keys()].some(k => /^index\.tsx?$/.test(k))) throw new Error("upstream folder has no index.ts/index.tsx entry point");
    return expected;
}

function rawUrl(upstream, plugin, rel) {
    const path = [UPSTREAM.pluginRoot, plugin.dir, ...rel.split("/")].map(encodeURIComponent).join("/");
    return `https://raw.githubusercontent.com/${UPSTREAM.owner}/${UPSTREAM.repo}/${upstream.sha}/${path}`;
}

// symlinks and other odd entries are listed in `odd`, never followed
async function scanDir(root) {
    const files = new Map();
    const odd = [];
    async function walk(abs, rel) {
        for (const ent of await fsp.readdir(abs, { withFileTypes: true })) {
            const childRel = rel ? `${rel}/${ent.name}` : ent.name;
            const childAbs = join(abs, ent.name);
            if (ent.isDirectory()) await walk(childAbs, childRel);
            else if (ent.isFile()) files.set(childRel, await fsp.readFile(childAbs));
            else odd.push(childRel);
        }
    }
    await walk(root, "");
    return { files, odd };
}

async function verifyDir(dir, expected, { allowExtra }) {
    const { files, odd } = await scanDir(dir);
    const problems = [];
    for (const [rel, exp] of expected) {
        const buf = files.get(rel);
        if (!buf) problems.push(`missing ${rel}`);
        else if (buf.length !== exp.size || gitBlobSha(buf) !== exp.sha) problems.push(`corrupt ${rel}`);
    }
    if (!allowExtra) {
        for (const rel of files.keys()) if (!expected.has(rel)) problems.push(`unexpected ${rel}`);
        for (const rel of odd) problems.push(`unexpected non-file ${rel}`);
    }
    return problems;
}

// match the existing folder case-insensitively so we keep whatever casing is already there
async function locateTarget(plugin) {
    await fsp.mkdir(TARGET_ROOT, { recursive: true });
    const names = await fsp.readdir(TARGET_ROOT);
    const matches = names.filter(n => n.toLowerCase() === plugin.dir.toLowerCase());

    let name = plugin.dir;
    if (matches.length) {
        if (matches.includes(plugin.dir)) name = plugin.dir;
        else if (matches.length === 1) name = matches[0];
        else throw new Error(`ambiguous local folders differing only by case: ${matches.join(", ")}`);
    }

    const abs = join(TARGET_ROOT, name);
    if (!abs.startsWith(TARGET_ROOT + sep)) throw new Error("resolved target escapes src/userplugins");

    let existed = false;
    try {
        const st = await fsp.lstat(abs);
        if (!st.isDirectory()) throw new Error(`${abs} exists but is not a regular folder (file or symlink); refusing to touch it`);
        existed = true;
    } catch (e) {
        if (e.code !== "ENOENT") throw e;
    }
    return { name, abs, existed };
}

function diffPlugin(expected, local, { force }) {
    const diff = { added: [], changed: [], eolOnly: [], unchanged: [], localOnly: [] };
    const reuse = new Map();

    for (const [rel, exp] of expected) {
        const buf = local.files.get(rel);
        if (!buf) diff.added.push(rel);
        else if (buf.length === exp.size && gitBlobSha(buf) === exp.sha) {
            diff.unchanged.push(rel);
            if (!force) reuse.set(rel, buf);
        } else if (buf.includes(0x0d) && gitBlobSha(toLf(buf)) === exp.sha) diff.eolOnly.push(rel); // crlf checkout, same content
        else diff.changed.push(rel);
    }
    for (const rel of local.files.keys()) if (!expected.has(rel) && !isJunk(rel)) diff.localOnly.push(rel);
    for (const rel of local.odd) if (!isJunk(rel)) diff.localOnly.push(rel);

    return { diff, reuse };
}

function describeDiff(d) {
    const parts = [];
    if (d.added.length) parts.push(`+${d.added.length} new`);
    if (d.changed.length) parts.push(`~${d.changed.length} changed`);
    if (d.localOnly.length) parts.push(`-${d.localOnly.length} local-only`);
    return parts.join(", ") || "no content changes";
}

function listFiles(label, files) {
    if (!files.length) return;
    const shown = files.slice(0, ctx.verbose ? files.length : 6);
    log.info(`    ${label}: ${shown.join(", ")}${shown.length < files.length ? `, +${files.length - shown.length} more` : ""}`);
}

async function buildPlan(upstream, plugin, opts) {
    const plan = { plugin, state: "pending", error: null, expected: null, target: null, local: null, diff: null, reuse: new Map(), stagedDir: null, journal: null, note: "" };
    try {
        plan.expected = indexPlugin(upstream, plugin);
        plan.target = await locateTarget(plugin);
        plan.local = plan.target.existed ? await scanDir(plan.target.abs) : { files: new Map(), odd: [] };
        const { diff, reuse } = diffPlugin(plan.expected, plan.local, opts);
        plan.diff = diff;
        plan.reuse = reuse;

        const drift = diff.added.length || diff.changed.length || (!opts.keepExtra && diff.localOnly.length);
        plan.state = !plan.target.existed || drift || opts.force ? "needs-update" : "up-to-date";
        if (plan.state === "up-to-date" && diff.eolOnly.length) plan.note = `${plural(diff.eolOnly.length, "file")} differ only by line endings (ignored)`;
    } catch (e) {
        if (e instanceof InterruptedError) throw e;
        plan.state = "failed";
        plan.error = e.message;
    }
    return plan;
}

async function downloadVerified(upstream, plan, rel, exp) {
    const url = rawUrl(upstream, plan.plugin, rel);
    let lastProblem = "";
    for (let attempt = 1; attempt <= NET.integrityAttempts; attempt++) {
        const buf = await request(url, "raw");
        if (buf.length === exp.size && gitBlobSha(buf) === exp.sha) return buf;
        lastProblem = buf.length !== exp.size ? `size ${buf.length} != expected ${exp.size}` : "SHA-1 mismatch";
        log.warn(`${plan.plugin.dir}/${rel}: integrity check failed (${lastProblem}); attempt ${attempt}/${NET.integrityAttempts}`);
        if (attempt < NET.integrityAttempts) await sleep(NET.baseDelayMs * attempt);
    }
    throw new Error(`${rel}: failed integrity verification after ${NET.integrityAttempts} downloads (${lastProblem})`);
}

async function writeStaged(destRoot, rel, buf, mode) {
    const abs = join(destRoot, ...rel.split("/"));
    await fsp.mkdir(dirname(abs), { recursive: true });
    await fsp.writeFile(abs, buf, { flag: "wx" });
    if (mode === "100755" && process.platform !== "win32") await fsp.chmod(abs, 0o755).catch(() => { });
}

async function stagePlugin(upstream, plan, stageRoot, limit, opts) {
    const dest = join(stageRoot, plan.plugin.dir);
    plan.stagedDir = dest;
    await fsp.mkdir(dest, { recursive: true });

    let failure = null;
    let downloaded = 0;
    await Promise.all([...plan.expected].map(([rel, exp]) => limit(async () => {
        if (failure || ctx.interrupted) return;
        try {
            let buf = plan.reuse.get(rel);
            if (!buf) {
                buf = await downloadVerified(upstream, plan, rel, exp);
                downloaded++;
            }
            await writeStaged(dest, rel, buf, exp.mode);
        } catch (e) {
            failure ??= e;
        }
    })));
    throwIfInterrupted();
    if (failure) throw failure;

    if (opts.keepExtra) {
        for (const rel of plan.diff.localOnly) {
            const buf = plan.local.files.get(rel);
            if (buf) await writeStaged(dest, rel, buf, "100644");
            else log.warn(`${plan.plugin.dir}/${rel}: not a regular file, not carried over`);
        }
    }

    const problems = await verifyDir(dest, plan.expected, { allowExtra: Boolean(opts.keepExtra) });
    if (problems.length) throw new Error(`staged copy failed verification (${problems.slice(0, 4).join(", ")})`);
    log.debug(`${plan.plugin.dir}: staged ${plan.expected.size} files (${downloaded} downloaded, ${plan.expected.size - downloaded} reused)`);
}

const journal = { runId: null, entries: [] };
const saveJournal = () => writeJsonAtomic(JOURNAL_FILE, journal);

// only deletes what the update itself put there. if the old folder never got moved it's still
// the live one, so leave it alone
async function rollbackEntry(entry) {
    if (entry.existed) {
        if (await exists(entry.backup)) {
            await rmForce(entry.target);
            await moveDir(entry.backup, entry.target);
        }
    } else {
        await rmForce(entry.target);
    }
}

async function swapIn(plan, runId, opts) {
    const target = plan.target.abs;
    const entry = {
        plugin: plan.plugin.dir,
        target,
        backup: join(BACKUP_DIR, runId, plan.plugin.dir),
        existed: await exists(target),
        state: "pending"
    };
    plan.journal = entry;
    journal.entries.push(entry);
    await saveJournal(); // before anything moves, so a crash can be repaired

    try {
        if (entry.existed) await moveDir(target, entry.backup);
        await moveDir(plan.stagedDir, target);
        entry.state = "swapped";
        const problems = await verifyDir(target, plan.expected, { allowExtra: Boolean(opts.keepExtra) });
        if (problems.length) throw new Error(`post-install verification failed (${problems.slice(0, 4).join(", ")})`);
    } catch (e) {
        plan.error = e.message;
        try {
            await rollbackEntry(entry);
            entry.state = "done";
            await saveJournal();
            plan.rolledBack = true;
        } catch (rollbackError) {
            log.error(`${plan.plugin.dir}: ROLLBACK FAILED (${rollbackError.message}). Your previous version is safe at: ${entry.backup}`);
            log.error("Re-run this command; it will try to repair the folder automatically.");
        }
        throw e;
    }
}

async function recoverInterrupted() {
    let raw;
    try {
        raw = JSON.parse(await fsp.readFile(JOURNAL_FILE, "utf8"));
    } catch (e) {
        if (e.code === "ENOENT") return;
        log.warn("Ignoring unreadable journal from an earlier run.");
        await rmForce(JOURNAL_FILE);
        return;
    }

    const pending = (raw.entries ?? []).filter(e => e.state !== "done");
    if (pending.length) log.warn(`Previous run did not finish; restoring ${plural(pending.length, "plugin")} to their last known-good state`);
    for (const entry of pending) {
        // don't trust the journal file, only touch paths directly inside src/userplugins
        const sane = PLUGINS.some(p => p.dir === entry.plugin)
            && typeof entry.target === "string" && typeof entry.backup === "string"
            && dirname(entry.target) === TARGET_ROOT
            && basename(entry.target).toLowerCase() === entry.plugin.toLowerCase()
            && entry.backup.startsWith(BACKUP_DIR + sep);
        if (!sane) {
            log.warn(`Skipping suspicious journal entry for "${entry.plugin}"`);
            continue;
        }
        try {
            await rollbackEntry(entry);
            log.ok(`Restored ${entry.plugin}`);
        } catch (e) {
            throw new Error(`Could not repair ${entry.plugin}: ${e.message}. Your previous version is at ${entry.backup}`);
        }
    }
    await rmForce(JOURNAL_FILE);
}

function pidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === "EPERM";
    }
}

async function acquireLock() {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const handle = await fsp.open(LOCK_FILE, "wx");
            await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
            await handle.close();
            return;
        } catch (e) {
            if (e.code !== "EEXIST") throw e;
            let holder = {};
            try {
                holder = JSON.parse(await fsp.readFile(LOCK_FILE, "utf8"));
            } catch { /* unreadable lock counts as stale */ }
            const fresh = holder.pid && pidAlive(holder.pid) && Date.now() - (holder.startedAt ?? 0) < LOCK_STALE_MS;
            if (fresh) throw new Error(`Another update is already running (pid ${holder.pid}).`);
            log.warn("Removing stale lock from a previous run");
            await rmForce(LOCK_FILE);
        }
    }
    throw new Error("Could not acquire the update lock.");
}

function installSignalHandlers() {
    const handler = signal => {
        if (ctx.interrupted) return process.exit(130);
        ctx.interrupted = true;
        ctx.abort.abort();
        log.warn(`${signal} received: finishing the current step safely (press again to force quit; the next run will self-repair)`);
    };
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
    return () => {
        process.off("SIGINT", handler);
        process.off("SIGTERM", handler);
    };
}

async function pruneOld(dir, keep) {
    try {
        const names = (await fsp.readdir(dir)).sort();
        for (const name of names.slice(0, Math.max(0, names.length - keep))) await rmForce(join(dir, name));
    } catch { /* best effort */ }
}

const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function parseArgs(argv) {
    const opts = { dryRun: false, force: false, atomic: false, keepExtra: false, verbose: false, help: false, only: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--") continue;
        if (arg === "--dry-run" || arg === "-n") opts.dryRun = true;
        else if (arg === "--force" || arg === "-f") opts.force = true;
        else if (arg === "--atomic") opts.atomic = true;
        else if (arg === "--keep-extra") opts.keepExtra = true;
        else if (arg === "--verbose" || arg === "-v") opts.verbose = true;
        else if (arg === "--help" || arg === "-h") opts.help = true;
        else if (arg === "--only" || arg.startsWith("--only=")) {
            const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
            if (!value) throw new Error("--only needs a comma separated list of plugin names");
            opts.only = value.split(",").map(s => s.trim()).filter(Boolean);
        } else throw new Error(`Unknown option: ${arg}`);
    }

    if (opts.only) {
        const picked = new Set();
        for (const wanted of opts.only) {
            const hit = PLUGINS.find(p => norm(p.dir) === norm(wanted) || norm(p.name) === norm(wanted));
            if (!hit) throw new Error(`"${wanted}" is not one of the managed plugins. Valid: ${PLUGINS.map(p => p.dir).join(", ")}`);
            picked.add(hit);
        }
        opts.selected = PLUGINS.filter(p => picked.has(p));
    } else opts.selected = [...PLUGINS];
    return opts;
}

function printUsage() {
    console.log(`Usage: pnpm updateuserp [options]

Updates these plugins in src/userplugins from ${UPSTREAM.owner}/${UPSTREAM.repo}:
  ${PLUGINS.map(p => p.dir).join(", ")}

Options:
  -n, --dry-run        Check and report only; change nothing
  -f, --force          Reinstall even if already identical to upstream
      --only a,b       Only these plugins (folder or display names)
      --atomic         All-or-nothing: if any plugin fails, roll back every plugin changed in this run
      --keep-extra     Keep files that exist locally but not upstream (default: folder mirrors upstream,
                       the previous folder is always kept as a backup)
  -v, --verbose        List every file and debug details
  -h, --help           Show this help

Environment:
  GITHUB_TOKEN         Optional; only raises GitHub's API rate limit
  NO_COLOR             Disable coloured output

Exit codes: 0 ok / up to date, 1 at least one plugin failed (and was left untouched), 2 setup or network failure, 130 interrupted`);
}

function makeRunId() {
    return `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "")}-${randomBytes(2).toString("hex")}`;
}

function printSummary(plans, opts, upstream, runId) {
    log.step("Summary");
    const width = Math.max(...plans.map(p => p.plugin.dir.length));
    for (const plan of plans) {
        const label = plan.plugin.dir.padEnd(width);
        switch (plan.state) {
            case "updated": log.ok(`${label}  updated    ${describeDiff(plan.diff)}`); break;
            case "would-update": log.info(`${label}  would update    ${describeDiff(plan.diff)}${plan.target.existed ? "" : " (new install)"}`); break;
            case "up-to-date": log.info(`${label}  up to date${plan.note ? `  (${plan.note})` : ""}`); break;
            case "skipped": log.warn(`${label}  skipped    ${plan.error ?? ""}`); break;
            default: log.error(`${label}  FAILED     ${plan.error}${plan.rolledBack ? "  [rolled back, previous version intact]" : plan.stagedDir ? "  [nothing installed]" : ""}`);
        }
    }

    const updated = plans.filter(p => p.state === "updated");
    const failed = plans.filter(p => p.state === "failed");
    if (updated.length) {
        log.ok(`Updated ${plural(updated.length, "plugin")} to ${upstream.branch}@${shortSha(upstream.sha)}.`);
        if (updated.some(p => p.target.existed)) log.info(`Previous versions kept in ${join(BACKUP_DIR, runId)}`);
        log.info("Rebuild to apply the changes: pnpm build   (then restart Discord)");
    } else if (!failed.length && !opts.dryRun) log.ok("Everything is already up to date; nothing was changed.");
    if (failed.length) log.error(`${plural(failed.length, "plugin")} failed; see messages above. Failed plugins were not modified.`);
    if (ctx.logFile) log.info(`Log: ${ctx.logFile}`);
}

export async function main(argv = process.argv.slice(2)) {
    let opts;
    try {
        opts = parseArgs(argv);
    } catch (e) {
        console.error(`Error: ${e.message}\n`);
        printUsage();
        return 2;
    }
    if (opts.help) return printUsage(), 0;

    ctx.abort = new AbortController();
    ctx.interrupted = false;
    ctx.verbose = opts.verbose;
    ctx.logFile = null;
    journal.entries = [];

    if (!existsSync(join(ROOT, "package.json")) || !existsSync(join(ROOT, "src"))) {
        console.error(`Error: ${ROOT} does not look like the Remicord repository root.`);
        return 2;
    }

    const runId = makeRunId();
    journal.runId = runId;
    const removeSignalHandlers = installSignalHandlers();
    let locked = false;
    let plans = [];
    let upstream = null;

    try {
        log.info(`Remicord userplugin updater${opts.dryRun ? " (dry run)" : ""}`);
        if (!opts.dryRun) {
            await Promise.all([STAGING_DIR, BACKUP_DIR, LOG_DIR].map(d => fsp.mkdir(d, { recursive: true })));
            ctx.logFile = join(LOG_DIR, `update-${runId}.log`);
            await acquireLock();
            locked = true;
            await recoverInterrupted();
            await rmForce(STAGING_DIR); // leftovers from crashed runs
            await fsp.mkdir(STAGING_DIR, { recursive: true });
        } else if (await exists(JOURNAL_FILE)) {
            log.warn("An interrupted earlier run is pending repair; it will be repaired by the next real run.");
        }

        upstream = await resolveUpstream();

        log.step(`Checking ${plural(opts.selected.length, "plugin")} against ${shortSha(upstream.sha)}`);
        for (const plugin of opts.selected) plans.push(await buildPlan(upstream, plugin, opts));

        for (const plan of plans) {
            if (plan.target && plan.target.name !== plan.plugin.dir) log.info(`${plan.plugin.dir}: using your existing folder "${plan.target.name}"`);
            if (plan.state === "failed") log.error(`${plan.plugin.dir}: ${plan.error}`);
            else if (plan.state === "up-to-date") log.info(`${plan.plugin.dir}: up to date`);
            else {
                log.info(`${plan.plugin.dir}: ${plan.target.existed ? describeDiff(plan.diff) : `new install (${plural(plan.expected.size, "file")})`}`);
                listFiles("new", plan.diff.added);
                listFiles("changed", plan.diff.changed);
                if (plan.diff.localOnly.length) {
                    log.warn(`${plan.plugin.dir}: ${plural(plan.diff.localOnly.length, "local-only file")} ${opts.keepExtra ? "will be kept" : "will not be in the new version (old folder is backed up)"}`);
                    listFiles("local-only", plan.diff.localOnly);
                }
            }
        }

        const todo = plans.filter(p => p.state === "needs-update");

        if (opts.dryRun) {
            for (const plan of todo) plan.state = "would-update";
            printSummary(plans, opts, upstream, runId);
            return plans.some(p => p.state === "failed") ? 1 : 0;
        }

        // download + verify everything before touching any live plugin
        if (todo.length) {
            log.step(`Downloading and verifying ${plural(todo.length, "plugin")}`);
            const limit = createLimiter(NET.concurrency);
            const stageRoot = join(STAGING_DIR, runId);
            await Promise.all(todo.map(async plan => {
                try {
                    await stagePlugin(upstream, plan, stageRoot, limit, opts);
                    plan.state = "staged";
                } catch (e) {
                    if (e instanceof InterruptedError) throw e;
                    plan.state = "failed";
                    plan.error = e.message;
                    log.error(`${plan.plugin.dir}: ${e.message}`);
                }
            }));
        }

        const anyFailedBeforeApply = plans.some(p => p.state === "failed");
        if (opts.atomic && anyFailedBeforeApply) {
            log.error("--atomic: at least one plugin failed, so nothing will be installed.");
            for (const plan of plans) if (plan.state === "staged") {
                plan.state = "skipped";
                plan.error = "not installed (--atomic and another plugin failed)";
            }
        }

        const staged = plans.filter(p => p.state === "staged");
        if (staged.length) {
            log.step(`Installing ${plural(staged.length, "plugin")}`);
            const applied = [];
            for (const plan of staged) {
                if (ctx.interrupted) {
                    plan.state = "skipped";
                    plan.error = "interrupted before install";
                    continue;
                }
                try {
                    await swapIn(plan, runId, opts);
                    applied.push(plan);
                    if (!opts.atomic) {
                        plan.journal.state = "done";
                        await saveJournal();
                    }
                    plan.state = "updated";
                    log.ok(`${plan.plugin.dir}: installed and verified`);
                } catch (e) {
                    plan.state = "failed";
                    plan.error = plan.error ?? e.message;
                    log.error(`${plan.plugin.dir}: ${plan.error}${plan.rolledBack ? " (rolled back)" : ""}`);
                    if (opts.atomic) {
                        log.error("--atomic: rolling back every plugin installed in this run");
                        for (const done of applied.reverse()) {
                            try {
                                await rollbackEntry(done.journal);
                                done.journal.state = "done";
                                done.state = "failed";
                                done.error = "rolled back (--atomic and another plugin failed)";
                                done.rolledBack = true;
                            } catch (rollbackError) {
                                log.error(`${done.plugin.dir}: ROLLBACK FAILED (${rollbackError.message}). Previous version: ${done.journal.backup}`);
                            }
                        }
                        await saveJournal().catch(() => { });
                        for (const rest of staged) if (rest.state === "staged") {
                            rest.state = "skipped";
                            rest.error = "not installed (--atomic and another plugin failed)";
                        }
                        break;
                    }
                }
            }
            if (opts.atomic && applied.every(p => p.state === "updated")) {
                for (const p of applied) p.journal.state = "done";
                await saveJournal();
            }
        }

        // leave the journal if anything is unsettled, next run repairs it
        if (journal.entries.every(e => e.state === "done")) await rmForce(JOURNAL_FILE);
        await pruneOld(BACKUP_DIR, KEEP_BACKUP_RUNS);
        await pruneOld(LOG_DIR, KEEP_LOG_FILES);

        printSummary(plans, opts, upstream, runId);
        if (ctx.interrupted) return 130;
        return plans.some(p => p.state === "failed" || p.state === "skipped") ? 1 : 0;
    } catch (e) {
        if (e instanceof InterruptedError || ctx.interrupted) {
            log.warn("Interrupted. Live plugins are intact; any in-flight change is repaired automatically on the next run.");
            return 130;
        }
        log.error(e.message);
        if (e instanceof PermanentError || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed|gave up/.test(e.message)) {
            log.error("Could not reach GitHub or the upstream layout changed. No plugin was modified.");
        }
        return 2;
    } finally {
        if (locked) {
            await rmForce(STAGING_DIR).catch(() => { });
            await rmForce(LOCK_FILE).catch(() => { });
        }
        removeSignalHandlers();
    }
}

function isEntryScript() {
    try {
        return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
}

if (isEntryScript()) {
    main().then(code => {
        process.exitCode = code;
    });
}
