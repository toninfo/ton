import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	consumeChatCancel,
	createChatProgressReporter,
	readChatProgress,
	registerChatAbort,
	requestChatCancel,
} from "../src/extensions/assistant/chat-progress.ts";
import { runSelfCommand } from "../src/extensions/assistant/cli/self.ts";
import { rotateFileIfLarge } from "../src/extensions/assistant/fs-atomic.ts";
import { createMomentScheduleTool, loadMomentWish } from "../src/extensions/assistant/moment.ts";
import { createMoodUpdateTool } from "../src/extensions/assistant/mood.ts";
import { emptyProfile, saveProfile } from "../src/extensions/assistant/profile/store.ts";
import { loadSelf, saveSelf } from "../src/extensions/assistant/self.ts";
import { updateSelf } from "../src/extensions/assistant/self-store.ts";
import type { AssistantService } from "../src/extensions/assistant/service.ts";
import { createShuiKnowledgeTools } from "../src/extensions/assistant/shui-knowledge.ts";
import { shuiMaintenanceSessionPath } from "../src/extensions/assistant/shui-maintenance.ts";
import {
	appendShuiMemory,
	loadShuiMemory,
	removeShuiMemory,
	renderShuiMemory,
	shuiRememberTool,
} from "../src/extensions/assistant/shui-memory.ts";
import {
	buildShuiAgentStableSystemPrompt,
	buildShuiAgentSystemPrompt,
	buildShuiMaintenanceSystemPrompt,
} from "../src/extensions/assistant/shui-prompt.ts";
import { shuiReadStateTool } from "../src/extensions/assistant/shui-state.ts";
import { createShuiTaskTools } from "../src/extensions/assistant/shui-task-tools.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { searchSupportDocs, supportPublicDocsTool } from "../src/extensions/assistant/support-docs.ts";
import { createMemoryService } from "../src/extensions/memory/service.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-shui-tools-"));
	dirs.push(dir);
	return dir;
}

function seedSelf(agentDir: string): void {
	saveSelf(agentDir, {
		schema: 1,
		revision: 2,
		updated_at: "2026-12-01T00:00:00.000Z",
		narrative: "我是 Shui。",
		intro: "",
		mood: "平静",
		embodiment: "",
		hobbies: [],
		traits: [],
		values: [],
		boundaries: [],
		voice: [],
		limits: [],
		reflections: [],
	});
}

