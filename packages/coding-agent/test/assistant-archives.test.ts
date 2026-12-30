import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	archiveOverview,
	restoreAllArchiveEntries,
	restoreArchiveEntry,
} from "../src/extensions/assistant/archives.ts";
import { episodesPath, listEpisodes, recordEpisode } from "../src/extensions/assistant/episodes.ts";
import { consolidateExperience, listExperience, recordExperience } from "../src/extensions/assistant/experience.ts";
import { saveMomentState } from "../src/extensions/assistant/moment.ts";
import { drainFeedbackQueue, enqueueFeedbackReview } from "../src/extensions/assistant/shui-feedback.ts";
import { appendShuiMemory, consolidateShuiMemory, loadShuiMemory } from "../src/extensions/assistant/shui-memory.ts";
import { appendShuiNote, consolidateShuiNotes, loadShuiNotes } from "../src/extensions/assistant/shui-notes.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-archives-"));
	dirs.push(dir);
	return dir;
}

describe("assistant archives", () => {
	it("lists every archive category and restores entries", async () => {
		const dir = setup();
		const old = new Date("2026-10-01T00:00:00Z");
		const now = new Date("2026-12-30T00:00:00Z");
		appendShuiMemory(dir, { text: "旧的记忆", kind: "note", now: old });
		consolidateShuiMemory(dir, now);
		recordExperience(dir, { text: "旧的低置信经验", confidence: 0.2, now: old });
		consolidateExperience(dir, now);
		appendShuiNote(dir, { text: "旧笔记：周末想去散步", kind: "thought", now: old });
		appendShuiNote(dir, { text: "另一个旧笔记：想学做面包", kind: "thought", now: old });
		consolidateShuiNotes(dir, now);
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(
			episodesPath(dir),
			JSON.stringify({
				schema: 1,
				entries: Array.from({ length: 200 }, (_, index) => ({
					id: `ep${index}`,
					at: old.toISOString(),
					title: `旧经历${index}`,
					text: `旧的共同经历内容 ${index}`,
					source: "chat",
				})),
			}),
		);
		recordEpisode(dir, {
			title: "新共同经历",
			text: "最新的一条共同经历",
			people: ["对方"],
			source: "chat",
			now,
		});
		saveMomentState(dir, {
			schema: 1,
			updated_at: "2026-03-01T00:00:00.000Z",
			duty: "off",
			activity: "当前活动",
			mood: "平静",
			narrative: "当前自述",
			scene: "",
			history: Array.from({ length: 121 }, (_, index) => ({
				id: `m${index}`,
				at: "2026-01-01T00:00:00.000Z",
				duty: "off" as const,
				activity: `活动${index}`,
				mood: "平静",
				narrative: `自述${index}`,
				scene: "",
			})),
		});
		const store = AssistantStore.open(dir);
		try {
			await enqueueFeedbackReview(dir, "失败反馈内容", "回复", now, "m-1");
			let clock = now.getTime();
			await drainFeedbackQueue({
				agentDir: dir,
				store,
				debounceMs: 0,
				maxRounds: 5,
				retryDelaysMs: [0],
				now: () => new Date(clock),
				sleep: async (ms) => {
					clock += ms;
				},
				agentTurn: async () => {
					throw new Error("模型失败");
				},
			});
		} finally {
			store.close();
		}
		const overview = archiveOverview(dir, { limit: 10 });
		expect(overview.categories.map((category) => [category.kind, category.total])).toEqual([
			["memory", 1],
			["experience", 1],
			["notes", 2],
			["episodes", 1],
			["moments", 1],
			["feedback", 1],
		]);
		const memoryItem = overview.categories.find((category) => category.kind === "memory")?.items[0];
		expect(restoreArchiveEntry(dir, "memory", memoryItem?.id ?? "").ok).toBe(true);
		expect(loadShuiMemory(dir).some((entry) => entry.text === "旧的记忆")).toBe(true);
		const expItem = overview.categories.find((category) => category.kind === "experience")?.items[0];
		expect(restoreArchiveEntry(dir, "experience", expItem?.id ?? "").ok).toBe(true);
		expect(listExperience(dir).some((entry) => entry.text === "旧的低置信经验")).toBe(true);
		const noteItems = overview.categories.find((category) => category.kind === "notes")?.items ?? [];
		expect(restoreArchiveEntry(dir, "notes", noteItems[0]?.id ?? "").ok).toBe(true);
		expect(loadShuiNotes(dir).some((entry) => entry.id === noteItems[0]?.id)).toBe(true);
		expect(restoreAllArchiveEntries(dir, "notes")).toMatchObject({ ok: true, restored: 1 });
		expect(loadShuiNotes(dir)).toHaveLength(2);
		const episodeItem = overview.categories.find((category) => category.kind === "episodes")?.items[0];
		expect(episodeItem?.id).toBe("ep0");
		expect(restoreArchiveEntry(dir, "episodes", episodeItem?.id ?? "").ok).toBe(true);
		expect(listEpisodes(dir).some((entry) => entry.id === "ep0")).toBe(true);
		const momentItem = overview.categories.find((category) => category.kind === "moments")?.items[0];
		expect(restoreArchiveEntry(dir, "moments", momentItem?.id ?? "")).toMatchObject({
			ok: false,
			error: "这类归档不能单独恢复",
		});
		expect(archiveOverview(dir, { kind: "memory" }).categories).toMatchObject([
			{ kind: "memory", total: 0, items: [] },
		]);
	});
});
