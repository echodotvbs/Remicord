import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { insertTextIntoChatInputBox } from "@utils/discord";
import definePlugin, { OptionType } from "@utils/types";
import { Menu, RestAPI } from "@webpack/common";

const settings = definePluginSettings({
    forceMediaLinks: {
        type: OptionType.BOOLEAN,
        description: "Use regex to force media.discordapp.net links",
        default: true
    }
});

const CDN_RE = /\bhttps?:\/\/cdn\.discordapp\.(?:com|net)(?=(?::\d+)?(?:[/?#\s>)\]]|$))/gi;
const ATTACHMENT_ID_RE = /\/attachments\/\d+\/(\d+)\//;
const EMBED_MEDIA_KEYS = ["image", "thumbnail", "video"];
const SIGN_KEYS = ["ex", "is", "hm"];

interface MediaEntry {
    id?: string;
    url?: string;
    proxy?: string;
}

const parse = (url?: string) => {
    try {
        return url ? new URL(url) : undefined;
    } catch {
        return undefined;
    }
};

const signatureOf = (url?: string) => {
    const params = parse(url)?.searchParams;
    if (!params) return;
    const values = SIGN_KEYS.map(k => params.get(k));
    return values.every(Boolean) ? values as string[] : undefined;
};

function collectMedia(message: any): MediaEntry[] {
    const sources = [message, ...(message.messageSnapshots ?? []).map((s: any) => s?.message)];
    const entries: MediaEntry[] = [];

    for (const msg of sources) {
        if (!msg) continue;

        for (const a of msg.attachments ?? []) {
            entries.push({ id: a.id, url: a.url, proxy: a.proxy_url ?? a.proxyURL });
        }

        for (const embed of msg.embeds ?? []) {
            for (const key of EMBED_MEDIA_KEYS) {
                const media = embed[key];
                if (media) entries.push({ url: media.url, proxy: media.proxyURL ?? media.proxy_url });
            }
        }
    }

    return entries;
}

function findEntry(entries: MediaEntry[], src: string) {
    const id = ATTACHMENT_ID_RE.exec(src)?.[1];
    if (id) {
        const byId = entries.find(e => e.id === id || ATTACHMENT_ID_RE.exec(e.url ?? "")?.[1] === id);
        if (byId) return byId;
    }

    const path = parse(src)?.pathname;
    if (!path) return;
    return entries.find(e => parse(e.proxy)?.pathname === path || parse(e.url)?.pathname === path);
}

async function refreshUrl(url: string) {
    try {
        const res = await RestAPI.post({
            url: "/attachments/refresh-urls",
            body: { attachment_urls: [url] }
        });
        return res.body?.refreshed_urls?.[0]?.refreshed as string | undefined;
    } catch {
        return undefined;
    }
}

async function resolveUrl(entry: MediaEntry, clicked: string[]) {
    const base = parse(entry.proxy ?? entry.url);
    if (!base) return;

    const samePath = (url?: string) => parse(url)?.pathname === base.pathname;

    let sig = [entry.proxy, entry.url, ...clicked]
        .filter(samePath)
        .map(signatureOf)
        .find(Boolean);

    if (!sig) {
        const refreshed = await refreshUrl(entry.url ?? entry.proxy!);
        if (samePath(refreshed)) sig = signatureOf(refreshed);
    }

    const origin = settings.store.forceMediaLinks
        ? base.origin.replace(CDN_RE, "https://media.discordapp.net")
        : base.origin;
    const query = sig ? `?${SIGN_KEYS.map((k, i) => `${k}=${sig![i]}`).join("&")}&` : "";

    return origin + base.pathname + query;
}

const patch: NavContextMenuPatchCallback = (children, props) => {
    if (!props?.message) return;

    const clicked = [props.itemSrc, props.itemHref, props.itemSafeSrc].filter(s => typeof s === "string") as string[];
    const entries = collectMedia(props.message);
    const entry = clicked.map(src => findEntry(entries, src)).find(Boolean);
    if (!entry) return;

    const item = (
        <Menu.MenuItem
            id="proxy-url-insert"
            label="Insert Proxy URL"
            action={async () => {
                const url = await resolveUrl(entry, clicked);
                if (url) insertTextIntoChatInputBox(`\n${url}`);
            }}
        />
    );

    const group = findGroupChildrenByChildId("copy-link", children);
    if (group) group.push(item);
    else children.push(<Menu.MenuGroup>{item}</Menu.MenuGroup>);
};

export default definePlugin({
    name: "ProxyUrlInsert",
    description: "Adds a context menu option on attachments that inserts their signed media.discordapp.net URL into the chatbox",
    authors: [{ name: "echodotvbs", id: 1465212998065852447n }],
    settings,
    contextMenus: {
        "message": patch
    }
});
