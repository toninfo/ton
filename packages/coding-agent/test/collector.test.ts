import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCollectorProxy } from "../src/extensions/collector/proxy.ts";
import {
	mirrorSyncNote,
	readCollectorStatus,
	runCollectorDaemon,
	runCollectorOnce,
} from "../src/extensions/collector/service.ts";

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

describe("collector proxy", () => {
	it("reads the proxy automatically from the environment", () => {
		const previous = process.env.HTTPS_PROXY;
		process.env.HTTPS_PROXY = "127.0.0.1:7890";
		try {
			expect(resolveCollectorProxy()).toBe("http://127.0.0.1:7890");
		} finally {
			if (previous === undefined) delete process.env.HTTPS_PROXY;
			else process.env.HTTPS_PROXY = previous;
		}
	});
});

describe("mirror sync health note", () => {
	it("includes the first failure reason so failures are diagnosable", () => {
		const note = mirrorSyncNote({
			ok: false,
			results: [
				{
					slot: "wechat",
					direction: "push",
					ok: false,
					error: "CIFS 安全拦截：SSH 命令缺少远端 timeout\nrsync error",
				},
				{ slot: "email", direction: "pull", ok: false, error: "other" },
			],
		});
		expect(note).toBe("节点同步 失败 (2)：wechat push CIFS 安全拦截：SSH 命令缺少远端 timeout");
		expect(mirrorSyncNote({ ok: true, results: [{ slot: "wechat", direction: "push", ok: true }] })).toBe(
			"节点同步 ok (1)",
		);
	});

	it("truncates long failure reasons", () => {
		const note = mirrorSyncNote({
			ok: false,
			results: [{ slot: "git", direction: "pull", ok: false, error: "x".repeat(300) }],
		});
		expect(note.length).toBeLessThan(200);
		expect(note.endsWith("…")).toBe(true);
	});
});