describe("Shui long-term memory", () => {
	it("appends, dedupes and renders newest entries", async () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		const first = appendShuiMemory(dir, { text: "用户喜欢简洁回复", kind: "preference", now });
		expect(first.added).toBe(true);
		expect(first.entry.id).toMatch(/^mem_/);
		expect(appendShuiMemory(dir, { text: "用户喜欢简洁回复", kind: "preference", now }).added).toBe(false);
		// Same text with a different kind is still the same memory.
		expect(appendShuiMemory(dir, { text: "用户喜欢简洁回复", kind: "note", now }).added).toBe(false);
		expect(appendShuiMemory(dir, { text: "周五前跟进发布", kind: "followup", now }).added).toBe(true);
		expect(loadShuiMemory(dir)).toHaveLength(2);
		const rendered = renderShuiMemory(dir);
		expect(rendered).toContain("[preference]");
		expect(rendered).toContain("周五前跟进发布");
		expect(rendered.indexOf("周五前跟进发布")).toBeLessThan(rendered.indexOf("用户喜欢简洁回复"));

		const tool = shuiRememberTool(dir, { now });
		const result = await tool.execute(
			"t",
			{ text: "以后用中文回复", kind: "preference" } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(result)).toContain("已记入长期记忆");
		expect(loadShuiMemory(dir).at(-1)?.text).toBe("以后用中文回复");
	});

	it("removes entries by id and keeps durable kinds when summaries fill the window", () => {
		const dir = setup();
		const base = Date.parse("2026-12-01T00:00:00Z");
		const preference = appendShuiMemory(dir, {
			text: "用户喜欢简短回复",
			kind: "preference",
			now: new Date(base),
		});
		for (let index = 0; index < 14; index += 1) {
			appendShuiMemory(dir, {
				text: `阶段摘要 ${index}`,
				kind: "summary",
				now: new Date(base + (index + 1) * 60_000),
			});
		}
		const rendered = renderShuiMemory(dir, { limit: 6 });
		expect(rendered).toContain("用户喜欢简短回复");
		expect(rendered).toContain("阶段摘要 13");
		expect(rendered).not.toContain("阶段摘要 0");
		expect(removeShuiMemory(dir, preference.entry.id)?.text).toBe("用户喜欢简短回复");
		expect(loadShuiMemory(dir).some((entry) => entry.id === preference.entry.id)).toBe(false);
		expect(removeShuiMemory(dir, preference.entry.id)).toBeNull();
	});

	it("exposes memory listing, remembering and forgetting through the self CLI", async () => {
		const dir = setup();
		const service = { agentDir: dir } as unknown as AssistantService;
		const values: Array<{ value: unknown; human: () => string }> = [];
		const out = (value: unknown, human: () => string) => values.push({ value, human });
		await runSelfCommand(["remember", "--text", "记住周五跟进发布", "--kind", "followup", "--json"], service, out);
		expect(values.at(-1)?.value).toMatchObject({ ok: true, added: true, entry: { kind: "followup" } });
		const entryId = (values.at(-1)?.value as { entry: { id: string } }).entry.id;
		await runSelfCommand(["memory", "--json"], service, out);
		expect(values.at(-1)?.value).toMatchObject({
			schema: 1,
			entries: [{ id: entryId, kind: "followup", text: "记住周五跟进发布" }],
		});
		expect(values.at(-1)?.human()).toContain("记住周五跟进发布");
		await runSelfCommand(["forget", "--id", entryId, "--json"], service, out);
		expect(values.at(-1)?.value).toMatchObject({ ok: true, removed: { id: entryId } });
		await runSelfCommand(["memory", "--json"], service, out);
		expect(values.at(-1)?.value).toMatchObject({ entries: [] });
		await expect(runSelfCommand(["remember"], service, out)).rejects.toThrow("--text");
		await expect(runSelfCommand(["forget", "--id", "missing"], service, out)).rejects.toThrow("未找到");
	});
});

describe("Shui own state tools", () => {
	it("updates mood and schedules a future moment without an initial snapshot", async () => {
		const dir = setup();
		seedSelf(dir);
		const now = new Date("2026-12-27T10:00:00Z");
		const tool = createMoodUpdateTool(dir, { now });
		const result = await tool.execute(
			"t",
			{
				mood: "心里亮了一下",
				narrative: "聊完以后觉得轻松。",
				reason: "被理解",
				moment_refresh: true,
				moment_after_minutes: 45,
			} as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(result)).toContain("安排稍后");
		expect(loadSelf(dir)).toMatchObject({ revision: 3, mood: "心里亮了一下", narrative: "聊完以后觉得轻松。" });
		expect(loadMomentWish(dir)).toMatchObject({
			reason: "mood",
			after_minutes: 45,
			not_before: new Date(now.getTime() + 45 * 60_000).toISOString(),
		});
	});

	it("merges a mood update over a newer self revision", async () => {
		const dir = setup();
		seedSelf(dir);
		const stale = loadSelf(dir);
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.intro = "并发写入的介绍";
			},
		});
		const tool = createMoodUpdateTool(dir, {
			now: new Date("2026-12-27T10:00:00Z"),
			...(stale ? { current: { revision: stale.revision, mood: stale.mood, narrative: stale.narrative } } : {}),
		});
		const result = await tool.execute(
			"t",
			{ mood: "新的心情", reason: "并发测试" } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(result)).toContain("已更新心情");
		const self = loadSelf(dir);
		expect(self?.mood).toBe("新的心情");
		expect(self?.intro).toBe("并发写入的介绍");
	});

	it("schedules a moment directly with no minimum interval and rejects non-positive delays", async () => {
		const dir = setup();
		const tool = createMomentScheduleTool(dir);
		const bad = await tool.execute("t", { after_minutes: 0 } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(bad)).toContain("1–10080");
		expect(loadMomentWish(dir)).toBeUndefined();
		const quick = await tool.execute("t", { after_minutes: 5 } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(quick)).toContain("新的自述");
		expect(loadMomentWish(dir)).toMatchObject({ after_minutes: 5, source: "user" });
		const ok = await tool.execute(
			"t",
			{ after_minutes: 30, reason: "delight" } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(ok)).toContain("新的自述");
		expect(loadMomentWish(dir)).toMatchObject({ reason: "delight", after_minutes: 30, source: "user" });
	});
});

