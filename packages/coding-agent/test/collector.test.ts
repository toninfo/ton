import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCollectorStatus, runCollectorDaemon, runCollectorOnce } from "../src/extensions/collector/service.ts";

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-collector-"));
}

describe("collector daemon", () => {
	it("runs sync and ocr once with injected deps", async () => {
		const agentDir = tempAgentDir();
		const result = await runCollectorOnce(agentDir, {
			sync: async () => ({ ok: true }),
			ocr: async () => ({ note: "ocr ok", failed: 0 }),
		});
		expect(result.ok).toBe(true);
		expect(result.note).toContain("sync ok");
		expect(result.note).toContain("ocr ok");
	});

	it("marks failure when sync throws", async () => {
		const agentDir = tempAgentDir();
		const result = await runCollectorOnce(agentDir, {
			sync: async () => {
				throw new Error("boom");
			},
			ocr: async () => ({ note: "ocr ok", failed: 0 }),
		});
		expect(result.ok).toBe(false);
		expect(result.note).toContain("boom");
	});

	it("writes status and logs, then stops on abort", async () => {
		const agentDir = tempAgentDir();
		const controller = new AbortController();
		let ticks = 0;
		const status = await runCollectorDaemon(agentDir, {
			signal: controller.signal,
			deps: {
				sync: async () => ({ ok: true }),
				ocr: async () => ({ note: "ocr ok", failed: 0 }),
			},
			sleep: async () => {
				ticks += 1;
				if (ticks >= 1) controller.abort();
			},
		});
		expect(status.runs).toBe(1);
		expect(status.lastNote).toBe("stopped");
		const saved = readCollectorStatus(agentDir);
		expect(saved?.runs).toBe(1);
		expect(existsSync(join(agentDir, "collector", "daemon.log"))).toBe(true);
		expect(readFileSync(join(agentDir, "collector", "daemon.log"), "utf8")).toContain("daemon start");
	});
});
