import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

	it("quarantines a corrupt self file instead of overwriting it", () => {
		const dir = setup();
		writeFileSync(getSelfPath(dir), "{not json", "utf8");
		const self = ensureSelf(dir, "我是 Shui。");
		expect(self.narrative).toBe("");
		expect(readdirSync(join(dir, "assistant")).some((name) => name.startsWith("self.json.corrupt-"))).toBe(true);
	});
});
