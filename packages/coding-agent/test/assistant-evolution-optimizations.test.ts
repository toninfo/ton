import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lessonsPath, recentLessons } from "../src/extensions/assistant/auto-context.ts";
import { writeAutoAnswerMemories, writeAutoOutcomeMemory } from "../src/extensions/assistant/auto-writeback.ts";
import { chatHistory, feedbackContextForMessage } from "../src/extensions/assistant/chat.ts";
import { runModelsCommand } from "../src/extensions/assistant/cli/config.ts";
import { runSelfCommand } from "../src/extensions/assistant/cli/self.ts";
import {
	evolutionCategoryPath,
	listEvolutionSnapshotsDetailed,
	restoreEvolutionSnapshot,
	snapshotEvolutionCurrent,
} from "../src/extensions/assistant/evolution-snapshots.ts";
import { evolutionOverview } from "../src/extensions/assistant/evolution-summary.ts";
import {
	listExperience,
	recordExperience,
	removeExperience,
	renderExperienceForPrompt,
} from "../src/extensions/assistant/experience.ts";
import { latestFeedbackStatuses } from "../src/extensions/assistant/feedback-status.ts";
import { loadModels, resolveAgentProfile, saveModels } from "../src/extensions/assistant/models.ts";
import { getAssistantDir } from "../src/extensions/assistant/paths.ts";
import { saveSelf } from "../src/extensions/assistant/self.ts";
import {
	drainFeedbackQueue,
	enqueueFeedbackReview,
	loadFailedFeedback,
	loadFeedbackQueue,
	retryFailedFeedback,
} from "../src/extensions/assistant/shui-feedback.ts";
import { maintenanceTaskProfileRole, shuiMaintenanceLogPath } from "../src/extensions/assistant/shui-maintenance.ts";
import {
	appendShuiMemory,
	applyShuiMemoryConsolidation,
	loadShuiMemory,
	memorySemanticText,
	renderShuiMemory,
} from "../src/extensions/assistant/shui-memory.ts";
import { retrievalTerms } from "../src/extensions/assistant/shui-retrieval.ts";
import { createShuiScheduleTool } from "../src/extensions/assistant/shui-schedule-tools.ts";
import { resetSemanticCaches, warmSemanticScores } from "../src/extensions/assistant/shui-semantic.ts";
import { lessonsForSemantic, warmShuiRetrieval } from "../src/extensions/assistant/shui-semantic-warm.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { ScheduleStore } from "../src/extensions/schedule/store.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	resetSemanticCaches();
});
function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-evo-opt-"));
	dirs.push(dir);
	return dir;
}
function serviceOf(dir: string) {
	return { agentDir: dir } as never;
}
function collectorOut() {
	const values: Array<{ value: unknown; human: () => string }> = [];
	const out = (value: unknown, human: () => string) => values.push({ value, human });
	return { values, out };
}

