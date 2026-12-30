import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	clearPortraitRefreshFailures,
	clearPortraitStale,
	markPortraitRefreshFailed,
	portraitNeedsRefresh,
	portraitRetryBlocked,
} from "../src/extensions/assistant/portrait-flags.ts";
import { writeIdentity } from "../src/extensions/assistant/profile/identity.ts";
import { ensureSelf, getSelfPath, loadSelf, type SelfModel } from "../src/extensions/assistant/self.ts";
import { restoreSelfField, updateSelf } from "../src/extensions/assistant/self-store.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-self-store-"));
	dirs.push(dir);
	ensureSelf(dir, "我是 Shui。");
	return dir;
}

describe("self store", () => {
	it("serializes concurrent writers without losing their fields", async () => {
		const dir = setup();
		await Promise.all(
			Array.from({ length: 12 }, (_, index) =>
				updateSelf(dir, {
					owner: "mood",
					waitMs: 5000,
					mutate: (draft) => {
						draft.mood = `mood-${index}`;
						if (index % 3 === 0) draft.narrative = `story-${index}`;
					},
				}),
			),
		);
		const self = loadSelf(dir);
		expect(self).toBeDefined();
		expect(self?.revision).toBe(13);
		expect(self?.mood).toMatch(/^mood-/);
		expect(self?.narrative).toMatch(/^story-/);
	});

	it("rejects a stale revision instead of overwriting a newer value", async () => {
		const dir = setup();
		const before = loadSelf(dir) as SelfModel;
		const first = await updateSelf(dir, {
			owner: "review",
			expectedRevision: before.revision,
			mutate: (draft) => {
				draft.mood = "first";
			},
		});
		expect(first.ok).toBe(true);
		const second = await updateSelf(dir, {
			owner: "mood",
			expectedRevision: before.revision,
			mutate: (draft) => {
				draft.mood = "second";
			},
		});
		expect(second.ok).toBe(false);
		expect(second.conflict).toBe(true);
		expect(loadSelf(dir)?.mood).toBe("first");
	});

	it("keeps change history for intro, traits and values", async () => {
		const dir = setup();
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.intro = "第一版介绍";
				draft.traits = ["急性子"];
				draft.values = ["先查再答"];
			},
		});
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.intro = "第二版介绍";
				draft.traits = ["急性子", "会刹车"];
				draft.values = ["先查再答", "说清卡点"];
			},
		});
		const self = loadSelf(dir);
		expect(self?.intro_history?.map((entry) => entry.text)).toEqual(["第一版介绍", "第二版介绍"]);
		expect(self?.traits_history?.map((entry) => entry.items)).toEqual([["急性子"], ["急性子", "会刹车"]]);
		expect(self?.values_history?.map((entry) => entry.items)).toEqual([["先查再答"], ["先查再答", "说清卡点"]]);
	});

	it("restores intro, traits and values from history", async () => {
		const dir = setup();
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.intro = "第一版";
				draft.traits = ["急性子"];
				draft.values = ["先查再答"];
				draft.boundaries = ["不擅自发消息"];
				draft.goals = ["先查再答"];
			},
		});
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.intro = "第二版";
				draft.traits = ["急性子", "会刹车"];
				draft.values = ["先查再答", "说清卡点"];
				draft.boundaries = ["不擅自发消息", "先问再动"];
				draft.goals = ["先查再答", "说清卡点"];
			},
		});
		const restoredIntro = await restoreSelfField(dir, "intro");
		expect(restoredIntro.ok).toBe(true);
		expect(loadSelf(dir)?.intro).toBe("第二版");
		const firstIntro = loadSelf(dir)?.intro_history?.[0];
		expect(firstIntro).toBeDefined();
		expect((await restoreSelfField(dir, "intro", firstIntro?.at)).ok).toBe(true);
		expect(loadSelf(dir)?.intro).toBe("第一版");
		expect((await restoreSelfField(dir, "traits")).ok).toBe(true);
		expect(loadSelf(dir)?.traits).toEqual(["急性子", "会刹车"]);
		expect((await restoreSelfField(dir, "values")).ok).toBe(true);
		expect(loadSelf(dir)?.values).toEqual(["先查再答", "说清卡点"]);
		expect((await restoreSelfField(dir, "boundaries")).ok).toBe(true);
		expect(loadSelf(dir)?.boundaries).toEqual(["不擅自发消息", "先问再动"]);
		const oldGoals = loadSelf(dir)?.goals_history?.[0];
		expect(oldGoals).toBeDefined();
		expect((await restoreSelfField(dir, "goals", oldGoals?.at)).ok).toBe(true);
		expect(loadSelf(dir)?.goals).toEqual(["先查再答"]);
	});

	it("tracks and restores narrative, embodiment, current_focus, open_questions and tensions", async () => {
		const dir = setup();
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.narrative = "第一版自述";
				draft.embodiment = "第一版形象";
				draft.current_focus = "第一件琢磨的事";
				draft.open_questions = ["问题一"];
				draft.tensions = ["矛盾一"];
			},
		});
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.narrative = "第二版自述";
				draft.embodiment = "第二版形象";
				draft.current_focus = "第二件琢磨的事";
				draft.open_questions = ["问题一", "问题二"];
				draft.tensions = ["矛盾二"];
			},
		});
		const self = loadSelf(dir);
		expect(self?.narrative_history?.map((entry) => entry.text)).toEqual(["第一版自述", "第二版自述"]);
		expect(self?.embodiment_history?.map((entry) => entry.text)).toEqual(["第一版形象", "第二版形象"]);
		expect(self?.current_focus_history?.map((entry) => entry.text)).toEqual(["第一件琢磨的事", "第二件琢磨的事"]);
		expect(self?.open_questions_history?.map((entry) => entry.items)).toEqual([["问题一"], ["问题一", "问题二"]]);
		expect(self?.tensions_history?.map((entry) => entry.items)).toEqual([["矛盾一"], ["矛盾二"]]);
		const narrativeAt = self?.narrative_history?.[0]?.at;
		expect((await restoreSelfField(dir, "narrative", narrativeAt)).ok).toBe(true);
		expect(loadSelf(dir)?.narrative).toBe("第一版自述");
		const embodimentAt = self?.embodiment_history?.[0]?.at;
		expect((await restoreSelfField(dir, "embodiment", embodimentAt)).ok).toBe(true);
		expect(loadSelf(dir)?.embodiment).toBe("第一版形象");
		const focusAt = self?.current_focus_history?.[0]?.at;
		expect((await restoreSelfField(dir, "current_focus", focusAt)).ok).toBe(true);
		expect(loadSelf(dir)?.current_focus).toBe("第一件琢磨的事");
		const questionsAt = self?.open_questions_history?.[0]?.at;
		expect((await restoreSelfField(dir, "open_questions", questionsAt)).ok).toBe(true);
		expect(loadSelf(dir)?.open_questions).toEqual(["问题一"]);
		const tensionsAt = self?.tensions_history?.[0]?.at;
		expect((await restoreSelfField(dir, "tensions", tensionsAt)).ok).toBe(true);
		expect(loadSelf(dir)?.tensions).toEqual(["矛盾一"]);
	});

	it("marks the portrait stale on embodiment/identity edits and backs off failures", async () => {
		const dir = setup();
		expect(portraitNeedsRefresh(dir)).toBe(false);
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.embodiment = "最近想换短发。";
			},
		});
		expect(portraitNeedsRefresh(dir)).toBe(true);
		clearPortraitStale(dir);
		expect(portraitNeedsRefresh(dir)).toBe(false);
		writeIdentity(dir, "# Shui\n\n## 我是谁\n新身份设定。\n");
		expect(portraitNeedsRefresh(dir)).toBe(true);
		const now = new Date("2026-12-30T00:00:00Z");
		expect(markPortraitRefreshFailed(dir, "模型失败", now)).toMatchObject({ failures: 1, gaveUp: false });
		expect(portraitRetryBlocked(dir, new Date(now.getTime() + 29 * 60_000))).toBe(true);
		expect(portraitRetryBlocked(dir, new Date(now.getTime() + 30 * 60_000))).toBe(false);
		const firstRetry = new Date(now.getTime() + 30 * 60_000);
		expect(markPortraitRefreshFailed(dir, "模型失败", firstRetry)).toMatchObject({ failures: 2, gaveUp: false });
		expect(portraitRetryBlocked(dir, new Date(firstRetry.getTime() + 2 * 60 * 60_000 - 1))).toBe(true);
		const secondRetry = new Date(firstRetry.getTime() + 2 * 60 * 60_000);
		expect(markPortraitRefreshFailed(dir, "模型失败", secondRetry)).toMatchObject({ failures: 3, gaveUp: false });
		const thirdRetry = new Date(secondRetry.getTime() + 6 * 60 * 60_000);
		expect(markPortraitRefreshFailed(dir, "模型失败", thirdRetry)).toMatchObject({ failures: 0, gaveUp: true });
		expect(portraitRetryBlocked(dir, new Date(thirdRetry.getTime() + 23 * 60 * 60_000))).toBe(true);
		expect(portraitRetryBlocked(dir, new Date(thirdRetry.getTime() + 24 * 60 * 60_000))).toBe(false);
		clearPortraitRefreshFailures(dir);
	});

	it("quarantines a corrupt self file instead of overwriting it", () => {
		const dir = setup();
		writeFileSync(getSelfPath(dir), "{not json", "utf8");
		const self = ensureSelf(dir, "我是 Shui。");
		expect(self.narrative).toBe("");
		expect(readdirSync(join(dir, "assistant")).some((name) => name.startsWith("self.json.corrupt-"))).toBe(true);
	});
});