describe("Shui shared context", () => {
	it("injects memory, lessons, experience and recent chat into prompts and state", async () => {
		const dir = setup();
		const assistantDir = join(dir, "assistant");
		mkdirSync(assistantDir, { recursive: true });
		writeFileSync(join(assistantDir, "lessons.md"), "- 2026-12-01 用户叮嘱：回复要简洁\n- 2026-12-02 其他记录\n");
		writeFileSync(
			join(assistantDir, "shui-memory.json"),
			JSON.stringify({
				schema: 1,
				entries: [{ at: "2026-12-27T09:00:00Z", kind: "preference", text: "喜欢简短回复" }],
			}),
		);
		writeFileSync(
			join(assistantDir, "experience.json"),
			JSON.stringify({
				version: 1,
				entries: [
					{
						id: "exp_1",
						created_at: "2026-12-27T09:00:00Z",
						updated_at: "2026-12-27T09:00:00Z",
						text: "外部邮件不要自动发送",
						scope: {},
						evidence: [],
						hits: 1,
						confidence: 0.8,
						source: "manual",
					},
				],
			}),
		);
		writeFileSync(
			join(assistantDir, "chat.json"),
			JSON.stringify({
				schema: 1,
				messages: [
					{ id: "m1", at: "2026-12-27T10:00:00Z", author: "user", text: "今天早点休息" },
					{ id: "m2", at: "2026-12-27T10:01:00Z", author: "shui", text: "好，你也早点睡。" },
				],
			}),
		);
		const now = new Date("2026-12-27T10:05:00Z");
		const mainPrompt = buildShuiAgentSystemPrompt({ agentDir: dir, now });
		expect(mainPrompt).toContain("### 长期记忆");
		expect(mainPrompt).toContain("喜欢简短回复");
		expect(mainPrompt).toContain("### 最近备忘");
		expect(mainPrompt).toContain("回复要简洁");
		expect(mainPrompt).toContain("### 最近经验");
		expect(mainPrompt).toContain("外部邮件不要自动发送");
		expect(mainPrompt).not.toContain("今天早点休息");

		const maintenancePrompt = buildShuiMaintenanceSystemPrompt({
			agentDir: dir,
			now,
			taskInstructions: "测试任务",
		});
		expect(maintenancePrompt).toContain("### 最近对话（供参考）");
		expect(maintenancePrompt).toContain("今天早点休息");
		expect(maintenancePrompt).toContain("喜欢简短回复");

		const store = AssistantStore.open(dir);
		try {
			store.insertItem(
				{
					id: "c1",
					server: "test",
					stream: "chat",
					itemKey: "k1",
					title: "待处理事项测试",
					context: "",
					urgencyHint: "P1",
					observedAt: now.toISOString(),
					suggested: "none",
					payload: {},
				} as never,
				now,
			);
		} finally {
			store.close();
		}
		const stateResult = await shuiReadStateTool(dir).execute("t", {} as never, undefined, undefined, {} as never);
		const stateText = JSON.stringify(stateResult);
		expect(stateText).toContain("今天早点休息");
		expect(stateText).toContain("喜欢简短回复");
		expect(stateText).toContain("外部邮件不要自动发送");
		expect(stateText).toContain("pending_items");
		expect(stateText).toContain("待处理事项测试");
	});
});

