import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compactLessons, lessonsPath } from "../src/extensions/assistant/auto-context.ts";
import { listEpisodes, loadEpisodesArchive, recordEpisode } from "../src/extensions/assistant/episodes.ts";
import { listExperience, loadExperienceArchive, recordExperience } from "../src/extensions/assistant/experience.ts";
import {
	MEMORY_CONSOLIDATION_KEY,
	markMemoryConsolidationDone,
	markMemoryConsolidationFailed,
	memoryConsolidationDue,
	runMemoryConsolidation,
} from "../src/extensions/assistant/memory-consolidation.ts";
import type { ShuiMaintenanceTurnOptions } from "../src/extensions/assistant/shui-maintenance.ts";
import {
	appendShuiMemory,
	applyShuiMemoryConsolidation,
	loadShuiMemory,
	loadShuiMemoryArchive,
} from "../src/extensions/assistant/shui-memory.ts";
import { appendShuiNote, loadShuiNotes, loadShuiNotesArchive } from "../src/extensions/assistant/shui-notes.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-memory-consolidate-"));
	dirs.push(dir);
	return dir;
}

describe("memory and experience consolidation", () => {
	it("applies memory removals, replacements, additions and dedupe", () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		const a = appendShuiMemory(dir, { text: "用户喜欢简洁回复", kind: "preference", now });
		const b = appendShuiMemory(dir, { text: "要跟进发布事项", kind: "followup", now });
		const c = appendShuiMemory(dir, { text: "临时记录", kind: "note", now });
		const result = applyShuiMemoryConsolidation(
			dir,
			{
				remove_ids: [c.entry.id],
				replacements: [{ id: b.entry.id, kind: "followup", text: "周五前跟进发布" }],
				additions: [
					{ kind: "preference", text: "用户喜欢简洁回复" },
					{ kind: "fact", text: "新的事实" },
				],
			},
			now,
		);
		expect(result).toMatchObject({ removed: 1, replaced: 1, added: 1, total: 3 });
		const entries = loadShuiMemory(dir);
		expect(entries.find((entry) => entry.id === a.entry.id)?.text).toBe("用户喜欢简洁回复");
		expect(entries.find((entry) => entry.id === b.entry.id)?.text).toBe("周五前跟进发布");
		expect(entries.some((entry) => entry.text === "新的事实")).toBe(true);
	});

	it("compacts lessons while keeping user instructions and creates a snapshot", () => {
		const dir = setup();
		const path = lessonsPath(dir);
		mkdirSync(join(dir, "assistant"), { recursive: true });
		const lines = [
			...Array.from({ length: 8 }, (_, index) => `- 2026-12-0${index + 1} ended task ${index}`),
			"- 2026-12-01 用户叮嘱：回复要简洁",
			...Array.from({ length: 80 }, (_, index) => `- 2026-12-10 ended noise ${index}`),
		];
		writeFileSync(path, `${lines.join("\n")}\n`);
		const result = compactLessons(dir, 20, 10);
		expect(result.removed).toBeGreaterThan(0);
		const text = readFileSync(path, "utf8");
		expect(text).toContain("用户叮嘱：回复要简洁");
		expect(text).toContain("noise 79");
		expect(text).not.toContain("noise 0");
		expect(existsSync(join(dir, "self-iteration", "snapshots", "lessons"))).toBe(true);
	});

	it("runs a bounded consolidation task and applies experience edits", async () => {
		const dir = setup();
		appendShuiMemory(dir, { text: "旧记忆", kind: "note", now: new Date("2026-12-20T00:00:00Z") });
		const exp = recordExperience(dir, { text: "一次性的经验", source: "manual" });
		let seenPrompt = "";
		const result = await runMemoryConsolidation({
			agentDir: dir,
			now: new Date("2026-12-28T10:00:00Z"),
			agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
				seenPrompt = options.prompt;
				const memTool = options.customTools.find((entry) => entry.name === "shui_memory_consolidate");
				const expTool = options.customTools.find((entry) => entry.name === "shui_experience_consolidate");
				await memTool?.execute(
					"t",
					{ additions: [{ kind: "fact", text: "整理后的事实" }] } as never,
					undefined,
					undefined,
					{} as never,
				);
				await expTool?.execute(
					"t",
					{ remove_ids: [exp.id], additions: ["可复用规则"] } as never,
					undefined,
					undefined,
					{} as never,
				);
				return { reply: "" };
			},
		});
		expect(result.ok).toBe(true);
		expect(seenPrompt).toContain("长期记忆");
		expect(loadShuiMemory(dir).some((entry) => entry.text === "整理后的事实")).toBe(true);
		expect(listExperience(dir).some((entry) => entry.text === "可复用规则")).toBe(true);
		expect(listExperience(dir).some((entry) => entry.id === exp.id)).toBe(false);
	});

	it("merges near-duplicate experience and archives stale low-confidence rules before the model", async () => {
		const dir = setup();
		const old = new Date("2026-10-01T00:00:00Z");
		const now = new Date("2026-12-28T10:00:00Z");
		recordExperience(dir, {
			text: "发布前先跑测试",
			scope: { peer: "群_1" },
			source: "manual",
			confidence: 0.6,
			now: old,
		});
		recordExperience(dir, {
			text: "发布前先跑测试再提交",
			scope: { peer: "群_1" },
			source: "manual",
			confidence: 0.8,
			now: old,
		});
		const stale = recordExperience(dir, {
			text: "已经没用的低置信经验",
			source: "manual",
			confidence: 0.2,
			now: old,
		});
		let seenPrompt = "";
		const result = await runMemoryConsolidation({
			agentDir: dir,
			now,
			agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
				seenPrompt = options.prompt;
				return { reply: "" };
			},
		});
		expect(result.experience).toMatchObject({ merged: 1, archived: 1 });
		expect(listExperience(dir).map((entry) => entry.text)).toEqual(["发布前先跑测试再提交"]);
		expect(loadExperienceArchive(dir).some((entry) => entry.id === stale.id)).toBe(true);
		expect(seenPrompt).toContain("发布前先跑测试再提交");
	});

	it("merges near-duplicate long-term memory and archives stale one-off entries", async () => {
		const dir = setup();
		const old = new Date("2026-10-01T00:00:00Z");
		const now = new Date("2026-12-28T10:00:00Z");
		appendShuiMemory(dir, { text: "用户喜欢简洁回复", kind: "preference", now: old });
		appendShuiMemory(dir, {
			text: "用户喜欢简洁回复，不要废话",
			kind: "preference",
			now: new Date(old.getTime() + 1000),
		});
		const stale = appendShuiMemory(dir, { text: "一次性记录：磁盘清理", kind: "note", now: old });
		appendShuiMemory(dir, { text: "用户周五前要看报表", kind: "preference", now: old });
		let seenPrompt = "";
		const result = await runMemoryConsolidation({
			agentDir: dir,
			now,
			agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
				seenPrompt = options.prompt;
				return { reply: "" };
			},
		});
		expect(result.memory).toMatchObject({ merged: 1, archived: 1, total: 2 });
		expect(loadShuiMemory(dir).map((entry) => entry.text)).toEqual([
			"用户喜欢简洁回复，不要废话",
			"用户周五前要看报表",
		]);
		expect(loadShuiMemoryArchive(dir).some((entry) => entry.id === stale.entry.id)).toBe(true);
		expect(seenPrompt).toContain("用户喜欢简洁回复，不要废话");
		expect(seenPrompt).not.toContain("一次性记录：磁盘清理");
	});

	it("merges near-duplicate notes/episodes and archives stale one-off notes", async () => {
		const dir = setup();
		const old = new Date("2026-10-01T00:00:00Z");
		const now = new Date("2026-12-28T10:00:00Z");
		const recent = new Date("2026-12-25T00:00:00Z");
		appendShuiNote(dir, { text: "今天注意到磁盘告警", kind: "observation", now: recent });
		appendShuiNote(dir, {
			text: "今天注意到磁盘告警，自己恢复了",
			kind: "observation",
			now: new Date(recent.getTime() + 1000),
		});
		appendShuiNote(dir, { text: "一次性想法：周末去散步", kind: "thought", now: old });
		appendShuiNote(dir, { text: "长期的问题：怎么让检索更准", kind: "question", now: old });
		recordEpisode(dir, {
			title: "排查 117",
			text: "一起确认 117 从机房侧失联，最后决定等平台处理",
			people: ["对方"],
			source: "chat",
			now: old,
		});
		recordEpisode(dir, {
			title: "排查 117",
			text: "一起确认 117 从机房侧失联，最后决定等平台处理。",
			people: ["对方"],
			source: "chat",
			now: new Date(old.getTime() + 1000),
		});
		const result = await runMemoryConsolidation({
			agentDir: dir,
			now,
			agentTurn: async () => ({ reply: "" }),
		});
		expect(result.notes).toMatchObject({ merged: 1, archived: 1 });
		expect(result.episodes).toMatchObject({ merged: 1 });
		expect(loadShuiNotes(dir).map((note) => note.text)).toEqual([
			"今天注意到磁盘告警，自己恢复了",
			"长期的问题：怎么让检索更准",
		]);
		expect(loadShuiNotesArchive(dir).some((note) => note.text === "一次性想法：周末去散步")).toBe(true);
		expect(listEpisodes(dir)).toHaveLength(1);
		expect(loadEpisodesArchive(dir)).toHaveLength(1);
	});

	it("retries failed memory consolidation after 15 minutes up to 3 times", () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			const now = new Date("2026-12-28T10:00:00Z");
			store.setCursor(MEMORY_CONSOLIDATION_KEY, new Date(now.getTime() - 25 * 3600_000).toISOString(), now);
			expect(memoryConsolidationDue(store, now)).toBe(true);
			expect(markMemoryConsolidationFailed(store, now)).toEqual({ failures: 1, gaveUp: false });
			expect(memoryConsolidationDue(store, new Date(now.getTime() + 5 * 60_000))).toBe(false);
			const retryAt = new Date(now.getTime() + 15 * 60_000);
			expect(memoryConsolidationDue(store, retryAt)).toBe(true);
			expect(markMemoryConsolidationFailed(store, retryAt)).toEqual({ failures: 2, gaveUp: false });
			const secondRetryAt = new Date(retryAt.getTime() + 15 * 60_000);
			expect(memoryConsolidationDue(store, secondRetryAt)).toBe(true);
			expect(markMemoryConsolidationFailed(store, secondRetryAt)).toEqual({ failures: 3, gaveUp: true });
			expect(memoryConsolidationDue(store, new Date(secondRetryAt.getTime() + 60_000))).toBe(false);
			expect(memoryConsolidationDue(store, new Date(secondRetryAt.getTime() + 24 * 3600_000))).toBe(true);
			markMemoryConsolidationDone(store, new Date(secondRetryAt.getTime() + 24 * 3600_000));
			expect(memoryConsolidationDue(store, new Date(secondRetryAt.getTime() + 25 * 3600_000))).toBe(false);
		} finally {
			store.close();
		}
	});

	it("schedules consolidation daily after initializing the cursor", () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			const now = new Date("2026-12-28T10:00:00Z");
			expect(memoryConsolidationDue(store, now)).toBe(false);
			expect(memoryConsolidationDue(store, new Date(now.getTime() + 60_000))).toBe(false);
			expect(memoryConsolidationDue(store, new Date(now.getTime() + 25 * 3600_000))).toBe(true);
		} finally {
			store.close();
		}
	});
});
