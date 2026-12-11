/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const PLUGIN_NAME = "BetterNsfwBypass";
export const YOUTUBE_EMBED_URL = "https://www.youtube.com/embed/";

// Deliberately ancient build that predates the server-side NSFW gate.
export const SPOOF_BUILD = 6000;

// Current content-scan version ceiling — pins media as "already scanned".
export const MAX_SCAN = 999;

export const ADULT = 3;
export const PREDICTED_ADULT = 30;

export const GATED_RE =
    /\/(?:channels|guilds)\/\d+|users\/@me\/settings|invites\/|voice-states|messages\/search|activities|applications\/\d+\/activity/;

export const SUPER_PROPERTIES_OVERRIDE = { client_build_number: SPOOF_BUILD };

export function buildSuperProperties(base: Record<string, unknown>, build: number = SPOOF_BUILD): Record<string, unknown> {
    return { ...base, client_build_number: build };
}

/** rewrite cdn.discordapp.com media to the .net proxy (no referer/expiry quirks) */
export function toProxy(url: string | undefined): string | undefined {
    if (!url) return url;
    return url.replace("cdn.discordapp.com", "media.discordapp.net");
}