describe("evolution snapshots and rollback", () => {
	it("snapshots memory/experience/goals mutations and restores them", async () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		const first = appendShuiMemory(dir, { text: "记忆一", kind: "fact", now });
		appendShuiMemory(dir, { text: "记忆二", kind: "fact", now: new Date(now.getTime() + 1000) });
		applyShuiMemoryConsolidation(dir, { remove_ids: [first.entry.id] }, new Date(now.getTime() + 2000));
		expect(loadShuiMemory(dir).map((entry) => entry.text)).toEqual(["记忆二"]);
		const memorySnapshots = listEvolutionSnapshotsDetailed(dir, "memory");
		expect(memorySnapshots.length).toBeGreaterThan(0);
		const beforeConsolidate = memorySnapshots.find((entry) => {
			const content = readFileSync(entry.path, "utf8");
			return content.includes("记忆一") && content.includes("记忆二");
		});
		expect(beforeConsolidate).toBeDefined();
		restoreEvolutionSnapshot(dir, "memory", beforeConsolidate?.name ?? "latest");
		expect(loadShuiMemory(dir).map((entry) => entry.text)).toEqual(["记忆一", "记忆二"]);

		const exp = recordExperience(dir, { text: "发布前先跑测试", source: "manual", now });
		recordExperience(dir, { text: "写清楚失败原因", source: "manual", now });
		removeExperience(dir, exp.id);
		expect(listExperience(dir).some((entry) => entry.id === exp.id)).toBe(false);
		const expSnapshot = listEvolutionSnapshotsDetailed(dir, "experience").find((entry) =>
			readFileSync(entry.path, "utf8").includes("发布前先跑测试"),
		);
		expect(expSnapshot).toBeDefined();
		restoreEvolutionSnapshot(dir, "experience", expSnapshot?.name ?? "latest");
		expect(listExperience(dir).some((entry) => entry.id === exp.id)).toBe(true);

		const goalsPath = evolutionCategoryPath(dir, "goals") ?? "";
		mkdirSync(dirname(goalsPath), { recursive: true });
		writeFileSync(goalsPath, "# GOALS\n\n## 旧目标\n");
		const goalsSnapshot = snapshotEvolutionCurrent(dir, "goals", "manual");
		expect(goalsSnapshot).toBeDefined();
		writeFileSync(goalsPath, "# GOALS\n\n## 新目标\n");
		restoreEvolutionSnapshot(dir, "goals", "latest");
		expect(readFileSync(goalsPath, "utf8")).toContain("旧目标");
	});

	it("lists snapshots and restores through the self CLI", async () => {
		const dir = setup();
		appendShuiMemory(dir, { text: "保留这条", kind: "preference" });
		appendShuiMemory(dir, { text: "待删除", kind: "note" });
		const { values, out } = collectorOut();
		await runSelfCommand(["snapshots", "memory", "--json"], serviceOf(dir), out);
		const listed = values.at(-1)?.value as { entries: Array<{ name: string }> };
		expect(listed.entries.length).toBeGreaterThan(0);
		const target = listed.entries.find((entry) => {
			const path = join(dir, "self-iteration", "snapshots", "memory", entry.name);
			return readFileSync(path, "utf8").includes("保留这条");
		});
		expect(target).toBeDefined();
		await runSelfCommand(["restore", "memory", target?.name ?? "", "--json"], serviceOf(dir), out);
		expect(values.at(-1)?.value).toMatchObject({ ok: true, category: "memory", restored_from: target?.name });
		expect(loadShuiMemory(dir).some((entry) => entry.text === "保留这条")).toBe(true);
		await expect(runSelfCommand(["restore", "missing", "x"], serviceOf(dir), out)).rejects.toThrow(
			"unknown snapshot category",
		);
	});
});

