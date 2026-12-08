/**
 * Search the local WeChat contact database for the blacklist picker.
 *
 * We never ask the user to type a wxid/roomid: the UI searches display names and adds the exact
 * peer id returned here. Only the snapshot is read, never the live database.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getKbDir } from "../paths.ts";

export interface WechatContactHit {
	id: string;
	name: string;
	kind: "group" | "dm";
}

function unquote(value: string | undefined): string {
	return (value ?? "").trim().replace(/^'|'$/g, "").replace(/''/g, "'").trim();
}

function sqlLiteral(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

/** `contact.db` snapshot path, matching the collector's snapshot layout. */
function contactSnapshot(agentDir: string): string | undefined {
	const path = join(getKbDir(agentDir), "wechat-snapshots", "contact", "current", "contact.db");
	return existsSync(path) ? path : undefined;
}

function contactKey(agentDir: string, db: string): string | undefined {
	try {
		const keys = JSON.parse(readFileSync(join(getKbDir(agentDir), "wechat-keys.json"), "utf8")) as {
			keys?: Array<{ encKey?: unknown; salt?: unknown }>;
		};
		const salt = readFileSync(db).subarray(0, 16).toString("hex");
		const hit = (keys.keys ?? []).find((entry) => entry.salt === salt);
		return typeof hit?.encKey === "string" && /^[0-9a-f]{64}$/.test(hit.encKey) ? hit.encKey : undefined;
	} catch {
		return undefined;
	}
}

/** Search by name/remark/alias/username. Empty query returns no rows. */
export function searchWechatContacts(agentDir: string, query: string, limit = 40): WechatContactHit[] {
	const q = query.trim();
	if (!q) return [];
	const db = contactSnapshot(agentDir);
	if (!db) return [];
	const key = contactKey(agentDir, db);
	if (!key) return [];
	const like = sqlLiteral(`%${q}%`);
	const sql = `SELECT username, quote(remark), quote(nick_name), quote(alias) FROM contact
		WHERE username LIKE ${like} OR remark LIKE ${like} OR nick_name LIKE ${like} OR alias LIKE ${like}
		LIMIT 500;`;
	const script = [
		`PRAGMA key = "x'${key}'";`,
		"PRAGMA cipher_page_size = 4096;",
		"PRAGMA kdf_iter = 256000;",
		"PRAGMA cipher_hmac_algorithm = HMAC_SHA512;",
		"PRAGMA cipher_kdf_algorithm = PBKDF2_HMAC_SHA512;",
		"PRAGMA query_only = ON;",
		".headers off",
		".mode list",
		".separator |",
		sql,
	].join("\n");
	const run = spawnSync("sqlcipher", [db], {
		input: script,
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		timeout: 15000,
	});
	if (run.status !== 0 || !run.stdout) return [];
	const seen = new Set<string>();
	const hits: Array<WechatContactHit & { score: number }> = [];
	const needle = q.toLowerCase();
	for (const line of run.stdout.split("\n")) {
		const [usernameRaw, remark, nick, alias] = line.split("|");
		const id = unquote(usernameRaw);
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const name = [unquote(remark), unquote(nick), unquote(alias)].find(Boolean) || id;
		const lower = name.toLowerCase();
		const score = lower === needle ? 0 : lower.startsWith(needle) ? 1 : lower.includes(needle) ? 2 : 3;
		hits.push({ id, name, kind: id.endsWith("@chatroom") ? "group" : "dm", score });
	}
	hits.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name, "zh-CN"));
	return hits.slice(0, limit).map(({ score: _score, ...hit }) => hit);
}
