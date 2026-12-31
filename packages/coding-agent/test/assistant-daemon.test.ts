import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	assistantDaemonAlive,
	assistantDaemonLogPath,
	assistantDaemonPath,
	readAssistantDaemonStatus,
	runAssistantDaemon,
} from "../src/extensions/assistant/daemon.ts";
import { acquireNamedLock } from "../src/extensions/assistant/locks.ts";
import { momentImagePath, momentStatePath } from "../src/extensions/assistant/moment.ts";
import type { AssistantService } from "../src/extensions/assistant/service.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-daemon-"));
	dirs.push(dir);
	return dir;
}

function fakeService(dir: string, tick: (trigger: string, now: Date) => Promise<unknown>): AssistantService {
	return {
		cwd: dir,
		settings: { enabled: false },
		store: { getCursor: () => undefined, setCursor: () => {}, deleteCursor: () => {} },
		tick,
		close: async () => {},
	} as unknown as AssistantService;
}

function writeFreshMoment(dir: string, at: Date): void {
	mkdirSync(join(dir, "assistant"), { recursive: true });
	writeFileSync(
		momentStatePath(dir),
		JSON.stringify({
			schema: 1,
			updated_at: at.toISOString(),
			duty: "off",
			activity: "testing",
			mood: "calm",
			narrative: "testing the daemon",
			scene: "a quiet test runner",
			image_at: at.toISOString(),
		}),
	);
	writeFileSync(momentImagePath(dir), "fake-png");
}

function writeStatus(dir: string, updatedAt: string, running = true) {
	mkdirSync(join(dir, "assistant"), { recursive: true });
	writeFileSync(
		assistantDaemonPath(dir),
		JSON.stringify({
			pid: process.pid,
			startedAt: updatedAt,
			updatedAt,
			running,
			tickMinutes: 5,
			runs: 0,
			lastTickAt: null,
			lastExitCode: null,
			lastReason: null,
			lastError: null,
			note: "idle",
		}),
	);
}

