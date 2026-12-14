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

	it("quarantines a corrupt self file instead of overwriting it", () => {
		const dir = setup();
		writeFileSync(getSelfPath(dir), "{not json", "utf8");
		const self = ensureSelf(dir, "我是 Shui。");
		expect(self.narrative).toBe("我是 Shui。");
		expect(readdirSync(join(dir, "assistant")).some((name) => name.startsWith("self.json.corrupt-"))).toBe(true);
	});
});
