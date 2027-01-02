import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MEMORY_SERVER, probeMemory, resolveMemoryWriter } from "../src/extensions/assistant/sources/memory.ts";
import { WechatArchiveIndex } from "../src/extensions/kb/wechat/archive-index.ts";
import { createMemoryService, MemoryService } from "../src/extensions/memory/service.ts";

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-mem-source-"));
}

describe("assistant memory source", () => {
	it("reports active tasks as candidates", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		const { item } = await service.addTask({ title: "交报告", due: "2026-12-05", priority: "P1" });
		const snapshot = await probeMemory(agentDir, new Date("2026-12-02T10:00:00"));
		expect(snapshot.ok).toBe(true);
		expect(snapshot.server).toBe(MEMORY_SERVER);
		expect(snapshot.scope).toEqual([{ stream: "tasks", complete: true, fresh: true }]);
		expect(snapshot.candidates).toHaveLength(1);
		const candidate = snapshot.candidates[0];
		expect(candidate?.itemKey).toBe(`task:${item.id}`);
		expect(candidate?.urgencyHint).toBe("P1");
		expect(candidate?.payload.due_at).toBe("2026-12-05");
		expect(candidate?.direct).toBe(true);
		expect(snapshot.resolve).toBeDefined();
	});

	it("surfaces owes_me tasks only after the chase wait window and skips passive tasks", async () => {
		const agentDir = tempAgentDir();
		const created = new Date("2026-12-01T10:00:00");
		const service = new MemoryService({ agentDir, now: () => Math.floor(created.getTime() / 1000) });
		await service.prepare();
		await service.addTask({ title: "别人欠我", direction: "owes_me", peer: "张三" });
		const passive = await service.addTask({ title: "知会即可" });
		await service.updateTask(passive.item.id, { needsAction: false });
		const early = await probeMemory(agentDir, new Date("2026-12-02T09:00:00"));
		expect(early.candidates).toHaveLength(0);
		const later = await probeMemory(agentDir, new Date("2026-12-02T10:00:00"));
		expect(later.candidates).toHaveLength(1);
		expect(later.candidates[0]?.title).toBe("别人欠我");
		expect(later.candidates[0]?.direct).toBe(true);
		expect(String(later.candidates[0]?.payload.why)).toContain("等 张三 的回复/交付：已等 24 小时");
		expect(later.candidates[0]?.payload.direction).toBe("owes_me");
	});

	it("hides judge tasks whose message is older than 30 days", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		await service.write({
			title: "2018 年的旧消息",
			kind: "todo",
			needsAction: true,
			meta: { wechat_day: "2018-07-11" },
		});
		await service.write({
			title: "最近的待办",
			kind: "todo",
			needsAction: true,
			meta: { wechat_day: "2026-12-01" },
		});
		const snapshot = await probeMemory(agentDir, new Date("2026-12-02T10:00:00"));
		expect(snapshot.candidates).toHaveLength(1);
		expect(snapshot.candidates[0]?.title).toBe("最近的待办");
	});

	it("observes the message time when the judge recorded one", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		await service.write({
			title: "带时间",
			kind: "todo",
			needsAction: true,
			meta: { wechat_day: "2026-12-09", wechat_ts: "2026-12-09T02:00:21.000Z" },
		});
		await service.write({
			title: "只有日期",
			kind: "todo",
			needsAction: true,
			meta: { wechat_day: "2026-12-09" },
		});
		const snapshot = await probeMemory(agentDir, new Date("2026-12-09T03:00:00Z"));
		expect(snapshot.candidates.find((candidate) => candidate.title === "带时间")?.observedAt).toBe(
			"2026-12-09T02:00:21.000Z",
		);
		expect(snapshot.candidates.find((candidate) => candidate.title === "只有日期")?.observedAt).toBe(
			new Date("2026-12-09T00:00:00").toISOString(),
		);
	});

	it("shows the cached group and sender names for judge tasks", async () => {
		const agentDir = tempAgentDir();
		mkdirSync(join(agentDir, "kb"), { recursive: true });
		writeFileSync(
			join(agentDir, "kb", "wechat-names.json"),
			JSON.stringify({
				names: { "17200631199@chatroom": "新征程", jyanrong: "J.Y.R" },
			}),
		);
		const service = createMemoryService(agentDir);
		await service.prepare();
		const session = "群_17200631199@chatroom__17200631199@chatroom";
		await service.write({
			title: "开会",
			body: `${session} jyanrong: 开会咯`,
			session,
			peer: session,
			kind: "todo",
			needsAction: true,
			writer: "judge",
			meta: { wechat_day: "2026-12-09", wechat_peer: "17200631199@chatroom" },
		});
		const snapshot = await probeMemory(agentDir, new Date("2026-12-09T03:00:00Z"));
		const candidate = snapshot.candidates.find((entry) => entry.title === "开会");
		expect(candidate?.direct).toBe(false);
		expect(candidate?.context).toContain("新征程");
		expect(candidate?.context).toContain("J.Y.R");
		expect(candidate?.context).not.toContain("群_17200631199");
	});

	it("uses names stored on the item for new judge tasks", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		await service.write({
			title: "注册飞书",
			body: "新征程 J.Y.R: 请李老师注册飞书",
			kind: "todo",
			needsAction: true,
			writer: "judge",
			meta: {
				wechat_day: "2026-12-09",
				wechat_text: "请李老师注册飞书",
				wechat_session_name: "新征程",
				wechat_who_name: "J.Y.R",
			},
		});
		const snapshot = await probeMemory(agentDir, new Date("2026-12-09T03:00:00Z"));
		expect(snapshot.candidates[0]?.context).toBe("[消息 2026-12-09] 新征程 J.Y.R: 请李老师注册飞书");
	});

	it("passes WeChat group attribution through to triage", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		await service.write({
			title: "群聊消息",
			kind: "todo",
			needsAction: true,
			writer: "judge",
			meta: {
				wechat_day: "2026-12-09",
				wechat_kind: "group",
				wechat_after_me: false,
				wechat_context: [
					{ who: "我", text: "大家看下这个接口", ts: "2026-12-09T01:00:00.000Z" },
					{ who: "张三", text: "你改的哪里？", ts: "2026-12-09T01:01:00.000Z" },
				],
			},
		});
		const snapshot = await probeMemory(agentDir, new Date("2026-12-09T03:00:00Z"));
		expect(snapshot.candidates[0]?.payload.writer).toBe("judge");
		expect(snapshot.candidates[0]?.payload.kind).toBe("group");
		expect(snapshot.candidates[0]?.payload.after_me).toBe(false);
		expect(snapshot.candidates[0]?.payload.thread).toHaveLength(2);
	});

	it("loads the raw thread from the WeChat archive for a judge task", async () => {
		const agentDir = tempAgentDir();
		mkdirSync(join(agentDir, "kb"), { recursive: true });
		const root = mkdtempSync(join(tmpdir(), "ton-mem-wechat-"));
		const group = join(root, "group", "群_1@chatroom__1@chatroom", "text");
		mkdirSync(group, { recursive: true });
		writeFileSync(
			join(group, "2026-12-09.md"),
			["[09:00:00] 我: 大家看下这个接口", "[09:01:00] 张三: 你改的哪里？", "[09:02:00] 李四: 我也看看"].join("\n"),
			"utf8",
		);
		const index = new WechatArchiveIndex(root, join(agentDir, "kb", "wechat-index.sqlite"));
		index.sync();
		index.close();
		// 判官的 wechat_ts 来自索引的 toIso：墙钟时间按进程本地时区解析。这里走同一条路径，
		// 免得测试只在 Asia/Shanghai 通过、到 CI 的 UTC 就找不到锚点。
		const messageTs = new Date("2026-12-09T09:01:00").toISOString();
		const service = createMemoryService(agentDir);
		await service.prepare();
		await service.write({
			title: "群聊消息",
			kind: "todo",
			needsAction: true,
			writer: "judge",
			session: "群_1@chatroom__1@chatroom",
			meta: {
				wechat_day: "2026-12-09",
				wechat_ts: messageTs,
				wechat_text: "你改的哪里？",
				wechat_who_name: "张三",
				wechat_kind: "group",
			},
		});
		const snapshot = await probeMemory(agentDir, new Date("2026-12-09T03:00:00Z"));
		const thread = snapshot.candidates[0]?.payload.thread as Array<{ who: string; text: string }>;
		expect(thread).toHaveLength(3);
		expect(thread.some((line) => line.who === "我" && line.text.includes("大家看下"))).toBe(true);
		expect(thread.some((line) => line.who === "李四")).toBe(true);
	});

	it("writes back done/cancel through the resolve writer", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		const { item } = await service.addTask({ title: "回写测试" });
		const writer = resolveMemoryWriter(agentDir);
		const done = await writer.write("tasks", `task:${item.id}`, "done");
		expect(done.ok).toBe(true);
		expect((await service.get(item.id))?.status).toBe("done");

		const second = await service.addTask({ title: "取消测试" });
		const cancelled = await writer.write("tasks", `task:${second.item.id}`, "cancel");
		expect(cancelled.ok).toBe(true);
		expect((await service.get(second.item.id))?.status).toBe("cancelled");
	});
});
