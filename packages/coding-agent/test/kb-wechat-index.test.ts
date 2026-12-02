import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WechatArchiveIndex } from "../src/extensions/kb/wechat/archive-index.ts";

function setup() {
	const root = mkdtempSync(join(tmpdir(), "ton-wechat-archive-"));
	const dmDir = join(root, "dm", "zhangsan.张三__wxid_abc", "text");
	const groupDir = join(root, "group", "xiaoshou.销售群__room_xyz", "text");
	mkdirSync(dmDir, { recursive: true });
	mkdirSync(groupDir, { recursive: true });
	writeFileSync(
		join(dmDir, "2026-12-01.md"),
		[
			"[09:00:00] 我: 早",
			"[09:05:00] 张三: 上海银行流水发你了",
			"[09:10:00] 我: 收到",
			"[09:15:00] 张三: 还有建行的",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		join(groupDir, "2026-12-02.md"),
		["[10:00:00] 李四: 下午开会", "[10:05:00] 我: 好的"].join("\n"),
		"utf8",
	);
	const dbPath = join(root, "index.sqlite");
	return { root, dmDir, groupDir, dbPath };
}

describe("wechat archive index", () => {
	it("indexes, searches with CJK substrings and reads context", () => {
		const { root, dbPath } = setup();
		const index = new WechatArchiveIndex(root, dbPath);
		expect(index.sync().files).toBe(2);
		const hits = index.search("上海银行");
		expect(hits).toHaveLength(1);
		expect(hits[0]?.session).toContain("张三");
		expect(hits[0]?.kind).toBe("dm");
		expect(index.search("建行")).toHaveLength(1);
		expect(index.search("不存在")).toHaveLength(0);
		const read = index.read(hits[0]!.path, hits[0]!.line_no, 1);
		expect(read.content).toContain("上海银行流水");
		expect(index.stats().lines).toBe(6);
		index.close();
	});

	it("tracks sessions and waiting-for-reply state", () => {
		const { root, dbPath } = setup();
		const index = new WechatArchiveIndex(root, dbPath);
		index.sync();
		const sessions = index.sessions("张");
		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.kind).toBe("dm");
		const recent = index.recent("2026-12-01T00:00:00Z");
		expect(recent).toHaveLength(1);
		expect(recent[0]?.session).toContain("张三");
		expect(recent[0]?.incomingSinceMe).toBe(1);
		expect(recent[0]?.lastIncoming).toContain("建行");
		index.close();
	});

	it("updates incrementally and removes deleted files", () => {
		const { root, dmDir, dbPath } = setup();
		const index = new WechatArchiveIndex(root, dbPath);
		index.sync();
		appendFileSync(join(dmDir, "2026-12-01.md"), "\n[09:20:00] 张三: 审计报告也发你了\n", "utf8");
		index.sync();
		expect(index.search("审计报告")).toHaveLength(1);
		rmSync(join(dmDir, "2026-12-01.md"));
		index.sync();
		expect(index.search("上海银行")).toHaveLength(0);
		index.close();
	});
});