describe("Shui ton knowledge and profile context", () => {
	it("injects the people and work profile sections instead of truncating them", () => {
		const dir = setup();
		const profile = emptyProfile(new Date("2026-12-27T00:00:00Z"));
		profile.revision = 1;
		profile.summary = "用户是常闻产品负责人。";
		profile.sections.reminders = Array.from({ length: 25 }, (_, index) => ({
			id: `r${index}`,
			text: `提醒规则 ${index}：这是一条很长很长的提醒偏好内容用于占满预算`,
			confidence: 0.9,
			source: "manual" as const,
			evidence: [],
			first_seen: "",
			last_seen: "",
			hits: 1,
			pinned: true,
		}));
		profile.sections.people = [
			{
				id: "p1",
				text: "孩子名「高尚」，就读上外松外八年级。",
				confidence: 0.9,
				source: "manual",
				evidence: [],
				first_seen: "",
				last_seen: "",
				hits: 1,
				pinned: true,
			},
		];
		profile.sections.work = [
			{
				id: "w1",
				text: "负责金融数据与写作助手产品线。",
				confidence: 0.9,
				source: "manual",
				evidence: [],
				first_seen: "",
				last_seen: "",
				hits: 1,
				pinned: true,
			},
		];
		saveProfile(dir, profile, { historyLimit: 5, snapshot: false });
		const prompt = buildShuiAgentSystemPrompt({ agentDir: dir, now: new Date("2026-12-27T10:00:00Z") });
		expect(prompt).toContain("人物与关系");
		expect(prompt).toContain("高尚");
		expect(prompt).toContain("工作与项目");
		expect(prompt).toContain("金融数据与写作助手");
		expect(prompt).toContain("shui_knowledge_search");
	});

	it("exposes read-only knowledge search/read tools", async () => {
		const dir = setup();
		const tools = createShuiKnowledgeTools(dir, dir);
		expect(tools.map((tool) => tool.name)).toEqual([
			"shui_knowledge_search",
			"shui_knowledge_read",
			"shui_resolve_colleague",
		]);
		const search = tools.find((tool) => tool.name === "shui_knowledge_search");
		const empty = await search?.execute("t", { query: "  " } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(empty)).toContain("query 不能为空");
	});
});

describe("Shui agent optimizations", () => {
	it("keeps the main prompt prefix stable while dynamic time/context changes", () => {
		const dir = setup();
		const stable = buildShuiAgentStableSystemPrompt({ agentDir: dir });
		expect(stable).not.toContain("当前时间");
		const first = buildShuiAgentSystemPrompt({ agentDir: dir, now: new Date("2026-12-27T10:00:00Z") });
		const second = buildShuiAgentSystemPrompt({ agentDir: dir, now: new Date("2026-12-28T10:00:00Z") });
		expect(first.startsWith(stable)).toBe(true);
		expect(second.startsWith(stable)).toBe(true);
		expect(first).not.toBe(second);
	});

	it("uses a much lighter context for compact maintenance prompts", () => {
		const dir = setup();
		const full = buildShuiMaintenanceSystemPrompt({
			agentDir: dir,
			now: new Date("2026-12-27T10:00:00Z"),
			taskInstructions: "任务",
		});
		const compact = buildShuiMaintenanceSystemPrompt({
			agentDir: dir,
			now: new Date("2026-12-27T10:00:00Z"),
			taskInstructions: "任务",
			compact: true,
		});
		expect(compact).toContain("固定身份与起点");
		expect(compact).toContain("shui_knowledge_search");
		expect(compact.includes("### 最近对话（供参考）")).toBe(false);
		expect(compact.length).toBeLessThanOrEqual(full.length);
	});

	it("selects query-relevant long-term memory", () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		appendShuiMemory(dir, { text: "用户喜欢简短回复", kind: "preference", now });
		appendShuiMemory(dir, { text: "周五前跟进发布任务", kind: "followup", now });
		const rendered = renderShuiMemory(dir, { limit: 1, query: "发布" });
		expect(rendered).toContain("发布");
	});

	it("writes cross-process chat progress for tool activity and streaming text", () => {
		const dir = setup();
		const reporter = createChatProgressReporter(dir);
		reporter.start();
		expect(readChatProgress(dir)).toMatchObject({ phase: "thinking", activity: "正在思考…" });
		reporter.status("请求失败，2 秒后重试（1/3）…");
		expect(readChatProgress(dir)).toMatchObject({ activity: "请求失败，2 秒后重试（1/3）…" });
		reporter.toolStart("shui_knowledge_search");
		expect(readChatProgress(dir)).toMatchObject({
			phase: "tool",
			activity: "正在查 ton 知识库…",
			tools: ["shui_knowledge_search"],
		});
		reporter.text("你好");
		expect(readChatProgress(dir)).toMatchObject({ phase: "streaming", partialText: "你好" });
		reporter.finish();
		expect(readChatProgress(dir)).toMatchObject({ phase: "done", activity: "" });
	});

	it("supports immediate in-process cancellation and a cross-process cancel request file", () => {
		const dir = setup();
		const reporter = createChatProgressReporter(dir);
		reporter.start();
		const controller = new AbortController();
		const unregister = registerChatAbort(dir, controller);
		expect(requestChatCancel(dir)).toBe(true);
		expect(controller.signal.aborted).toBe(true);
		unregister();
		expect(requestChatCancel(dir)).toBe(true);
		const startedAt = new Date(Date.now() - 5_000).toISOString();
		expect(consumeChatCancel(dir, startedAt)).toBe(true);
		expect(consumeChatCancel(dir, startedAt)).toBe(false);
		reporter.finish();
		expect(requestChatCancel(dir)).toBe(false);
	});

	it("splits maintenance sessions by task and rotates oversized logs", () => {
		const dir = setup();
		expect(shuiMaintenanceSessionPath(dir, "self-review")).toContain("shui-maintenance-self-review.jsonl");
		expect(shuiMaintenanceSessionPath(dir)).toContain("shui-maintenance.jsonl");
		const log = join(dir, "big.log");
		writeFileSync(log, "x".repeat(200));
		rotateFileIfLarge(log, 100);
		expect(existsSync(log)).toBe(false);
		expect(existsSync(`${log}.1`)).toBe(true);
	});

	it("resolves colleague aliases from the local alias table", async () => {
		const dir = setup();
		const aliasPath = join(dir, "people-aliases.yaml");
		writeFileSync(
			aliasPath,
			"people:\n  - canonical: 李常青\n    preferred: 李总\n    aliases: [changqingl]\n    team: 管理层\n",
			"utf8",
		);
		const tools = createShuiKnowledgeTools(dir, dir);
		const resolve = tools.find((tool) => tool.name === "shui_resolve_colleague");
		expect(resolve).toBeDefined();
		const result = await resolve?.execute("t", { name: "changqingl" } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(result)).toContain("李常青");
	});
});

