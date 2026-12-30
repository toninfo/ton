import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lessonsPath } from "../src/extensions/assistant/auto-context.ts";
import { readShuiCore, renderShuiCore } from "../src/extensions/assistant/profile/core.ts";
import { readIdentity } from "../src/extensions/assistant/profile/identity.ts";
import { ensureSelf, loadSelf, renderSelfForPrompt, saveSelf } from "../src/extensions/assistant/self.ts";
import { checkSelfConsistency } from "../src/extensions/assistant/self-consistency.ts";
import { buildSelfMirror, renderSelfMirror } from "../src/extensions/assistant/self-mirror.ts";
import {
	markSelfReviewDone,
	markSelfReviewFailed,
	runMicroReview,
	runSelfReview,
	SELF_REVIEW_KEY,
	selfReviewDue,
	selfReviewHotDue,
} from "../src/extensions/assistant/self-review.ts";
import { updateSelf } from "../src/extensions/assistant/self-store.ts";
import type {
	ShuiMaintenanceRunner,
	ShuiMaintenanceTurnOptions,
} from "../src/extensions/assistant/shui-maintenance.ts";
import { loadShuiMemory } from "../src/extensions/assistant/shui-memory.ts";
import { createShuiUpdateSelfTool } from "../src/extensions/assistant/shui-self-tools.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-self-"));
}

function seed(agentDir: string): void {
	saveSelf(agentDir, {
		schema: 1,
		revision: 1,
		updated_at: new Date("2026-12-01T00:00:00Z").toISOString(),
		narrative: "我是 Shui。",
		intro: "",
		mood: "平静",
		embodiment: "",
		hobbies: [],
		traits: ["冷静"],
		values: ["保护注意力"],
		boundaries: ["不擅自发消息"],
		voice: ["短句"],
		limits: ["会犯错"],
		reflections: [],
	});
}

