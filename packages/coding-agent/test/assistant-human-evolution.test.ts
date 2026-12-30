import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listEpisodes, recordEpisode, renderEpisodesForPrompt } from "../src/extensions/assistant/episodes.ts";
import { listEvolutionSnapshotsDetailed } from "../src/extensions/assistant/evolution-snapshots.ts";
import { evolutionOverview } from "../src/extensions/assistant/evolution-summary.ts";
import {
	EXPLORATION_KEY,
	explorationDue,
	markExplorationDone,
	markExplorationFailed,
	runExploration,
} from "../src/extensions/assistant/exploration.ts";
import {
	loadMomentState,
	momentDue,
	momentHistoryPage,
	momentImagePath,
	refreshMoment,
} from "../src/extensions/assistant/moment.ts";
import { naturalnessReport } from "../src/extensions/assistant/naturalness.ts";
import { getAssistantDir } from "../src/extensions/assistant/paths.ts";
import { loadSelf, renderSelfForPrompt, saveSelf } from "../src/extensions/assistant/self.ts";
import { recentEventDigest } from "../src/extensions/assistant/shui-events.ts";
import {
	detectMeaningfulConversation,
	drainFeedbackQueue,
	enqueueConversationReview,
	loadFeedbackQueue,
} from "../src/extensions/assistant/shui-feedback.ts";
import type { ShuiMaintenanceTurnOptions } from "../src/extensions/assistant/shui-maintenance.ts";
import {
	appendShuiNote,
	createShuiNotesTools,
	loadShuiNotes,
	searchShuiNotes,
} from "../src/extensions/assistant/shui-notes.ts";
import { createShuiUpdateSelfTool } from "../src/extensions/assistant/shui-self-tools.ts";
import { warmShuiRetrieval } from "../src/extensions/assistant/shui-semantic-warm.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-human-evo-"));
	dirs.push(dir);
	return dir;
}

describe("private notes, episodes and real events", () => {
	it("writes, searches and lists private notes with snapshots and tools", async () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		const first = appendShuiNote(dir, { text: "今天注意到告警后自己退下去需要时间", kind: "observation", now });
		expect(first.added).toBe(true);
		expect(appendShuiNote(dir, { text: first.note.text, kind: "observation", now }).added).toBe(false);
		appendShuiNote(dir, { text: "我最近对检索和记忆很感兴趣", kind: "interest", now });
		expect(searchShuiNotes(dir, "告警")[0]?.text).toContain("告警");
		expect(loadShuiNotes(dir)).toHaveLength(2);
		expect(listEvolutionSnapshotsDetailed(dir, "notes").length).toBeGreaterThan(0);
		const tools = createShuiNotesTools(dir, { now });
		const write = tools.find((tool) => tool.name === "shui_write_note");
		const read = tools.find((tool) => tool.name === "shui_read_notes");
		await write?.execute("t", { text: "一个新念头", kind: "thought" } as never, undefined, undefined, {} as never);
		const output = await read?.execute("t", { query: "念头", limit: 5 } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(output)).toContain("一个新念头");
	});

	it("builds a real event digest from chat, item outcomes and private notes", () => {
		const dir = setup();
		mkdirSync(getAssistantDir(dir), { recursive: true });
		const now = new Date("2026-12-28T10:00:00Z");
		writeFileSync(
			join(getAssistantDir(dir), "chat.json"),
			JSON.stringify({ messages: [{ author: "user", at: now.toISOString(), text: "今天请早点休息" }] }),
		);
		appendShuiNote(dir, { text: "私人笔记里的新想法", kind: "thought", now });
		const store = AssistantStore.open(dir);
		try {
			const item = store.insertItem(
				{
					id: "c1",
					server: "test",
					stream: "chat",
					itemKey: "k1",
					title: "测试事项",
					context: "",
					urgencyHint: "P2",
					observedAt: now.toISOString(),
					suggested: "none",
					payload: {},
				} as never,
				now,
			);
			store.event({
				now,
				actor: "agent",
				action: "agent_note",
				itemId: item.id,
				detail: { status: "done", message: "已经处理完毕" },
			});
		} finally {
			store.close();
		}
		const digest = recentEventDigest(dir, { now, maxChars: 2000 });
		expect(digest).toContain("今天请早点休息");
		expect(digest).toContain("测试事项");
		expect(digest).toContain("已经处理完毕");
		expect(digest).toContain("私人笔记里的新想法");
	});

	it("records relationship episodes and retrieves them semantically", async () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		recordEpisode(dir, {
			title: "一起排查 117 掉线",
			text: "对方和我一起确认 117 从机房侧失联，最后决定等虚拟化平台处理。",
			people: ["对方"],
			feeling: "有点焦急但踏实",
			source: "chat",
			now,
		});
		recordEpisode(dir, {
			title: "一起喝茶",
			text: "下午聊了很久，说以后要记得早点休息。",
			people: ["对方"],
			source: "chat",
			now: new Date(now.getTime() + 1000),
		});
		expect(listEpisodes(dir)).toHaveLength(2);
		expect(renderEpisodesForPrompt(dir, 5, 2000)).toContain("一起喝茶");
		const embedder = {
			dimensions: 2,
			async embed(texts: string[]): Promise<number[][]> {
				return texts.map((text) => (text.includes("117") || text.includes("机房") ? [1, 0] : [0, 1]));
			},
		};
		await warmShuiRetrieval(dir, "机房那边怎么了", { embedder, persistCache: false });
		const rendered = renderEpisodesForPrompt(dir, 1, 1000, "机房那边怎么了");
		expect(rendered).toContain("117 掉线");
	});
});

