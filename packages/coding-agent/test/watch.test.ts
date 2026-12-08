import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import { scanLogs } from "../src/extensions/watch/scan.ts";

const dirs: string[] = [];
const NOW = new Date("2026-11-30T10:00:00+08:00");

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-watch-"));
	dirs.push(dir);
	const log = join(dir, "app.log");
	writeFileSync(log, "start\n");
	const settings = defaultSettings();
	settings.logWatch = { enabled: true, paths: [log] };
	const dispatched: string[] = [];
	const dispatch = (_dir: string, signature: string) => {
		dispatched.push(signature);
		return true;
	};
	return { dir, log, settings, dispatched, dispatch };
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("watch scan", () => {
	it("reads only new error lines, dedupes by signature and respects budgets", () => {
		const { dir, log, settings, dispatched, dispatch } = setup();
		expect(scanLogs(dir, settings, NOW, true, dispatch).matched).toBe(0);
		writeFileSync(log, "start\nTraceback: boom\nsrc/app.ts:12: failed to connect\n", { flag: "a" });
		const first = scanLogs(dir, settings, NOW, true, dispatch);
		expect(first.matched).toBe(1);
		expect(first.dispatched?.signature).toBeDefined();
		expect(dispatched).toHaveLength(1);

		writeFileSync(log, "Traceback: boom\nsrc/app.ts:12: failed to connect\n", { flag: "a" });
		const duplicate = scanLogs(dir, settings, new Date(NOW.getTime() + 60_000), true, dispatch);
		expect(duplicate.skipped).toBe("duplicate signature");
		expect(dispatched).toHaveLength(1);
	});

	it("stays off when disabled", () => {
		const { dir, settings, dispatch } = setup();
		settings.logWatch.enabled = false;
		const result = scanLogs(dir, settings, NOW, true, dispatch);
		expect(result.enabled).toBe(false);
		expect(result.skipped).toBe("disabled");
	});
});