describe("assistant daemon", () => {
	it("ticks once, writes a heartbeat and releases the lock on stop", async () => {
		const dir = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		writeFreshMoment(dir, now);
		const controller = new AbortController();
		let ticks = 0;
		const service = fakeService(dir, async (_trigger, tickNow) => {
			ticks += 1;
			return {
				finished_at: tickNow.toISOString(),
				exit_code: 0,
				reason: "没有新候选",
				degraded: [],
				decision: "silent",
			};
		});
		const status = await runAssistantDaemon(dir, dir, {
			service,
			immediate: true,
			signal: controller.signal,
			sleep: async () => {
				controller.abort();
			},
			now: () => now,
		});
		expect(ticks).toBe(1);
		expect(status.runs).toBe(1);
		expect(status.running).toBe(false);
		expect(status.lastError).toBeNull();
		expect(status.lastExitCode).toBe(0);
		const saved = readAssistantDaemonStatus(dir);
		expect(saved?.runs).toBe(1);
		expect(saved?.note).toBe("stopped");
	});

	it("retries after a failed tick sooner than the normal tick interval", async () => {
		const dir = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		writeFreshMoment(dir, now);
		const controller = new AbortController();
		const service = fakeService(dir, async (_trigger, tickNow) => ({
			finished_at: tickNow.toISOString(),
			exit_code: 2,
			reason: "模型判断失败",
			degraded: ["triage"],
			decision: "silent",
		}));
		const sleeps: number[] = [];
		await runAssistantDaemon(dir, dir, {
			service,
			immediate: true,
			signal: controller.signal,
			sleep: async (ms) => {
				sleeps.push(ms);
				if (sleeps.length >= 4) controller.abort();
			},
			now: () => now,
		});
		expect(sleeps).toEqual([60_000, 60_000, 900_000, 900_000]);
	});

	it("shortens the tick interval automatically while work agents are running", async () => {
		const dir = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		writeFreshMoment(dir, now);
		const controller = new AbortController();
		const service = fakeService(dir, async (_trigger, tickNow) => ({
			finished_at: tickNow.toISOString(),
			exit_code: 0,
			reason: "没有新候选",
			degraded: [],
			decision: "silent",
		}));
		(service.store as unknown as { listByStates: () => unknown[] }).listByStates = () => [{ id: "itm_working" }];
		const sleeps: number[] = [];
		const status = await runAssistantDaemon(dir, dir, {
			service,
			immediate: true,
			signal: controller.signal,
			sleep: async (ms) => {
				sleeps.push(ms);
				if (sleeps.length >= 2) controller.abort();
			},
			now: () => now,
		});
		expect(status.tickMinutes).toBe(5);
		expect(sleeps.slice(0, 2)).toEqual([300_000, 300_000]);
	});

	it("does not refresh moments automatically while the assistant is off duty", async () => {
		const dir = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		const controller = new AbortController();
		const service = fakeService(dir, async (_trigger, tickNow) => ({
			finished_at: tickNow.toISOString(),
			exit_code: 3,
			reason: "assistant disabled",
			degraded: [],
			decision: "silent",
		}));
		await runAssistantDaemon(dir, dir, {
			service,
			immediate: true,
			signal: controller.signal,
			sleep: async () => {
				controller.abort();
			},
			now: () => now,
		});
		expect(existsSync(momentStatePath(dir))).toBe(false);
	});

	it("reconciles the colleague support MCP server and logs starts once", async () => {
		const dir = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		writeFreshMoment(dir, now);
		const controller = new AbortController();
		const service = fakeService(dir, async (_trigger, tickNow) => ({
			finished_at: tickNow.toISOString(),
			exit_code: 0,
			reason: "没有新候选",
			degraded: [],
			decision: "silent",
		}));
		let reconciles = 0;
		await runAssistantDaemon(dir, dir, {
			service,
			immediate: true,
			signal: controller.signal,
			sleep: async () => {
				controller.abort();
			},
			now: () => now,
			supportMcp: async () => {
				reconciles += 1;
				return { state: "started", pid: 4321 };
			},
		});
		expect(reconciles).toBeGreaterThanOrEqual(1);
		const log = readFileSync(assistantDaemonLogPath(dir), "utf8");
		expect(log).toContain("support-mcp started pid=4321");
		expect(log.split("support-mcp started pid=4321").length - 1).toBe(1);
	});
});

describe("daemon single-flight", () => {
	it("does not start a second loop while another daemon holds the lock", async () => {
		const dir = setup();
		const held = await acquireNamedLock(dir, "daemon", { kind: "test" }, 0, 60_000);
		expect(held).toBeDefined();
		try {
			let ticks = 0;
			const service = fakeService(dir, async () => {
				ticks += 1;
				return {
					finished_at: new Date().toISOString(),
					exit_code: 0,
					reason: "",
					degraded: [],
					decision: "silent",
				};
			});
			const status = await runAssistantDaemon(dir, dir, { service, immediate: true });
			expect(ticks).toBe(0);
			expect(status.running).toBe(false);
			expect(status.note).toContain("another daemon");
		} finally {
			held?.release();
		}
	});
});

describe("daemon liveness", () => {
	it("treats a fresh heartbeat as alive and an old one as stale", () => {
		const dir = setup();
		writeStatus(dir, "2026-12-14T06:00:00.000Z");
		expect(assistantDaemonAlive(dir, new Date("2026-12-14T06:08:00.000Z"))).toBe(true);
		expect(assistantDaemonAlive(dir, new Date("2026-12-14T07:00:00.000Z"))).toBe(false);
		writeStatus(dir, "2026-12-14T06:00:00.000Z", false);
		expect(assistantDaemonAlive(dir, new Date("2026-12-14T06:01:00.000Z"))).toBe(false);
		writeStatus(dir, "2026-12-14T06:00:00.000Z");
		const path = assistantDaemonPath(dir);
		writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), pid: 999999999 }));
		expect(assistantDaemonAlive(dir, new Date("2026-12-14T06:01:00.000Z"))).toBe(false);
	});
});
