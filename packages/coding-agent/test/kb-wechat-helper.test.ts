import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syncWechatArchive } from "../src/extensions/kb/archive/wechat-sync.ts";

const KEY = "a".repeat(64);
const SALT = "000102030405060708090a0b0c0d0e0f";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-wechat-helper-"));
}

/** Fake Windows helper: keyscan/names/dump driven only by argv, no DB access. */
function writeFakeHelper(dir: string): string {
	const path = join(dir, "helper.sh");
	const dumpPath = join(dir, "dump.jsonl");
	const dump = [
		JSON.stringify({
			table: "Msg_deadbeef",
			local_id: 1,
			local_type: 1,
			create_time: 1_700_000_000,
			real_sender_id: 1,
			content_hex: Buffer.from("hello from helper").toString("hex"),
			content_type: 0,
			source_hex: "",
			source_type: 0,
			packed_hex: "",
		}),
		JSON.stringify({
			table: "Msg_deadbeef",
			local_id: 2,
			local_type: 3,
			create_time: 1_700_000_001,
			real_sender_id: 1,
			content_hex: Buffer.from("img").toString("hex"),
			content_type: 0,
			source_hex: Buffer.from('<img md5="0123456789abcdef0123456789abcdef"/>').toString("hex"),
			source_type: 0,
			packed_hex: "",
		}),
	].join("\n");
	writeFileSync(dumpPath, `${dump}\n`, "utf8");
	writeFileSync(
		path,
		[
			"#!/bin/sh",
			'case "$1" in',
			`  keyscan) printf '%s\\n' '${JSON.stringify({ schema: 1, keys: [{ encKey: KEY, salt: SALT }] })}' ;;`,
			`  names) printf '%s\\n' '${JSON.stringify({ schema: 1, names: [[1, "wxid_me"]] })}' ;;`,
			`  dump) cat '${dumpPath}' ;;`,
			"  *) echo unknown 1>&2; exit 2 ;;",
			"esac",
		].join("\n"),
		"utf8",
	);
	chmodSync(path, 0o755);
	return path;
}

describe("wechat helper integration", () => {
	const originalHome = process.env.HOME;
	afterEach(() => {
		process.env.HOME = originalHome;
	});

	it("uses helper keyscan/names/dump instead of sqlcipher", async () => {
		const home = tempDir();
		const agentDir = tempDir();
		process.env.HOME = home;
		const live = join(home, "Documents", "xwechat_files", "wxid_acc", "db_storage", "message");
		mkdirSync(live, { recursive: true });
		// keyForDb only reads the first 16 bytes as the salt
		writeFileSync(join(live, "message_0.db"), Buffer.from(SALT, "hex"));

		const helper = writeFakeHelper(agentDir);
		mkdirSync(join(agentDir, "kb"), { recursive: true });
		writeFileSync(join(agentDir, "kb", "wechat.json"), JSON.stringify({ selfIds: ["wxid_me"], helper }), "utf8");

		const result = await syncWechatArchive(agentDir);
		expect(result.keys).toBeGreaterThan(0);
		expect(result.written).toBe(2);
		expect(result.newestWrittenAt).toBe(new Date(1_700_000_001 * 1000).toISOString());

		const dmBase = join(home, "Documents", "ton-archive", "wechat", "dm");
		expect(existsSync(dmBase)).toBe(true);
		const sessions = readdirSync(dmBase);
		expect(sessions.length).toBe(1);
		const textDir = join(dmBase, sessions[0]!, "text");
		const days = readdirSync(textDir).filter((name) => name.endsWith(".md"));
		expect(days.length).toBe(1);
		const text = readFileSync(join(textDir, days[0]!), "utf8");
		expect(text).toContain("wxid_me: hello from helper");
		expect(text).toContain("[图片]（本地缓存未就绪）");
	});
});