describe("self focus, questions and goal history", () => {
	it("stores open questions, tensions and goal changes with reasons", async () => {
		const dir = setup();
		saveSelf(dir, {
			schema: 1,
			revision: 1,
			updated_at: new Date("2026-12-20T00:00:00Z").toISOString(),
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
			goals: ["写好代码"],
			reflections: [],
		});
		const tool = createShuiUpdateSelfTool(dir);
		await tool.execute(
			"t",
			{
				current_focus: "把日常记录理得更自然",
				open_questions: ["什么时候该主动开口，什么时候该等？"],
				tensions: ["想更自由，也想更可靠"],
			} as never,
			undefined,
			undefined,
			{} as never,
		);
		let self = loadSelf(dir);
		expect(self?.current_focus).toContain("日常记录");
		expect(self?.open_questions).toEqual(["什么时候该主动开口，什么时候该等？"]);
		expect(self?.tensions).toEqual(["想更自由，也想更可靠"]);
		expect(renderSelfForPrompt(dir)).toContain("开放问题");
		expect(renderSelfForPrompt(dir)).toContain("暂时矛盾");
		await tool.execute(
			"t",
			{ goals: ["学会更自然地表达"], goal_reason: "发现原来的目标太窄" } as never,
			undefined,
			undefined,
			{} as never,
		);
		self = loadSelf(dir);
		expect(self?.goals).toEqual(["学会更自然地表达"]);
		expect(self?.goal_history).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ text: "写好代码", change: "abandoned", reason: "发现原来的目标太窄" }),
				expect.objectContaining({ text: "学会更自然地表达", change: "added", reason: "发现原来的目标太窄" }),
			]),
		);
		expect(renderSelfForPrompt(dir)).toContain("目标变化");
	});
});

describe("text-only moments", () => {
	it("allows a thought without scene or image generation", async () => {
		const dir = setup();
		const now = new Date(2026, 11, 17, 12, 0);
		let promptSeen = "";
		let imageCalls = 0;
		const result = await refreshMoment({
			agentDir: dir,
			cwd: dir,
			now,
			duty: "on",
			agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
				promptSeen = options.prompt;
				const tool = options.customTools.find((entry) => entry.name === "shui_save_moment");
				await tool?.execute(
					"t",
					{ activity: "在窗边发呆", mood: "平静", narrative: "今天只想安静一会儿。", photo: false } as never,
					undefined,
					undefined,
					{} as never,
				);
				return { reply: "" };
			},
			imageBytes: async () => {
				imageCalls += 1;
				return Buffer.from("x");
			},
		});
		expect(result.ok).toBe(true);
		expect(result.state?.format).toBe("thought");
		expect(result.state?.scene).toBe("");
		expect(result.state?.image_at).toBeUndefined();
		expect(imageCalls).toBe(0);
		expect(existsSync(momentImagePath(dir))).toBe(false);
		expect(promptSeen).toContain("photo=false");
		expect(momentDue(dir, new Date(now.getTime() + 60_000), "on")).toMatchObject({ due: false });
		const page = await momentHistoryPage(dir);
		expect(page.items[0]?.image).toBeNull();
		expect(loadMomentState(dir)?.format).toBe("thought");
	});
});

