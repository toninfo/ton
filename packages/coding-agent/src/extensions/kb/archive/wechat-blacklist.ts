/**
 * WeChat archive blacklist: skip a conversation entirely before messages or media are written.
 *
 * IDs are exact peer ids (wxid / *@chatroom / *@openim), so a rename cannot defeat them. Names
 * match the contact display name (remark > nickname > alias > username) using the same
 * whitespace/zero-width-insensitive comparison as the old spc archive.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getKbDir } from "../paths.ts";
import { loadCollectorsConfig } from "./collectors-config.ts";

export interface WechatBlacklist {
	names: string[];
	ids: Set<string>;
	mode: "contains" | "exact";
	match(labels: readonly string[], peerId: string): string | undefined;
}

function normalize(value: string): string {
	return value.replace(/\s|\u200b|\u200c|\u200d|\ufeff/g, "").toLowerCase();
}

function strings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string" && !!entry.trim())
		: [];
}

/** Collectors config plus the legacy `kb/wechat.json` fields, when present. */
export function loadWechatBlacklist(agentDir: string): WechatBlacklist {
	const config = loadCollectorsConfig(agentDir).wechat ?? {};
	let names = strings(config.blacklist);
	let ids = strings(config.blacklistIds);
	let mode: "contains" | "exact" = config.blacklistNameMode === "exact" ? "exact" : "contains";
	// Older configs kept these keys in kb/wechat.json; merge them so a migration does not
	// silently drop a blacklist that was already working.
	const legacyPath = join(getKbDir(agentDir), "wechat.json");
	if (existsSync(legacyPath)) {
		try {
			const raw = JSON.parse(readFileSync(legacyPath, "utf8")) as Record<string, unknown>;
			names = [...names, ...strings(raw.blacklist)];
			ids = [...ids, ...strings(raw.blacklistIds)];
			if (raw.blacklistNameMode === "exact") mode = "exact";
		} catch {
			// Broken legacy file: keep the collectors.json settings.
		}
	}
	const normalizedNames = names.map(normalize).filter(Boolean);
	const idSet = new Set(ids.map((id) => id.trim()).filter(Boolean));
	return {
		names,
		ids: idSet,
		mode,
		match(labels, peerId) {
			const peer = (peerId ?? "").trim();
			if (peer && idSet.has(peer)) return `id:${peer}`;
			const normalized = labels.map(normalize).filter(Boolean);
			for (let index = 0; index < normalizedNames.length; index += 1) {
				const rule = normalizedNames[index]!;
				for (const label of normalized) {
					if (mode === "exact" ? label === rule : label.includes(rule) || rule.includes(label)) {
						return `name:${names[index]}`;
					}
				}
			}
			return undefined;
		},
	};
}