describe("Shui task reminder settings", () => {
	it("stores remind_before_hours and remind_every_hours when registering a task", async () => {
		const dir = setup();
		const [addTool, listTool] = createShuiTaskTools(dir);
		const added = await addTool.execute(
			"t",
			{
				title: "核验首次 pigz 备份",
				due: "2027-01-02 10:00",
				priority: "P2",
				remind_before_hours: 24,
				remind_every_hours: 12,
			} as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(added)).toContain("remind=提前 24h/每 12h");
		const listed = await listTool.execute("t", {} as never, undefined, undefined, {} as never);
		expect(JSON.stringify(listed)).toContain("remind=提前 24h/每 12h");
		const service = createMemoryService(dir);
		const tasks = await service.listTasks({ status: "active" });
		expect(tasks[0]).toMatchObject({ remindBeforeHours: 24, remindEveryHours: 12 });
	});
});

describe("Support public docs lookup", () => {
	it("searches only the public docs directory", async () => {
		const dir = setup();
		const publicDir = join(dir, "assistant", "support-public");
		mkdirSync(publicDir, { recursive: true });
		writeFileSync(join(publicDir, "faq.md"), "# 常见问题\n\n报销流程：在财务系统提交发票。\n", "utf8");
		writeFileSync(join(dir, "assistant", "private.md"), "报销密码是秘密。", "utf8");
		const hits = searchSupportDocs(dir, "报销流程");
		expect(hits).toHaveLength(1);
		expect(hits[0]?.path).toBe("faq.md");
		expect(hits[0]?.snippet).toContain("财务系统");
		expect(JSON.stringify(hits)).not.toContain("秘密");
		const tool = supportPublicDocsTool(dir);
		const result = await tool.execute("t", { query: "报销流程" } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(result)).toContain("faq.md");
		expect(JSON.stringify(result)).not.toContain("秘密");
	});
});