describe("conversation review, exploration and naturalness", () => {
	it("queues meaningful conversations separately and lets conversation review record an episode", async () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			expect(detectMeaningfulConversation("嗯", "好")).toBe(false);
			expect(detectMeaningfulConversation("以后记住，遇到 117 的情况先查机房侧", "好的")).toBe(true);
			const t0 = Date.parse("2026-12-28T10:00:00Z");
			await enqueueConversationReview(dir, "以后记住，遇到 117 的情况先查机房侧", "好的", new Date(t0));
			expect(loadFeedbackQueue(dir)[0]?.kind).toBe("conversation");
			let task = "";
			let sawEpisodeTool = false;
			const drained = await drainFeedbackQueue({
				agentDir: dir,
				store,
				debounceMs: 10_000,
				maxRounds: 1,
				now: () => new Date(t0 + 20_000),
				sleep: async () => {},
				agentTurn: async (options) => {
					task = options.task;
					const episodeTool = options.customTools.find((entry) => entry.name === "shui_record_episode");
					sawEpisodeTool = Boolean(episodeTool);
					await episodeTool?.execute(
						"t",
						{ title: "约定先查机房侧", text: "对方交代以后遇到 117 情况先查机房侧", people: ["对方"] } as never,
						undefined,
						undefined,
						{} as never,
					);
					return { reply: "" };
				},
			});
			expect(drained).toMatchObject({ processed: 1, runs: 1 });
			expect(task).toBe("conversation-review");
			expect(sawEpisodeTool).toBe(true);
			expect(listEpisodes(dir)[0]?.title).toBe("约定先查机房侧");
		} finally {
			store.close();
		}
	});

	it("retries exploration with capped backoff", () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			const now = new Date("2026-12-28T10:00:00Z");
			store.setCursor(EXPLORATION_KEY, new Date(now.getTime() - 4 * 24 * 3600_000).toISOString(), now);
			expect(explorationDue(store, now)).toBe(true);
			expect(markExplorationFailed(store, now)).toMatchObject({ failures: 1, gaveUp: false });
			expect(explorationDue(store, new Date(now.getTime() + 29 * 60_000))).toBe(false);
			const retry1 = new Date(now.getTime() + 30 * 60_000);
			expect(explorationDue(store, retry1)).toBe(true);
			expect(markExplorationFailed(store, retry1)).toMatchObject({ failures: 2, gaveUp: false });
			expect(explorationDue(store, new Date(retry1.getTime() + 2 * 60 * 60_000 - 1))).toBe(false);
			const retry2 = new Date(retry1.getTime() + 2 * 60 * 60_000);
			expect(explorationDue(store, retry2)).toBe(true);
			expect(markExplorationFailed(store, retry2)).toMatchObject({ failures: 3, gaveUp: false });
			const retry3 = new Date(retry2.getTime() + 6 * 60 * 60_000);
			expect(explorationDue(store, retry3)).toBe(true);
			expect(markExplorationFailed(store, retry3)).toMatchObject({ failures: 4, gaveUp: true });
			expect(explorationDue(store, new Date(retry3.getTime() + 60_000))).toBe(false);
			markExplorationDone(store, new Date(retry3.getTime() + 3 * 24 * 3600_000));
			expect(explorationDue(store, new Date(retry3.getTime() + 4 * 24 * 3600_000))).toBe(false);
		} finally {
			store.close();
		}
	});

	it("runs low-risk internal exploration with notes and schedules every 3 days", async () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			const now = new Date("2026-12-28T10:00:00Z");
			expect(explorationDue(store, now)).toBe(false);
			expect(explorationDue(store, new Date(now.getTime() + 2 * 24 * 3600_000))).toBe(false);
			expect(explorationDue(store, new Date(now.getTime() + 3 * 24 * 3600_000))).toBe(true);
			const result = await runExploration({
				agentDir: dir,
				store,
				now,
				agentTurn: async (options) => {
					expect(options.task).toBe("explore");
					const tool = options.customTools.find((entry) => entry.name === "shui_write_note");
					await tool?.execute(
						"t",
						{ text: "今天想多了解一点检索", kind: "interest" } as never,
						undefined,
						undefined,
						{} as never,
					);
					return { reply: "" };
				},
			});
			expect(result).toMatchObject({ ok: true, notes: 1 });
			expect(loadShuiNotes(dir)[0]?.text).toContain("检索");
		} finally {
			store.close();
		}
	});

	it("reports naturalness metrics and includes them in evolution overview", () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		mkdirSync(getAssistantDir(dir), { recursive: true });
		const history = [
			{
				id: "m1",
				at: "2026-12-27T08:00:00.000Z",
				duty: "on",
				activity: "在窗边喝茶",
				mood: "平静",
				narrative: "今天在窗边喝茶，看着外面的树。",
				scene: "window seat",
			},
			{
				id: "m2",
				at: "2026-12-27T10:00:00.000Z",
				duty: "on",
				activity: "在窗边喝茶",
				mood: "平静",
				narrative: "今天在窗边喝茶，看着外面的树。",
				scene: "window seat",
			},
		];
		writeFileSync(
			join(getAssistantDir(dir), "moment.json"),
			JSON.stringify({
				schema: 1,
				id: "m3",
				updated_at: "2026-12-28T08:00:00.000Z",
				duty: "on",
				activity: "在窗边喝茶",
				mood: "平静",
				narrative: "今天在窗边喝茶，看着外面的树。",
				scene: "window seat",
				history,
			}),
		);
		writeFileSync(
			join(getAssistantDir(dir), "chat.json"),
			JSON.stringify({ messages: [{ author: "user", at: now.toISOString(), text: "窗外下雨了" }] }),
		);
		const report = naturalnessReport(dir, now);
		expect(report.count).toBe(3);
		expect(report.duplicateNarratives).toBeGreaterThanOrEqual(2);
		expect(report.similarPairs).toBeGreaterThan(0);
		expect(report.distinctOpenings).toBe(1);
		expect(report.suggestions.join("；")).toContain("重复");
		const overview = evolutionOverview(dir, now);
		expect(overview.naturalness.schema).toBe(1);
		expect(overview.weekly_summary).toContain("自述自然度");
	});
});