describe("debounced feedback queue and per-task profiles", () => {
	it("coalesces corrections within the debounce window and drains later arrivals in another round", async () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			const t0 = Date.parse("2026-12-28T10:00:00Z");
			await enqueueFeedbackReview(dir, "第一条不对", "回复一", new Date(t0));
			await enqueueFeedbackReview(dir, "第二条也不对", "回复二", new Date(t0 + 5000));
			let clock = t0 + 6000;
			const prompts: string[] = [];
			const result = await drainFeedbackQueue({
				agentDir: dir,
				store,
				debounceMs: 15_000,
				maxRounds: 2,
				now: () => new Date(clock),
				sleep: async (ms) => {
					clock += ms;
				},
				agentTurn: async (options) => {
					prompts.push(options.prompt);
					if (prompts.length === 1) {
						await enqueueFeedbackReview(dir, "第三条补充", "回复三", new Date(clock));
					}
					return { reply: "" };
				},
			});
			expect(result).toMatchObject({ processed: 3, runs: 2, errors: [] });
			expect(prompts).toHaveLength(2);
			expect(prompts[0]).toContain("第一条不对");
			expect(prompts[0]).toContain("第二条也不对");
			expect(prompts[1]).toContain("第三条补充");
			expect(loadFeedbackQueue(dir)).toEqual([]);
			expect(clock).toBeGreaterThanOrEqual(t0 + 6000 + 14_000);
		} finally {
			store.close();
		}
	});

	it("retries a failed feedback review with backoff and keeps the message status", async () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			const t0 = Date.parse("2026-12-28T10:00:00Z");
			mkdirSync(join(dir, "assistant"), { recursive: true });
			writeFileSync(
				join(dir, "assistant", "chat.json"),
				JSON.stringify({
					schema: 1,
					messages: [
						{ id: "q-1", at: new Date(t0 - 1000).toISOString(), author: "user", text: "原来的问题是什么" },
						{ id: "msg-1", at: new Date(t0).toISOString(), author: "shui", text: "回复内容" },
					],
				}),
			);
			const context = feedbackContextForMessage(dir, "msg-1");
			expect(context).toContain("原来的问题是什么");
			const entry = await enqueueFeedbackReview(dir, "回答不对", "回复内容", new Date(t0), "msg-1", {
				context,
			});
			expect(latestFeedbackStatuses(dir).get("msg-1")).toMatchObject({
				id: entry?.id,
				status: "pending",
				attempts: 0,
			});
			let clock = t0 + 20_000;
			let calls = 0;
			const result = await drainFeedbackQueue({
				agentDir: dir,
				store,
				debounceMs: 10_000,
				maxRounds: 3,
				retryDelaysMs: [1000],
				now: () => new Date(clock),
				sleep: async (ms) => {
					clock += ms;
				},
				agentTurn: async (options) => {
					calls += 1;
					expect(options.prompt).toContain("原来的问题是什么");
					if (calls === 1) throw new Error("模型超时");
					const tool = options.customTools.find((item) => item.name === "shui_update_self");
					await tool?.execute("t", { intro: "调整后的介绍" } as never, undefined, undefined, {} as never);
					return { reply: "" };
				},
			});
			expect(result).toMatchObject({ processed: 1, runs: 2, failed: 1, requeued: 1, abandoned: 0 });
			expect(loadFeedbackQueue(dir)).toEqual([]);
			expect(latestFeedbackStatuses(dir).get("msg-1")).toMatchObject({
				status: "done",
				attempts: 1,
				summary: "调整了自我介绍",
			});
			expect(chatHistory(dir).messages.find((message) => message.id === "msg-1")?.feedback).toMatchObject({
				status: "done",
				summary: "调整了自我介绍",
			});
		} finally {
			store.close();
		}
	});

	it("archives feedback after the retry cap without losing the original text", async () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			const t0 = Date.parse("2026-12-28T10:00:00Z");
			await enqueueFeedbackReview(dir, "一直失败也要保留", "回复", new Date(t0), "msg-2");
			let clock = t0 + 20_000;
			const result = await drainFeedbackQueue({
				agentDir: dir,
				store,
				debounceMs: 10_000,
				maxRounds: 5,
				retryDelaysMs: [0],
				now: () => new Date(clock),
				sleep: async (ms) => {
					clock += ms;
				},
				agentTurn: async () => {
					throw new Error("持续失败");
				},
			});
			expect(result).toMatchObject({ processed: 0, runs: 3, failed: 3, requeued: 2, abandoned: 1 });
			expect(loadFeedbackQueue(dir)).toEqual([]);
			const failed = loadFailedFeedback(dir);
			expect(failed).toHaveLength(1);
			expect(failed[0]).toMatchObject({ feedback: "一直失败也要保留", attempts: 3 });
			expect(latestFeedbackStatuses(dir).get("msg-2")?.status).toBe("failed");
			const retried = await retryFailedFeedback(dir, "msg-2", new Date(clock + 1000));
			expect(retried.ok).toBe(true);
			expect(loadFailedFeedback(dir)).toEqual([]);
			expect(loadFeedbackQueue(dir)).toHaveLength(1);
			expect(loadFeedbackQueue(dir)[0]?.feedback).toBe("一直失败也要保留");
			expect(latestFeedbackStatuses(dir).get("msg-2")?.status).toBe("pending");
		} finally {
			store.close();
		}
	});

	it("accepts --drain through the self CLI", async () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			const { values, out } = collectorOut();
			await runSelfCommand(
				["micro-review", "--drain", "--debounce-ms", "0", "--json"],
				{ agentDir: dir, store, settings: { maxTriageMs: 1000 } } as never,
				out,
			);
			expect(values.at(-1)?.value).toMatchObject({ ok: true, processed: 0, runs: 0 });
		} finally {
			store.close();
		}
	});

	it("resolves dedicated task profiles with maintenance inheritance and budget overrides", async () => {
		const dir = setup();
		const models = loadModels(dir);
		models.agentProfiles.maintenance = {
			model: "qwen",
			thinkingLevel: "low",
			maxTokens: 1200,
			timeoutMs: 90_000,
		};
		models.agentProfiles.feedback = { model: "", thinkingLevel: "", maxTokens: 0, timeoutMs: 20_000 };
		models.agentProfiles.mood = { model: "", thinkingLevel: "", maxTokens: 300, timeoutMs: 0 };
		saveModels(dir, models);
		const loaded = loadModels(dir);
		expect(resolveAgentProfile(loaded, "feedback")).toMatchObject({
			model: "qwen",
			thinkingLevel: "low",
			maxTokens: 1200,
			timeoutMs: 20_000,
		});
		expect(resolveAgentProfile(loaded, "mood")).toMatchObject({
			model: "qwen",
			thinkingLevel: "low",
			maxTokens: 300,
			timeoutMs: 90_000,
		});
		expect(maintenanceTaskProfileRole("feedback-review")).toBe("feedback");
		expect(maintenanceTaskProfileRole("self-review")).toBe("self-review");
		expect(maintenanceTaskProfileRole("memory-consolidation")).toBe("memory");
		expect(maintenanceTaskProfileRole("portrait-direction")).toBe("maintenance");
		const { values, out } = collectorOut();
		await runModelsCommand(["set", "agent.feedback.timeoutMs=12345", "--json"], serviceOf(dir), out);
		expect(values.at(-1)?.value).toMatchObject({ ok: true });
		expect(loadModels(dir).agentProfiles.feedback.timeoutMs).toBe(12345);
	});
});