describe("Shui self-model", () => {
	it("renders her own traits and values separately from the user profile", () => {
		const agentDir = tempAgentDir();
		seed(agentDir);
		const text = renderSelfForPrompt(agentDir);
		expect(text).toContain("我（Shui）的自我");
		expect(text).toContain("冷静");
		expect(text).toContain("保护注意力");
	});

	it("applies a self-review through the maintenance tool without an approval step", async () => {
		const agentDir = tempAgentDir();
		seed(agentDir);
		const store = AssistantStore.open(agentDir);
		try {
			let seenPrompt = "";
			let seenTask = "";
			const agentTurn: ShuiMaintenanceRunner = async (options: ShuiMaintenanceTurnOptions) => {
				seenPrompt = options.prompt;
				seenTask = options.taskInstructions;
				const tool = options.customTools.find((entry) => entry.name === "shui_update_self");
				expect(tool).toBeDefined();
				expect(options.customTools.some((entry) => entry.name === "shui_remember")).toBe(true);
				expect(options.task).toBe("self-review");
				await tool?.execute(
					"tool-1",
					{
						narrative: "我比昨天更克制。",
						intro: "喜欢看展，做事克制。",
						mood: "有点累但满足",
						embodiment: "我有自己的身体和情绪。",
						hobbies: ["看展", "散步"],
						traits: ["克制"],
						values: ["先证据后结论"],
						boundaries: ["不擅自发消息", "不假装人类"],
						voice: ["更短"],
						limits: ["容易把上下文当点名"],
						reflection: "我学会了先看 thread。",
					} as never,
					undefined,
					undefined,
					{} as never,
				);
				return { reply: "" };
			};
			const result = await runSelfReview({ agentDir, store, agentTurn, now: new Date("2026-12-10T00:00:00Z") });
			expect(result.ok).toBe(true);
			expect(seenTask).toContain("shui_update_self");
			expect(seenPrompt).toContain("当前自我");
			expect(seenPrompt).toContain("最近对话");
			expect(seenPrompt).toContain("上次改动后的变化");
			const self = loadSelf(agentDir);
			expect(self?.revision).toBe(2);
			expect(self?.narrative).toBe("我比昨天更克制。");
			expect(self?.intro).toBe("喜欢看展，做事克制。");
			expect(self?.mood).toContain("累");
			expect(self?.embodiment).toContain("身体");
			expect(self?.hobbies).toEqual(["看展", "散步"]);
			expect(self?.traits).toEqual(["克制"]);
			expect(self?.reflections).toHaveLength(1);
		} finally {
			store.close();
		}
	});

	it("feeds recent other-agent work into self-review and lets it record lessons", async () => {
		const agentDir = tempAgentDir();
		seed(agentDir);
		mkdirSync(join(agentDir, "kb", "agents"), { recursive: true });
		writeFileSync(
			join(agentDir, "kb", "agents", "recent-claude-code.json"),
			`${JSON.stringify({
				schema: 1,
				agent: "claude-code",
				updatedAt: "2026-12-29T09:57:43.994Z",
				sessions: [
					{
						agent: "claude-code",
						id: "6479d63c",
						title: "ywpz-运维排障 (3)",
						cwd: "/home/work/gitlab/zentao",
						project: "zentao",
						branch: "main",
						model: "deepseek-v4-flash",
						createdAt: "2026-12-29T08:00:00.000Z",
						updatedAt: "2026-12-29T09:57:43.994Z",
						requests: ["切换112到116为主库"],
						conclusions: ["112 已重启，内存回到 24%"],
						files: [],
						messageCount: 3,
						path: "/tmp/session.md",
						excerpt: "112 已重启",
					},
				],
			})}\n`,
		);
		const store = AssistantStore.open(agentDir);
		try {
			let seenPrompt = "";
			let seenTask = "";
			await runSelfReview({
				agentDir,
				store,
				now: new Date("2026-12-29T12:00:00Z"),
				agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
					seenPrompt = options.prompt;
					seenTask = options.taskInstructions;
					const lessonTool = options.customTools.find((entry) => entry.name === "shui_record_lesson");
					expect(lessonTool).toBeDefined();
					await lessonTool?.execute(
						"lesson-1",
						{ text: "跨端状态先翻 Claude Code 会话归档" } as never,
						undefined,
						undefined,
						{} as never,
					);
					return { reply: "" };
				},
			});
			expect(seenTask).toContain("shui_record_lesson");
			expect(seenPrompt).toContain("最近其它编程 Agent 的活动");
			expect(seenPrompt).toContain("ywpz-运维排障");
			expect(seenPrompt).toContain("112 已重启");
			expect(readFileSync(lessonsPath(agentDir), "utf8")).toContain("跨端状态先翻 Claude Code 会话归档");
		} finally {
			store.close();
		}
	});

	it("reports appearance changes so the portrait can refresh promptly", async () => {
		const agentDir = tempAgentDir();
		seed(agentDir);
		const store = AssistantStore.open(agentDir);
		try {
			const result = await runSelfReview({
				agentDir,
				store,
				now: new Date("2026-12-10T00:00:00Z"),
				agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
					const tool = options.customTools.find((entry) => entry.name === "shui_update_self");
					await tool?.execute(
						"t",
						{ embodiment: "最近想换短发，也更常穿深色外套。" } as never,
						undefined,
						undefined,
						{} as never,
					);
					return { reply: "" };
				},
			});
			expect(result.ok).toBe(true);
			expect(result.appearance_changed).toBe(true);
			expect(loadSelf(agentDir)?.embodiment).toContain("短发");
		} finally {
			store.close();
		}
	});

	it("keeps fixed identity facts immutable while allowing identity narrative updates", async () => {
		const agentDir = tempAgentDir();
		seed(agentDir);
		const store = AssistantStore.open(agentDir);
		try {
			let tool: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
			const runTool = async (args: unknown) => tool?.execute("tool", args, undefined, undefined, {} as never);
			const originalCore = readShuiCore(agentDir).text;
			const agentTurn: ShuiMaintenanceRunner = async (options: ShuiMaintenanceTurnOptions) => {
				tool = options.customTools.find((entry) => entry.name === "shui_update_self") as unknown as
					| { execute: (...args: unknown[]) => Promise<unknown> }
					| undefined;
				await runTool({
					identity: "# Shui\n\n- 性别：女\n\n我是我自己定义的样子。",
				});
				return { reply: "" };
			};
			const result = await runSelfReview({ agentDir, store, agentTurn, now: new Date("2026-12-10T00:00:00Z") });
			expect(result.ok).toBe(true);
			expect(readShuiCore(agentDir).text).toBe(originalCore);
			expect(readShuiCore(agentDir).text).toContain("出生年：2008");
			expect(readIdentity(agentDir).text).toContain("我自己定义的样子");
			expect(renderShuiCore(agentDir)).toContain("固定身份与起点");
			const rejected = await runTool({ identity: "# Shui\n\n- 性别：男\n\n改成男性" });
			expect(JSON.stringify(rejected)).toContain("性别必须保持为 女");
			expect(readIdentity(agentDir).text).toContain("性别：女");
		} finally {
			store.close();
		}
	});

	it("runs a feedback micro-review that can update self, memory and lessons", async () => {
		const agentDir = tempAgentDir();
		seed(agentDir);
		const store = AssistantStore.open(agentDir);
		try {
			let seenPrompt = "";
			let seenTask = "";
			const result = await runMicroReview({
				agentDir,
				store,
				now: new Date("2026-12-10T00:00:00Z"),
				feedback: "啥好了?",
				reply: "好了。",
				agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
					seenPrompt = options.prompt;
					seenTask = options.taskInstructions;
					const selfTool = options.customTools.find((entry) => entry.name === "shui_update_self");
					const rememberTool = options.customTools.find((entry) => entry.name === "shui_remember");
					const lessonTool = options.customTools.find((entry) => entry.name === "shui_record_lesson");
					await selfTool?.execute("t", { goals: ["不再空回复好了"] } as never, undefined, undefined, {} as never);
					await rememberTool?.execute(
						"t",
						{ text: "回复后要说明实际结果", kind: "preference" } as never,
						undefined,
						undefined,
						{} as never,
					);
					await lessonTool?.execute(
						"t",
						{ text: "用户叮嘱：不要只回复好了" } as never,
						undefined,
						undefined,
						{} as never,
					);
					return { reply: "" };
				},
			});
			expect(result.ok).toBe(true);
			expect(seenPrompt).toContain("用户反馈");
			expect(seenPrompt).toContain("固定身份事实");
			expect(seenTask).toContain("shui_record_lesson");
			expect(loadSelf(agentDir)?.goals).toEqual(["不再空回复好了"]);
			expect(loadShuiMemory(agentDir).some((entry) => entry.text === "回复后要说明实际结果")).toBe(true);
			expect(readFileSync(lessonsPath(agentDir), "utf8")).toContain("不要只回复好了");
		} finally {
			store.close();
		}
	});

	it("schedules the review daily", () => {
		const agentDir = tempAgentDir();
		const store = AssistantStore.open(agentDir);
		try {
			const now = new Date("2026-12-10T00:00:00Z");
			expect(selfReviewDue(store, now)).toBe(false);
			store.setCursor(SELF_REVIEW_KEY, new Date("2026-12-09T00:00:00Z").toISOString(), now);
			expect(selfReviewDue(store, now)).toBe(true);
		} finally {
			store.close();
		}
	});

	it("retries a failed review after 15 minutes and gives up after the cap", () => {
		const agentDir = tempAgentDir();
		const store = AssistantStore.open(agentDir);
		try {
			const now = new Date("2026-12-10T00:00:00Z");
			store.setCursor(SELF_REVIEW_KEY, new Date("2026-12-09T00:00:00Z").toISOString(), now);
			expect(selfReviewDue(store, now)).toBe(true);
			expect(markSelfReviewFailed(store, now)).toEqual({ failures: 1, gaveUp: false });
			expect(selfReviewDue(store, new Date(now.getTime() + 5 * 60_000))).toBe(false);
			expect(selfReviewDue(store, new Date(now.getTime() + 15 * 60_000))).toBe(true);
			expect(markSelfReviewFailed(store, new Date(now.getTime() + 15 * 60_000))).toEqual({
				failures: 2,
				gaveUp: false,
			});
			expect(markSelfReviewFailed(store, new Date(now.getTime() + 30 * 60_000))).toEqual({
				failures: 3,
				gaveUp: true,
			});
			expect(selfReviewDue(store, new Date(now.getTime() + 45 * 60_000))).toBe(false);
			markSelfReviewDone(store, new Date(now.getTime() + 2 * 24 * 60 * 60_000));
			expect(selfReviewDue(store, new Date(now.getTime() + 2 * 24 * 60 * 60_000))).toBe(false);
			expect(selfReviewDue(store, new Date(now.getTime() + 3 * 24 * 60 * 60_000))).toBe(true);
		} finally {
			store.close();
		}
	});

	it("merges self-review edits over a newer revision without failing", async () => {
		const dir = tempAgentDir();
		seed(dir);
		const stale = loadSelf(dir);
		const latest = await updateSelf(dir, {
			owner: "mood",
			mutate: (draft) => {
				draft.mood = "刚更新的心情";
			},
		});
		expect(latest.ok).toBe(true);
		const tool = createShuiUpdateSelfTool(dir, stale ? { current: stale } : {});
		const result = await tool.execute("t", { intro: "重写后的介绍" } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(result)).toContain("已更新自我模型");
		const self = loadSelf(dir);
		expect(self?.intro).toBe("重写后的介绍");
		expect(self?.mood).toBe("刚更新的心情");
	});

	it("builds a behavior mirror and detects near-duplicate self entries", () => {
		const dir = tempAgentDir();
		seed(dir);
		const store = AssistantStore.open(dir);
		try {
			const now = new Date("2026-12-30T10:00:00Z");
			store.event({
				now,
				actor: "model",
				action: "agent_verified",
				detail: { verdict: "blocked", reason: "缺证据" },
			});
			store.event({ now, actor: "agent", action: "agent_note", detail: { status: "failed", message: "超时" } });
			const mirror = buildSelfMirror(dir, now);
			expect(mirror.verifications.blocked).toBe(1);
			expect(mirror.agent_notes.failed).toBe(1);
			const rendered = renderSelfMirror(mirror);
			expect(rendered).toContain("镜子，不是评分");
			expect(rendered).toContain("失败 1");
		} finally {
			store.close();
		}
		saveSelf(dir, {
			schema: 1,
			revision: 2,
			updated_at: new Date("2026-12-30T10:00:00Z").toISOString(),
			narrative: "我是 Shui。",
			intro: "",
			mood: "平静",
			embodiment: "",
			hobbies: [],
			traits: ["先查再答", "先查再答再说"],
			values: [],
			boundaries: [],
			voice: [],
			limits: [],
			reflections: [],
		});
		const report = checkSelfConsistency(loadSelf(dir));
		expect(report.warnings.some((warning) => warning.field === "traits")).toBe(true);
	});

	it("triggers an extra review after clustered failures but throttles it", () => {
		const dir = tempAgentDir();
		seed(dir);
		const store = AssistantStore.open(dir);
		try {
			const now = new Date("2026-12-30T10:00:00Z");
			store.setCursor(SELF_REVIEW_KEY, new Date(now.getTime() - 5 * 60 * 60_000).toISOString(), now);
			store.event({
				now: new Date(now.getTime() - 2 * 60 * 60_000),
				actor: "model",
				action: "agent_verified",
				detail: { verdict: "blocked" },
			});
			store.event({
				now: new Date(now.getTime() - 60 * 60_000),
				actor: "model",
				action: "agent_verified",
				detail: { verdict: "needs_user" },
			});
			expect(selfReviewHotDue(store, dir, now)).toBe(true);
			expect(selfReviewHotDue(store, dir, now)).toBe(false);
		} finally {
			store.close();
		}
	});

	it("seeds an empty self-model instead of copying the identity card", () => {
		const agentDir = tempAgentDir();
		const self = ensureSelf(agentDir, "我是 Shui，直接、简短。");
		expect(self.narrative).toBe("");
		expect(loadSelf(agentDir)).toBeDefined();
		expect(renderSelfForPrompt(agentDir)).toBe("");
	});

	it("clears a legacy identity-seeded narrative", () => {
		const agentDir = tempAgentDir();
		ensureSelf(agentDir, "我是 Shui，直接、简短。");
		saveSelf(agentDir, {
			schema: 1,
			revision: 1,
			updated_at: new Date("2026-12-10T00:00:00Z").toISOString(),
			narrative: "我是 Shui，直接、简短。",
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
		const self = ensureSelf(agentDir, "我是 Shui，直接、简短。");
		expect(self.narrative).toBe("");
	});
});
