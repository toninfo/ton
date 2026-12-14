import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSettings } from "../src/extensions/assistant/settings.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { runTick } from "../src/extensions/assistant/tick.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-tick-safety-"));
	dirs.push(dir);
	return { dir, store: AssistantStore.open(dir), settings: loadSettings(dir).settings };
}

describe("tick safety", () => {
	it("finishes the run row when a probe throws", async () => {
		const { dir, store, settings } = setup();
		try {
			await expect(
				runTick({
					agentDir: dir,
					store,
					settings,
					now: new Date("2026-12-14T04:00:00.000Z"),
					trigger: "test",
					probe: async () => {
						throw new Error("probe boom");
					},
					completer: async () => {
						throw new Error("model should not be called");
					},
				}),
			).rejects.toThrow("probe boom");
			const runs = store.runsSince(new Date(0));
			expect(runs).toHaveLength(1);
			expect(runs[0]?.finished_at).toBeTruthy();
			expect(runs[0]?.error).toContain("probe boom");
			expect(runs[0]?.exit_code).toBe(1);
		} finally {
			store.close();
		}
	});
});
