/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RendererSettings } from "@main/settings";
import { app, session } from "electron";

import { buildSuperProperties, GATED_RE, PLUGIN_NAME, YOUTUBE_EMBED_URL } from "./shared";

type Headers = Record<string, string>;

const store = () => RendererSettings.store.plugins?.[PLUGIN_NAME] as
    | { enabled?: boolean; debug?: boolean }
    | undefined;
const enabled = () => store()?.enabled === true;
const debug = () => store()?.debug === true;
const pluginOn = (n: string) => RendererSettings.store.plugins?.[n]?.enabled === true;

function spoof(headers: Headers): void {
    const key = Object.keys(headers).find(k => k.toLowerCase() === "x-super-properties") ?? "X-Super-Properties";
    let original: Record<string, unknown> = {};
    try {
        if (headers[key]) original = JSON.parse(Buffer.from(headers[key], "base64").toString("utf8"));
    } catch { }
    headers[key] = Buffer.from(JSON.stringify(buildSuperProperties(original)), "utf8").toString("base64");
}

app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeSendHeaders(
        {
            urls: [
                "https://*.discord.com/api/*",
                "https://discord.com/api/*",
                "https://*.discordapp.com/api/*",
                `${YOUTUBE_EMBED_URL}*`,
            ],
        },
        ({ url, method, resourceType, requestHeaders }, callback) => {
            const isYt = resourceType === "subFrame" && url.startsWith(YOUTUBE_EMBED_URL);
            if (isYt && pluginOn("FixYoutubeEmbeds")) {
                requestHeaders.Referer = "https://media.discordapp.net/";
            } else if (GATED_RE.test(url) && enabled()) {
                if (debug()) console.log("[BetterNsfwBypass] spoof", method, url);
                spoof(requestHeaders);
            }
            callback({ requestHeaders });
        }
    );
});