describe("deterministic auto writeback", () => {
	it("records short outcomes, skips transient pending states and clears old followups", () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		appendShuiMemory(dir, { text: "待处理「发布检查」：旧回执", kind: "followup", now });
		const done = writeAutoOutcomeMemory(
			dir,
			{ title: "发布检查", status: "done", message: "已完成".repeat(100), evidence: "CI 绿" },
			now,
		);
		expect(done.added).toBe(true);
		expect(
			writeAutoOutcomeMemory(
				dir,
				{ title: "发布检查", status: "done", message: "已完成".repeat(100), evidence: "CI 绿" },
				now,
			).added,
		).toBe(false);
		expect(
			writeAutoOutcomeMemory(dir, { title: "合同确认", status: "waiting_user", message: "需要确认付款条款" }, now)
				.added,
		).toBe(false);
		expect(
			writeAutoOutcomeMemory(dir, { title: "合同确认", status: "blocked", message: "等待外部结果" }, now).added,
		).toBe(false);
		expect(writeAutoAnswerMemories(dir, "合同确认", ["先问法务再签", "先问法务再签"], now)).toBe(1);
		const entries = loadShuiMemory(dir);
		const fact = entries.find((entry) => entry.kind === "fact" && entry.text.includes("自动完成「发布检查」"));
		expect(fact?.text.length).toBeLessThanOrEqual(200);
		expect(entries.some((entry) => entry.kind === "followup")).toBe(false);
		const answer = entries.find((entry) => entry.kind === "preference" && entry.text.includes("先问法务再签"));
		expect(answer?.text.length).toBeLessThanOrEqual(200);
		expect(listEvolutionSnapshotsDetailed(dir, "memory").length).toBeGreaterThan(0);
	});
});

