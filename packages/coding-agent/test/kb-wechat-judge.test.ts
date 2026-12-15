import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recordExperience } from "../src/extensions/assistant/experience.ts";
import { WechatArchiveIndex } from "../src/extensions/kb/wechat/archive-index.ts";
import {
	directedAtMe,
	isSchoolChat,
	judgeChildAliases,
	judgeSelfAliases,
	runWechatJudge,
	shouldJudge,
} from "../src/extensions/kb/wechat/judge.ts";
import { createMemoryService } from "../src/extensions/memory/service.ts";

function setup() {
	const agentDir = mkdtempSync(join(tmpdir(), "ton-judge-agent-"));
	mkdirSync(join(agentDir, "kb"), { recursive: true });
	const root = mkdtempSync(join(tmpdir(), "ton-judge-archive-"));
	const dm = join(root, "dm", "zhangsan.张三__wxid_abc", "text");
	mkdirSync(dm, { recursive: true });
	writeFileSync(
		join(dm, "2026-12-02.md"),
		["[09:00:00] 我: 早", "[09:05:00] 张三: 周五前把审计报告发我一下", "[09:06:00] 李四: 收到"].join("\n"),
		"utf8",
	);
	const index = new WechatArchiveIndex(root, join(agentDir, "kb", "wechat-index.sqlite"));
	index.sync();
	index.close();
	writeFileSync(
		join(agentDir, "kb", "judge.json"),
		JSON.stringify({ enabled: true, baseUrl: "http://mock", model: "m", limitPerRun: 10 }),
		"utf8",
	);
	return { agentDir, root };
}

const judgeFetch: typeof fetch = async (_url, init) => {
	const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ role: string; content: string }> };
	const payload = JSON.parse(body.messages?.[1]?.content ?? "[]") as Array<{ id: number }>;
	const results = payload.map((item) => ({
		id: item.id,
		needs_action: true,
		due: "2026-12-05",
		kind: "todo",
		title: "回复审计报告",
	}));
	return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(results) } }] }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
};

describe("wechat judge", () => {
	it("filters noise and self messages", () => {
		const base = { id: 1, day: "2026-12-02", session: "s", kind: "dm", peer: "p", ts: "2026-12-02T09:00:00Z" };
		expect(shouldJudge({ ...base, who: "我", text: "周五前发报告" }, 900)).toBe(false);
		expect(shouldJudge({ ...base, who: "self_test", text: "周五前发报告" }, 900, new Set(["self_test"]))).toBe(false);
		expect(shouldJudge({ ...base, who: "图片OCR", text: "发票金额 100 元" }, 900)).toBe(false);
		expect(shouldJudge({ ...base, who: "张三", text: "收到" }, 900)).toBe(false);
		expect(shouldJudge({ ...base, who: "张三", text: "周五前把审计报告发我一下" }, 900)).toBe(true);
	});

	it("writes a task for action items and advances the cursor", async () => {
		const { agentDir } = setup();
		const now = new Date("2026-12-05T00:00:00Z");
		const first = await runWechatJudge(agentDir, { fetchImpl: judgeFetch, now });
		expect(first.memories).toBe(1);
		const tasks = await createMemoryService(agentDir).listTasks({ status: "active" });
		expect(tasks).toHaveLength(1);
		expect(tasks[0]?.title).toBe("回复审计报告");
		expect(tasks[0]?.due).toBe("2026-12-05");
		const second = await runWechatJudge(agentDir, { fetchImpl: judgeFetch, now });
		expect(second.memories).toBe(0);
		expect(second.note).toContain("没有新消息");
	});

	it("does not judge the user's own account name", async () => {
		const { agentDir } = setup();
		writeFileSync(join(agentDir, "kb", "wechat.json"), JSON.stringify({ selfIds: ["张三"] }), "utf8");
		let calls = 0;
		const failFetch: typeof fetch = async () => {
			calls += 1;
			throw new Error("模型不应被调用");
		};
		const result = await runWechatJudge(agentDir, {
			fetchImpl: failFetch,
			now: new Date("2026-12-05T00:00:00Z"),
		});
		expect(calls).toBe(0);
		expect(result.memories).toBe(0);
	});

	it("does not judge or call the model for messages older than maxAgeDays", async () => {
		const { agentDir } = setup();
		writeFileSync(
			join(agentDir, "kb", "judge.json"),
			JSON.stringify({ enabled: true, baseUrl: "http://mock", model: "m", limitPerRun: 10, maxAgeDays: 1 }),
			"utf8",
		);
		let calls = 0;
		const failFetch: typeof fetch = async () => {
			calls += 1;
			throw new Error("模型不应被调用");
		};
		const result = await runWechatJudge(agentDir, {
			fetchImpl: failFetch,
			now: new Date("2026-12-10T00:00:00Z"),
		});
		expect(calls).toBe(0);
		expect(result.memories).toBe(0);
		expect(result.note).toContain("没有近 1 天");
		expect(await createMemoryService(agentDir).listTasks({ status: "active" })).toHaveLength(0);
	});

	it("passes the attribution rules, local context, and message kind to the model", async () => {
		const { agentDir } = setup();
		const contextPath = join(agentDir, "kb", "judge-context.md");
		writeFileSync(contextPath, "孩子=测试号；其他学号与孩子无关。", "utf8");
		writeFileSync(
			join(agentDir, "kb", "judge.json"),
			JSON.stringify({
				enabled: true,
				baseUrl: "http://mock",
				model: "m",
				limitPerRun: 10,
				contextFile: contextPath,
			}),
			"utf8",
		);
		let captured: { messages?: Array<{ role: string; content: string }> } | undefined;
		const captureFetch: typeof fetch = async (_url, init) => {
			captured = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ role: string; content: string }> };
			const payload = JSON.parse(captured.messages?.[1]?.content ?? "[]") as Array<{ id: number }>;
			const results = payload.map((item) => ({ id: item.id, needs_action: false }));
			return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(results) } }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		recordExperience(agentDir, { text: "群聊非 @我 不报", source: "manual" });
		await runWechatJudge(agentDir, { fetchImpl: captureFetch, now: new Date("2026-12-05T00:00:00Z") });
		expect(captured?.messages?.[0]?.content).toContain("孩子=测试号");
		expect(captured?.messages?.[0]?.content).toContain("别人的昵称");
		expect(captured?.messages?.[0]?.content).toContain("群聊非 @我 不报");
		const payload = JSON.parse(captured?.messages?.[1]?.content ?? "[]") as Array<{ kind?: string }>;
		expect(payload[0]?.kind).toBe("dm");
	});

	it("marks a group message that directly follows the user's own message", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "ton-judge-agent-"));
		mkdirSync(join(agentDir, "kb"), { recursive: true });
		const root = mkdtempSync(join(tmpdir(), "ton-judge-archive-"));
		const group = join(root, "group", "群_1@chatroom__1@chatroom", "text");
		mkdirSync(group, { recursive: true });
		writeFileSync(
			join(group, "2026-12-02.md"),
			[
				"[09:00:00] 我: 大家看下这个接口",
				"[09:01:00] 张三: 好的，我看一下这个问题",
				"[09:02:00] 李四: 收到，我稍后处理一下",
			].join("\n"),
			"utf8",
		);
		const index = new WechatArchiveIndex(root, join(agentDir, "kb", "wechat-index.sqlite"));
		index.sync();
		index.close();
		writeFileSync(
			join(agentDir, "kb", "judge.json"),
			JSON.stringify({ enabled: true, baseUrl: "http://mock", model: "m", limitPerRun: 10 }),
			"utf8",
		);
		let captured: { messages?: Array<{ role: string; content: string }> } | undefined;
		const captureFetch: typeof fetch = async (_url, init) => {
			captured = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ role: string; content: string }> };
			const payload = JSON.parse(captured.messages?.[1]?.content ?? "[]") as Array<{ id: number }>;
			const results = payload.map((item) => ({ id: item.id, needs_action: false }));
			return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(results) } }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		await runWechatJudge(agentDir, { fetchImpl: captureFetch, now: new Date("2026-12-05T00:00:00Z") });
		const payload = JSON.parse(captured?.messages?.[1]?.content ?? "[]") as Array<{
			from: string;
			after_me: boolean;
			before: Array<{ who: string; text: string }>;
		}>;
		const zhang = payload.find((item) => item.from === "张三");
		const li = payload.find((item) => item.from === "李四");
		expect(zhang?.after_me).toBe(true);
		expect(li?.after_me).toBe(false);
		expect(zhang?.before.some((entry) => entry.who === "我" && entry.text.includes("大家看下"))).toBe(true);
		expect(li?.before.some((entry) => entry.who === "张三")).toBe(true);
	});

	it("does nothing when disabled", async () => {
		const { agentDir } = setup();
		writeFileSync(join(agentDir, "kb", "judge.json"), JSON.stringify({ enabled: false }), "utf8");
		const result = await runWechatJudge(agentDir, { fetchImpl: judgeFetch });
		expect(result.note).toContain("未启用");
	});
});

