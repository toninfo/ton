import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveWechatSessionDir } from "../src/extensions/kb/archive/wechat-sync.ts";

function tempArchive(): string {
	return mkdtempSync(join(tmpdir(), "ton-wechat-writer-"));
}

describe("wechat writer session layout", () => {
	it("reuses an existing spc-style session dir by .peer_id", () => {
		const root = tempArchive();
		const existing = join(root, "dm", "zhangsan.张三__wxid_abc");
		mkdirSync(existing, { recursive: true });
		writeFileSync(join(existing, ".peer_id"), "wxid_abc", "utf8");
		const dir = resolveWechatSessionDir(root, "wxid_abc");
		expect(dir).toBe(existing);
	});

	it("reuses a legacy ton dir named after the talker", () => {
		const root = tempArchive();
		const legacy = join(root, "dm", "wxid_abc");
		mkdirSync(legacy, { recursive: true });
		expect(resolveWechatSessionDir(root, "wxid_abc")).toBe(legacy);
	});

	it("creates a new session dir with .peer_id for unknown talkers", () => {
		const root = tempArchive();
		const dir = resolveWechatSessionDir(root, "wxid_new");
		expect(dir).toContain("__wxid_new");
		expect(existsSync(join(dir, ".peer_id"))).toBe(true);
		expect(readFileSync(join(dir, ".peer_id"), "utf8")).toBe("wxid_new");
		expect(resolveWechatSessionDir(root, "wxid_new")).toBe(dir);
	});

	it("puts rooms under group", () => {
		const root = tempArchive();
		const dir = resolveWechatSessionDir(root, "123@chatroom");
		expect(dir).toContain(join("group", ""));
		expect(existsSync(join(dir, ".peer_id"))).toBe(true);
	});
});