describe("semantic retrieval with local bge", () => {
	function fakeEmbedder() {
		return {
			dimensions: 2,
			async embed(texts: string[]): Promise<number[][]> {
				return texts.map((text) => {
					if (text.includes("茶")) return [0, 1];
					if (text.includes("发布") || text.includes("上线") || text.includes("部署")) return [1, 0];
					return [0.2, 0.8];
				});
			},
		};
	}

	it("ranks memory, experience and lessons by embedding similarity without requiring shared keywords", async () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		appendShuiMemory(dir, { text: "项目发布流程在周五", kind: "fact", now });
		appendShuiMemory(dir, { text: "用户喜欢喝龙井茶", kind: "preference", now: new Date(now.getTime() + 1000) });
		const expOld = recordExperience(dir, { text: "发布前先跑测试", source: "manual", now });
		const expNew = recordExperience(dir, {
			text: "喝茶放松一下",
			source: "manual",
			now: new Date(now.getTime() + 1000),
		});
		mkdirSync(getAssistantDir(dir), { recursive: true });
		writeFileSync(lessonsPath(dir), "- 2026-12-01 发布前先跑测试\n- 2026-12-02 喝茶放松\n", "utf8");
		await warmShuiRetrieval(dir, "准备部署上线", { embedder: fakeEmbedder(), persistCache: false });
		const memory = renderShuiMemory(dir, { limit: 1, query: "准备部署上线" });
		expect(memory).toContain("项目发布流程在周五");
		expect(memory).not.toContain("龙井");
		const experienceLine = renderExperienceForPrompt(dir, 2, 2000, "准备部署上线").split("\n")[0];
		expect(experienceLine).toContain(expOld.text);
		expect(experienceLine).not.toContain(expNew.text);
		const lessons = recentLessons(dir, retrievalTerms("准备部署上线"), "准备部署上线");
		expect(lessons.join("\n")).toContain("发布前先跑测试");
		expect(lessons.join("\n")).not.toContain("喝茶放松");
		expect(lessonsForSemantic(dir)).toHaveLength(2);
	});

	it("uses the local reranker after embeddings when configured", async () => {
		const dir = setup();
		appendShuiMemory(dir, { text: "普通事项：买茶叶", kind: "note" });
		appendShuiMemory(dir, { text: "关键事项：周五发布", kind: "fact" });
		const embedder = {
			dimensions: 2,
			async embed(texts: string[]): Promise<number[][]> {
				return texts.map(() => [1, 0]);
			},
		};
		const reranker = {
			async rerank(_query: string, docs: string[]): Promise<number[]> {
				return docs.map((doc) => (doc.includes("关键事项") ? 10 : -10));
			},
		};
		const scores = await warmSemanticScores(dir, "明天怎么安排", loadShuiMemory(dir).map(memorySemanticText), {
			embedder,
			reranker,
			persistCache: false,
		});
		expect(scores.get("fact 关键事项：周五发布")).toBeGreaterThan(0.9);
		expect(renderShuiMemory(dir, { limit: 1, query: "明天怎么安排" })).toContain("关键事项");
	});

	it("fails open to keyword retrieval when embeddings error", async () => {
		const dir = setup();
		appendShuiMemory(dir, { text: "项目发布流程在周五", kind: "fact" });
		appendShuiMemory(dir, { text: "用户喜欢喝龙井茶", kind: "preference" });
		await warmShuiRetrieval(dir, "发布", {
			embedder: {
				dimensions: 2,
				async embed(): Promise<number[][]> {
					throw new Error("offline");
				},
			},
			persistCache: false,
		});
		expect(renderShuiMemory(dir, { limit: 1, query: "发布" })).toContain("发布流程");
	});

	it("persists vectors so a second process only embeds missing texts", async () => {
		const dir = setup();
		appendShuiMemory(dir, { text: "发布流程", kind: "fact" });
		appendShuiMemory(dir, { text: "喝茶", kind: "note" });
		let embeddedTexts = 0;
		const embedder = {
			dimensions: 2,
			async embed(texts: string[]): Promise<number[][]> {
				embeddedTexts += texts.length;
				return texts.map(() => [1, 0]);
			},
		};
		await warmSemanticScores(dir, "部署", loadShuiMemory(dir).map(memorySemanticText), {
			embedder,
			persistCache: true,
		});
		expect(embeddedTexts).toBe(3);
		expect(embeddedTexts).toBe(3);
		resetSemanticCaches();
		await warmSemanticScores(dir, "部署", loadShuiMemory(dir).map(memorySemanticText), {
			embedder,
			persistCache: true,
		});
		// Only the query is re-embedded in the new process; stored entry vectors come from disk.
		expect(embeddedTexts).toBe(4);
	});
});

