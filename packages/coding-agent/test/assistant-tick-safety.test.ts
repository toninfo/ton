import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadMomentWish } from "../src/extensions/assistant/moment.ts";
import { loadSelf, saveSelf } from "../src/extensions/assistant/self.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { loadSettings } from "../src/extensions/assistant/settings.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { runTick } from "../src/extensions/assistant/tick.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";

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

describe("tick single-flight", () => {
	it("skips when another tick holds the local lock", async () => {
		const { dir, store, settings } = setup();
		const { AssistantService } = await import("../src/extensions/assistant/service.ts");
		const { acquireNamedLock } = await import("../src/extensions/assistant/locks.ts");
		const service = new AssistantService({
			agentDir: dir,
			cwd: dir,
			mcp: {
				async call() {
					return {};
				},
				async listTools() {
					return [];
				},
				enabledServers: () => [],
				async close() {},
			},
		});
		const held = await acquireNamedLock(dir, "tick", { trigger: "test" }, 0, 60_000);
		expect(held).toBeDefined();
		try {
			const output = await service.tick("test", new Date("2026-12-14T04:00:00.000Z"));
			expect(output.exit_code).toBe(3);
			expect(output.reason).toContain("another tick");
		} finally {
			held?.release();
			await service.close();
			store.close();
			void settings;
		}
	});
});

describe("mood updates", () => {
	it("updates mood and narrative when automatic portraits are off", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-mood-off-"));
		dirs.push(dir);
		saveSelf(dir, {
			schema: 1,
			revision: 1,
			updated_at: "2026-12-01T00:00:00.000Z",
			narrative: "我是 Shui。",
			intro: "",
			mood: "平静",
			embodiment: "",
			hobbies: [],
			traits: [],
			values: [],
			boundaries: [],
			voice: [],
			limits: [],
			reflections: [],
		});
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "models.json"), JSON.stringify({ portrait: { auto: false } }));

		const service = new AssistantService({
			agentDir: dir,
			cwd: dir,
			mcp: {
				async call() {
					return {};
				},
				async listTools() {
					return [];
				},
				enabledServers: () => [],
				async close() {},
			},
			moodAgentTurn: async (options) => {
				const tool = options.customTools.find((entry) => entry.name === "shui_update_mood");
				await tool?.execute(
					"tool-1",
					{
						mood: "有点开心",
						narrative: "今天把最后一件收尾了，心里轻了一点。",
						reason: "收尾顺利",
						moment_refresh: true,
						moment_after_minutes: 30,
					} as never,
					undefined,
					undefined,
					{} as never,
				);
				return { reply: "" };
			},
		});
		try {
			const now = new Date("2026-12-14T05:00:00.000Z");
			service.store.setCursor("mood_event_id", "0", now);
			service.store.event({ now, actor: "user", action: "ack", detail: { note: "做完了" } });
			const output = await service.tick("test", now, { force: true });
			expect(output.exit_code).toBe(0);
			expect(output.model_calls).toBe(1);
			const self = loadSelf(dir);
			expect(self?.mood).toBe("有点开心");
			expect(self?.narrative).toContain("心里轻了一点");
			expect(self?.revision).toBe(2);
			expect(loadMomentWish(dir)).toMatchObject({ reason: "mood", after_minutes: 30 });
		} finally {
			await service.close();
		}
	});
});

describe("mood retries", () => {
	it("keeps mood events on failure and retries up to 3 times", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-mood-retry-"));
		dirs.push(dir);
		saveSelf(dir, {
			schema: 1,
			revision: 1,
			updated_at: "2026-12-01T00:00:00.000Z",
			narrative: "我是 Shui。",
			intro: "",
			mood: "平静",
			embodiment: "",
			hobbies: [],
			traits: [],
			values: [],
			boundaries: [],
			voice: [],
			limits: [],
			reflections: [],
		});
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "models.json"), JSON.stringify({ portrait: { auto: false } }));
		let calls = 0;
		const service = new AssistantService({
			agentDir: dir,
			cwd: dir,
			mcp: {
				async call() {
					return {};
				},
				async listTools() {
					return [];
				},
				enabledServers: () => [],
				async close() {},
			},
			moodAgentTurn: async () => {
				calls += 1;
				throw new Error("模型挂了");
			},
		});
		try {
			const now = new Date("2026-12-14T05:00:00.000Z");
			service.store.setCursor("mood_event_id", "0", now);
			service.store.event({ now, actor: "user", action: "ack", detail: { note: "做完了" } });
			await service.tick("test", now, { force: true });
			expect(calls).toBe(1);
			expect(service.store.getCursor("mood_event_id")).toBe("0");
			await service.tick("test", new Date(now.getTime() + 5 * 60_000), { force: true });
			expect(calls).toBe(1);
			await service.tick("test", new Date(now.getTime() + 15 * 60_000), { force: true });
			expect(calls).toBe(2);
			await service.tick("test", new Date(now.getTime() + 30 * 60_000), { force: true });
			expect(calls).toBe(3);
			expect(Number(service.store.getCursor("mood_event_id"))).toBeGreaterThan(0);
			await service.tick("test", new Date(now.getTime() + 45 * 60_000), { force: true });
			expect(calls).toBe(3);
		} finally {
			await service.close();
		}
	});
});

describe("store transactions", () => {
	it("rolls back item state and events together", () => {
		const { store } = setup();
		try {
			const now = new Date("2026-12-14T06:00:00.000Z");
			const candidate: Candidate = {
				id: "c1",
				server: "test",
				stream: "chat",
				itemKey: "k1",
				title: "一条测试",
				context: "",
				urgencyHint: "P1",
				observedAt: now.toISOString(),
				suggested: "none",
				payload: {},
			};
			const item = store.insertItem(candidate, now);
			const eventsBefore = store.eventsForItem(item.id).length;
			expect(() => {
				store.transaction(() => {
					store.updateItem(item.id, { why: "changed" });
					store.setState(item.id, { to: "reported", now, actor: "system" });
					throw new Error("boom");
				});
			}).toThrow("boom");
			const after = store.getItem(item.id);
			expect(after?.state).toBe("new");
			expect(after?.why).not.toBe("changed");
			expect(store.eventsForItem(item.id)).toHaveLength(eventsBefore);
		} finally {
			store.close();
		}
	});
});
