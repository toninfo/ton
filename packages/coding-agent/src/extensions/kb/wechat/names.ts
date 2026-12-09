/**
 * WeChat display names, cached by the archive sync.
 *
 * contact.db is SQLCipher-encrypted, so the sync writes a small username → display map next to the
 * archive; the judge and the assistant read it without touching the database or its key.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getKbDir } from "../paths.ts";

const CACHE_TTL_MS = 10 * 60_000;

interface NamesCache {
	path: string;
	at: number;
	mtimeMs: number;
	size: number;
	names: Map<string, string>;
}

let cache: NamesCache | undefined;

export function wechatNamesPath(agentDir: string): string {
	return join(getKbDir(agentDir), "wechat-names.json");
}

/** **Do not log this file**: it contains contact names. */
export function loadWechatNames(agentDir: string): Map<string, string> {
	const path = wechatNamesPath(agentDir);
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(path);
	} catch {
		return new Map();
	}
	const now = Date.now();
	if (
		cache &&
		cache.path === path &&
		cache.mtimeMs === stats.mtimeMs &&
		cache.size === stats.size &&
		now - cache.at < CACHE_TTL_MS
	) {
		return cache.names;
	}
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { names?: unknown };
		const names = new Map<string, string>();
		if (raw.names && typeof raw.names === "object" && !Array.isArray(raw.names)) {
			for (const [key, value] of Object.entries(raw.names)) {
				if (typeof value === "string" && value.trim()) names.set(key, value.trim());
			}
		}
		cache = { path, at: now, mtimeMs: stats.mtimeMs, size: stats.size, names };
		return names;
	} catch {
		return new Map();
	}
}

/** `群_<peer>__<peer>` or `<a>__<b>` → the raw peer id used as the contact key. */
export function sessionPeer(session: string): string {
	const trimmed = session.trim();
	const body = trimmed.startsWith("群_") ? trimmed.slice(2) : trimmed;
	const [first] = body.split("__");
	return first?.trim() ?? "";
}

/** Best display name for a raw username; falls back to the raw value. */
export function displayName(names: Map<string, string>, raw: string): string {
	const key = raw.trim();
	if (!key) return raw;
	return names.get(key) ?? raw;
}