describe("shui_schedule_task and evolution visibility", () => {
	it("creates one-shot and recurring schedules with unique names", async () => {
		const dir = setup();
		const now = new Date(2026, 11, 28, 8, 0, 0);
		const tool = createShuiScheduleTool(dir, { now, cwd: dir });
		const target = new Date(2026, 11, 29, 9, 30, 0);
		const oneShot = await tool.execute(
			"t",
			{ prompt: "提醒我明天开会", title: "开会提醒", at: target.toISOString() } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(oneShot)).toContain("已安排定时任务「开会提醒」");
		const store = ScheduleStore.open(dir);
		try {
			let jobs = store.listJobs();
			expect(jobs).toHaveLength(1);
			const job = jobs[0];
			expect(job?.cron).toBe(
				`${target.getMinutes()} ${target.getHours()} ${target.getDate()} ${target.getMonth() + 1} *`,
			);
			expect(job?.prompt).toContain("【一次性任务】");
			expect(job?.prompt).toContain('ton schedule disable "开会提醒"');
			expect(new Date(job?.nextRunAt ?? "").getTime()).toBe(target.getTime());
			const recurring = await tool.execute(
				"t",
				{ prompt: "整理周报", title: "周报", cron: "0 9 * * 1" } as never,
				undefined,
				undefined,
				{} as never,
			);
			expect(JSON.stringify(recurring)).toContain("已安排定时任务「周报」");
			await tool.execute(
				"t",
				{ prompt: "整理周报", title: "周报", cron: "0 9 * * 1" } as never,
				undefined,
				undefined,
				{} as never,
			);
			jobs = store.listJobs();
			expect(jobs.map((entry) => entry.name).sort()).toEqual(["开会提醒", "周报", "周报-2"].sort());
			const invalid = await tool.execute(
				"t",
				{ prompt: "x", at: target.toISOString(), cron: "0 9 * * 1" } as never,
				undefined,
				undefined,
				{} as never,
			);
			expect(JSON.stringify(invalid)).toContain("只能提供一个");
			const past = await tool.execute(
				"t",
				{ prompt: "x", at: new Date(now.getTime() - 60_000).toISOString() } as never,
				undefined,
				undefined,
				{} as never,
			);
			expect(JSON.stringify(past)).toContain("未来的时间");
		} finally {
			store.close();
		}
	});

	it("summarizes weekly evolution and exposes it through self CLI", async () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		saveSelf(dir, {
			schema: 1,
			revision: 3,
			updated_at: now.toISOString(),
			narrative: "我在成长。",
			intro: "",
			mood: "平静",
			embodiment: "",
			hobbies: [],
			traits: [],
			values: [],
			boundaries: [],
			voice: [],
			limits: [],
			goals: ["持续成长"],
			reflections: [{ at: "2026-12-27T10:00:00Z", text: "先查再答" }],
		});
		const goalsPath = evolutionCategoryPath(dir, "goals") ?? "";
		mkdirSync(dirname(goalsPath), { recursive: true });
		writeFileSync(goalsPath, "# GOALS\n当前 Epic\n");
		appendShuiMemory(dir, { text: "记忆", kind: "fact" });
		snapshotEvolutionCurrent(dir, "goals", "test");
		mkdirSync(getAssistantDir(dir), { recursive: true });
		writeFileSync(
			shuiMaintenanceLogPath(dir),
			`${JSON.stringify({ schema: 1, at: "2026-12-27T10:00:00Z", task: "feedback-review", ok: true, duration_ms: 100, tools: [] })}\n${JSON.stringify({ schema: 1, at: "2026-12-26T10:00:00Z", task: "memory-consolidation", ok: false, duration_ms: 100, tools: [], error: "x" })}\n`,
		);
		const overview = evolutionOverview(dir, now);
		expect(overview.goals).toEqual(["持续成长"]);
		expect(overview.reflections.at(-1)?.text).toBe("先查再答");
		expect(overview.maintenance).toMatchObject({ week_total: 2, week_ok: 1, week_failed: 1 });
		expect(overview.weekly_summary).toContain("后台维护 2 次");
		expect(overview.weekly_summary).toContain("GOALS.md");
		expect(overview.snapshots.counts.goals).toBeGreaterThanOrEqual(1);
		const { values, out } = collectorOut();
		await runSelfCommand(["evolution", "--json"], serviceOf(dir), out);
		expect(values.at(-1)?.value).toMatchObject({ goals: ["持续成长"], self_revision: 3 });
		expect(values.at(-1)?.human()).toContain("最近 7 天");
	});
});
