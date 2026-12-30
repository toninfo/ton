import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureSelf, getSelfPath, loadSelf, type SelfModel } from "../src/extensions/assistant/self.ts";
import { updateSelf } from "../src/extensions/assistant/self-store.ts";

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

	it("quarantines a corrupt self file instead of overwriting it", () => {
		const dir = setup();
		writeFileSync(getSelfPath(dir), "{not json", "utf8");
		const self = ensureSelf(dir, "我是 Shui。");
		expect(self.narrative).toBe("");
		expect(readdirSync(join(dir, "assistant")).some((name) => name.startsWith("self.json.corrupt-"))).toBe(true);
	});
});