describe("wechat judge attribution", () => {
	const base = {
		id: 1,
		day: "2026-12-14",
		session: "53555262639@chatroom",
		kind: "group",
		peer: "53555262639@chatroom",
		ts: "2026-12-14T02:35:53.000Z",
		who: "Lisir",
		text: "@lele 国元这个只能您处理吗，这两天来现场支持下",
	};
	const aliases = ["高亮", "Silen"];

	it("drops group messages aimed at someone else", () => {
		expect(directedAtMe(base, false, aliases)).toBe(false);
		expect(directedAtMe({ ...base, text: "第1、3 这两个吗？" }, false, aliases)).toBe(false);
	});

	it("keeps @me and messages right after me", () => {
		expect(directedAtMe({ ...base, text: "@高亮 帮忙看下" }, false, aliases)).toBe(true);
		expect(directedAtMe(base, true, aliases)).toBe(true);
	});

	it("does not confuse a longer nickname with my alias", () => {
		expect(directedAtMe({ ...base, text: "@高亮亮 帮忙看下" }, false, aliases)).toBe(false);
	});

	it("keeps private chats for the model", () => {
		expect(directedAtMe({ ...base, kind: "dm", session: "zhangsan", text: "帮我处理下" }, false, [])).toBe(true);
	});

	it("collects aliases from context and self ids", () => {
		const parsed = judgeSelfAliases(
			"- 用户本人：高亮 / Silen；家长群和学校群里可能被称为「高尚爸爸」。",
			new Map([["wxid_me", "高亮"]]),
			["wxid_me"],
		);
		expect(parsed).toEqual(expect.arrayContaining(["高亮", "Silen", "wxid_me", "高尚爸爸"]));
	});

	it("counts @child in class/parent groups as addressing the parent", () => {
		const context = "- 用户本人：高亮 / Silen；家长群可能被称为「高尚爸爸」。\n- 高尚：上外松外八年级3班，学号 28。";
		const children = judgeChildAliases(context);
		expect(children).toEqual(["高尚"]);
		expect(isSchoolChat("八年级3班·班级群")).toBe(true);
		expect(isSchoolChat("（内部）国元二期")).toBe(false);
		expect(directedAtMe({ ...base, text: "@高尚 课前测错1题" }, false, [...aliases, ...children])).toBe(true);
		expect(directedAtMe({ ...base, text: "@高尚 课前测错1题" }, false, aliases)).toBe(false);
	});
});
