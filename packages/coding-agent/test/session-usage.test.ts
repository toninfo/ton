import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@ton/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import {
	addLocalDays,
	clearSessionUsageCache,
	collectSessionUsage,
	localDayKey,
	parseLocalDay,
} from "../src/core/session-usage.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	assertWithinDailyCostLimit,
	assertWithinDailyLimit,
	assertWithinDailyTokenLimit,
	DailyCostLimitError,
	DailyTokenLimitError,
	DEFAULT_MODEL_DAILY_LIMITS,
	readDailyCostLimit,
	readModelUsageLimits,
	resolveModelUsageLimit,
	resolveModelUsageLimits,
} from "../src/core/usage-limits.ts";
import { defaultSettings, loadSettings, writeUsageLimits } from "../src/extensions/assistant/settings.ts";
import { createTestResourceLoader } from "./utilities.ts";

const dirs: string[] = [];

function tempAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-usage-"));
	dirs.push(dir);
	return dir;
}

beforeEach(() => {
	clearSessionUsageCache();
});

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface UsageFields {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
}

function usage(fields: UsageFields) {
	return {
		input: fields.input,
		output: fields.output,
		cacheRead: fields.cacheRead,
		cacheWrite: fields.cacheWrite,
		totalTokens: fields.totalTokens,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: fields.cost,
		},
	};
}

function assistantEntry(options: {
	id: string;
	timestamp: string;
	provider: string;
	model: string;
	usage: UsageFields;
}) {
	return {
		type: "message",
		id: options.id,
		parentId: null,
		timestamp: options.timestamp,
		message: {
			role: "assistant",
			content: [],
			api: "test",
			provider: options.provider,
			model: options.model,
			usage: usage(options.usage),
			stopReason: "stop",
			timestamp: Date.parse(options.timestamp),
		},
	};
}

function writeSession(agentDir: string, name: string, entries: unknown[]): string {
	const dir = join(agentDir, "sessions", "--workspace--");
	mkdirSync(dir, { recursive: true });
	// Interactive sessions are excluded from cost accounting; usage tests model scheduled jobs.
	const fileName = name.startsWith("schedule-") ? name : `schedule-${name}`;
	const file = join(dir, fileName);
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

const NOW = new Date(2026, 11, 6, 12, 0, 0);
const DAY1 = new Date(2026, 11, 5, 10, 0, 0);
const DAY2 = new Date(2026, 11, 6, 10, 0, 0);

describe("collectSessionUsage", () => {
	it("groups calls and cost by model and by day", () => {
		const agentDir = tempAgentDir();
		writeSession(agentDir, "day1.jsonl", [
			{ type: "session", version: 3, id: "s1", timestamp: DAY1.toISOString(), cwd: "/tmp" },
			assistantEntry({
				id: "m1",
				timestamp: DAY1.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 0, totalTokens: 160, cost: 0.01 },
			}),
		]);
		writeSession(agentDir, "day2.jsonl", [
			{ type: "session", version: 3, id: "s2", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			assistantEntry({
				id: "m2",
				timestamp: DAY2.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 220, cost: 0.02 },
			}),
			assistantEntry({
				id: "m3",
				timestamp: DAY2.toISOString(),
				provider: "anthropic",
				model: "claude-opus-4-8",
				usage: { input: 300, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 330, cost: 0.5 },
			}),
			{
				type: "usage",
				id: "u1",
				parentId: null,
				timestamp: DAY2.toISOString(),
				kind: "cache_warm",
				provider: "deepseek",
				model: "deepseek-flash",
				usage: usage({ input: 400, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 400, cost: 0.04 }),
			},
		]);

		const report = collectSessionUsage({ agentDir, from: DAY1, to: DAY2, now: NOW });
		expect(report.from).toBe("2026-12-05");
		expect(report.to).toBe("2026-12-06");
		expect(report.days).toBe(2);
		expect(report.totals).toMatchObject({ calls: 4, input: 1000, output: 60, totalTokens: 1110 });
		expect(report.totals.cost).toBeCloseTo(0.57);

		expect(report.models.map((model) => model.key)).toEqual(["deepseek/deepseek-flash", "anthropic/claude-opus-4-8"]);
		expect(report.models[0]).toMatchObject({ calls: 3, totalTokens: 780, cost: 0.07 });
		expect(report.daily.map((day) => day.date)).toEqual(["2026-12-05", "2026-12-06"]);
		expect(report.daily[1]?.totals.totalTokens).toBe(950);
		expect(report.today.date).toBe("2026-12-06");
		expect(report.today.totals.totalTokens).toBe(950);
	});

	it("ignores temp test projects", () => {
		const agentDir = tempAgentDir();
		const testDir = join(agentDir, "sessions", "--tmp-pi-test-123--");
		mkdirSync(testDir, { recursive: true });
		writeFileSync(
			join(testDir, "test.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "s2", timestamp: DAY2.toISOString(), cwd: "/tmp/pi-test" })}\n${JSON.stringify(
				assistantEntry({
					id: "m2",
					timestamp: DAY2.toISOString(),
					provider: "deepseek",
					model: "deepseek-flash",
					usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 550, cost: 0.1 },
				}),
			)}\n`,
		);
		const report = collectSessionUsage({ agentDir, from: DAY1, to: DAY2, now: NOW });
		expect(report.models).toEqual([]);
		expect(report.totals.calls).toBe(0);
	});

	it("dedupes entries copied by a session fork", () => {
		const agentDir = tempAgentDir();
		const entry = assistantEntry({
			id: "same-id",
			timestamp: DAY2.toISOString(),
			provider: "deepseek",
			model: "deepseek-flash",
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: 0.001 },
		});
		writeSession(agentDir, "original.jsonl", [
			{ type: "session", version: 3, id: "s1", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			entry,
		]);
		writeSession(agentDir, "fork.jsonl", [
			{ type: "session", version: 3, id: "s2", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			entry,
		]);

		const report = collectSessionUsage({ agentDir, from: DAY2, to: DAY2, now: NOW });
		expect(report.totals.calls).toBe(1);
		expect(report.totals.totalTokens).toBe(15);
	});

	it("counts usage records from the ledger (triage/print/external agents)", () => {
		const agentDir = tempAgentDir();
		const dir = join(agentDir, "usage");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "usage.jsonl"),
			`${JSON.stringify({
				type: "usage",
				id: "ledger-1",
				timestamp: DAY2.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: usage({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: 0.01 }),
				source: "triage",
			})}\n`,
		);

		const report = collectSessionUsage({ agentDir, from: DAY2, to: DAY2, now: NOW });
		expect(report.totals.calls).toBe(1);
		expect(report.totals.totalTokens).toBe(110);
		expect(report.today.totals.totalTokens).toBe(110);
		expect(report.today.models[0]?.key).toBe("deepseek/deepseek-flash");
	});

	it("excludes interactive sessions and work-agent ledger records from cost accounting", () => {
		const agentDir = tempAgentDir();
		// An interactive ton session (session list chat) is not scheduled usage.
		const interactiveDir = join(agentDir, "sessions", "--home-silen--");
		mkdirSync(interactiveDir, { recursive: true });
		writeFileSync(
			join(interactiveDir, "2026-12-06T02-00-00-000Z_chat-session.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "01a2chat", timestamp: DAY2.toISOString(), cwd: "/home" })}\n${JSON.stringify(
				assistantEntry({
					id: "chat-1",
					timestamp: DAY2.toISOString(),
					provider: "deepseek",
					model: "deepseek-flash",
					usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1000, cost: 0.9 },
				}),
			)}\n`,
		);
		// Scheduled sessions stay included.
		writeSession(agentDir, "2026-12-06T03-00-00-000Z_schedule-job.jsonl", [
			{ type: "session", version: 3, id: "schedule-job", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			assistantEntry({
				id: "sched-1",
				timestamp: DAY2.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 50, cost: 0.05 },
			}),
		]);
		const dir = join(agentDir, "usage");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "usage.jsonl"),
			[
				{
					type: "usage",
					id: "work-agent-1",
					timestamp: DAY2.toISOString(),
					provider: "deepseek",
					model: "deepseek-flash",
					usage: usage({ input: 5000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 6000, cost: 2.5 }),
					source: "agent",
					agent: "claude",
				},
				{
					type: "usage",
					id: "triage-1",
					timestamp: DAY2.toISOString(),
					provider: "deepseek",
					model: "deepseek-flash",
					usage: usage({ input: 200, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 220, cost: 0.02 }),
					source: "triage",
				},
				{
					type: "usage",
					id: "maint-1",
					timestamp: DAY2.toISOString(),
					provider: "deepseek",
					model: "deepseek-flash",
					usage: usage({ input: 300, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 330, cost: 0.03 }),
					source: "automation",
				},
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n") + "\n",
		);
		const report = collectSessionUsage({ agentDir, from: DAY2, to: DAY2, now: NOW });
		expect(report.totals).toMatchObject({ calls: 3, totalTokens: 600 });
		expect(report.totals.cost).toBeCloseTo(0.1);
		expect(report.models.map((model) => model.key)).toEqual(["deepseek/deepseek-flash"]);
	});

	it("computes today's usage separately when the range ends in the past", () => {
		const agentDir = tempAgentDir();
		writeSession(agentDir, "today.jsonl", [
			{ type: "session", version: 3, id: "s1", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			assistantEntry({
				id: "m1",
				timestamp: DAY2.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: 0 },
			}),
		]);

		const report = collectSessionUsage({ agentDir, from: DAY1, to: DAY1, now: NOW });
		expect(report.totals.calls).toBe(0);
		expect(report.today.totals.totalTokens).toBe(2);
	});
});

describe("calendar helpers", () => {
	it("parses strict local dates", () => {
		expect(localDayKey(parseLocalDay("2026-12-06")!)).toBe("2026-12-06");
		expect(parseLocalDay("2026-02-31")).toBeUndefined();
		expect(parseLocalDay("12/06/2026")).toBeUndefined();
		expect(localDayKey(addLocalDays(new Date(2026, 0, 31), 1))).toBe("2026-02-01");
	});
});

describe("daily token limits", () => {
	it("rejects a call at the cap and leaves other models alone", () => {
		const agentDir = tempAgentDir();
		writeSession(agentDir, "today.jsonl", [
			{ type: "session", version: 3, id: "s1", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			assistantEntry({
				id: "m1",
				timestamp: DAY2.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input: 90, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: 0 },
			}),
		]);
		mkdirSync(join(agentDir, "assistant"), { recursive: true });
		writeFileSync(
			join(agentDir, "assistant", "settings.json"),
			JSON.stringify({ ...defaultSettings(), usageLimits: { "deepseek/deepseek-flash": 100 } }),
		);
		clearSessionUsageCache();

		expect(readModelUsageLimits(agentDir)).toEqual({ "deepseek/deepseek-flash": 100 });
		expect(() => assertWithinDailyTokenLimit({ provider: "deepseek", id: "deepseek-flash" }, agentDir, NOW)).toThrow(
			DailyTokenLimitError,
		);
		expect(() => assertWithinDailyTokenLimit({ provider: "deepseek", id: "deepseek-flash" }, agentDir, NOW)).toThrow(
			/今日已用 100 tokens，达到每日上限 100/,
		);
		expect(() =>
			assertWithinDailyTokenLimit({ provider: "anthropic", id: "claude-opus-4-8" }, agentDir, NOW),
		).not.toThrow();
	});

	it("writes and reloads the record, keeping an explicit zero", () => {
		const agentDir = tempAgentDir();
		writeUsageLimits(agentDir, { "deepseek/deepseek-flash": 1_000, "anthropic/claude-opus-4-8": 0 });
		const loaded = loadSettings(agentDir).settings;
		expect(loaded.usageLimits).toEqual({
			"deepseek/deepseek-flash": 1_000,
			"anthropic/claude-opus-4-8": 0,
		});
		const raw = JSON.parse(readFileSync(join(agentDir, "assistant", "settings.json"), "utf8"));
		expect(raw.usageLimits).toEqual({
			"deepseek/deepseek-flash": 1_000,
			"anthropic/claude-opus-4-8": 0,
		});
		expect(readModelUsageLimits(agentDir)).toEqual({
			"deepseek/deepseek-flash": 1_000,
			"anthropic/claude-opus-4-8": 0,
		});
		writeUsageLimits(agentDir, {});
		expect(loadSettings(agentDir).settings.usageLimits).toEqual({});
	});

	it("reports invalid stored values instead of trusting them", () => {
		const agentDir = tempAgentDir();
		mkdirSync(join(agentDir, "assistant"), { recursive: true });
		writeFileSync(
			join(agentDir, "assistant", "settings.json"),
			JSON.stringify({
				...defaultSettings(),
				usageLimits: { "deepseek/deepseek-flash": 500, bad: -1, worse: "x" },
			}),
		);
		const loaded = loadSettings(agentDir);
		expect(loaded.settings.usageLimits).toEqual({ "deepseek/deepseek-flash": 500 });
		expect(loaded.errors).toEqual(
			expect.arrayContaining([
				"usageLimits.bad: expected a non-negative integer",
				"usageLimits.worse: expected a non-negative integer",
			]),
		);
	});
});

describe("daily cost limit", () => {
	it("blocks at the cost cap even when the token cap has room", () => {
		const agentDir = tempAgentDir();
		writeSession(agentDir, "today.jsonl", [
			{ type: "session", version: 3, id: "s1", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			assistantEntry({
				id: "m1",
				timestamp: DAY2.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: 0.5 },
			}),
		]);
		mkdirSync(join(agentDir, "assistant"), { recursive: true });
		writeFileSync(
			join(agentDir, "assistant", "settings.json"),
			JSON.stringify({
				...defaultSettings(),
				dailyCostLimit: 0.4,
				usageLimits: { "deepseek/deepseek-flash": 1_000_000 },
			}),
		);
		clearSessionUsageCache();

		expect(readDailyCostLimit(agentDir)).toBe(0.4);
		expect(() => assertWithinDailyCostLimit(agentDir, NOW)).toThrow(DailyCostLimitError);
		expect(() => assertWithinDailyLimit({ provider: "deepseek", id: "deepseek-flash" }, agentDir, NOW)).toThrow(
			/每日成本上限/,
		);
	});

	it("falls back to the token caps when the cost cap is 0", () => {
		const agentDir = tempAgentDir();
		writeSession(agentDir, "today.jsonl", [
			{ type: "session", version: 3, id: "s1", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			assistantEntry({
				id: "m1",
				timestamp: DAY2.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input: 900, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 900, cost: 0.01 },
			}),
		]);
		mkdirSync(join(agentDir, "assistant"), { recursive: true });
		writeFileSync(
			join(agentDir, "assistant", "settings.json"),
			JSON.stringify({
				...defaultSettings(),
				dailyCostLimit: 0,
				usageLimits: { "deepseek/deepseek-flash": 100 },
			}),
		);
		clearSessionUsageCache();

		expect(() => assertWithinDailyCostLimit(agentDir, NOW)).not.toThrow();
		expect(() => assertWithinDailyLimit({ provider: "deepseek", id: "deepseek-flash" }, agentDir, NOW)).toThrow(
			DailyTokenLimitError,
		);
	});
});

describe("default daily token limits", () => {
	it("resolves the 2026-12-07 defaults when settings has no entry", () => {
		expect(DEFAULT_MODEL_DAILY_LIMITS).toEqual({
			"deepseek/deepseek-flash": 509_015,
			"deepseek/deepseek-v4-pro": 62_585,
		});
		expect(resolveModelUsageLimit({}, "deepseek/deepseek-flash")).toEqual({
			key: "deepseek/deepseek-flash",
			limit: 509_015,
			source: "default",
		});
		expect(resolveModelUsageLimit({}, "deepseek/deepseek-v4-pro")?.limit).toBe(62_585);
		expect(resolveModelUsageLimit({}, "faux/faux-1")).toBeUndefined();
		expect(resolveModelUsageLimit({}, "anthropic/claude-opus-4-8")).toBeUndefined();
	});

	it("lets an explicit setting override a default", () => {
		const resolved = resolveModelUsageLimit({ "deepseek/deepseek-flash": 100 }, "deepseek/deepseek-flash");
		expect(resolved).toEqual({ key: "deepseek/deepseek-flash", limit: 100, source: "settings" });
	});

	it("treats an explicit zero as unlimited, overriding a default", () => {
		expect(resolveModelUsageLimit({ "deepseek/deepseek-flash": 0 }, "deepseek/deepseek-flash")).toBeUndefined();
		const resolved = resolveModelUsageLimits({ "deepseek/deepseek-flash": 0 });
		expect(resolved.find((entry) => entry.key === "deepseek/deepseek-flash")).toBeUndefined();
		expect(resolved.find((entry) => entry.key === "deepseek/deepseek-v4-pro")).toEqual({
			key: "deepseek/deepseek-v4-pro",
			limit: 62_585,
			source: "default",
		});
	});

	it("enforces the default cap and honors an explicit zero override", () => {
		const agentDir = tempAgentDir();
		writeSession(agentDir, "today.jsonl", [
			{ type: "session", version: 3, id: "s1", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			assistantEntry({
				id: "m1",
				timestamp: DAY2.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input: 500_000, output: 9_015, cacheRead: 0, cacheWrite: 0, totalTokens: 509_015, cost: 0 },
			}),
		]);
		clearSessionUsageCache();

		try {
			assertWithinDailyTokenLimit({ provider: "deepseek", id: "deepseek-flash" }, agentDir, NOW);
			expect.unreachable("default cap should reject the call");
		} catch (error) {
			expect(error).toBeInstanceOf(DailyTokenLimitError);
			expect(error).toMatchObject({ limit: 509_015, used: 509_015, source: "default" });
			expect((error as Error).message).toContain("（默认上限：近期日均 ×2）");
		}

		mkdirSync(join(agentDir, "assistant"), { recursive: true });
		writeFileSync(
			join(agentDir, "assistant", "settings.json"),
			JSON.stringify({ ...defaultSettings(), usageLimits: { "deepseek/deepseek-flash": 0 } }),
		);
		expect(() =>
			assertWithinDailyTokenLimit({ provider: "deepseek", id: "deepseek-flash" }, agentDir, NOW),
		).not.toThrow();
	});

	it("feeds the usage progress bar the effective (settings or default) limit", () => {
		const agentDir = tempAgentDir();
		writeSession(agentDir, "today.jsonl", [
			{ type: "session", version: 3, id: "s1", timestamp: DAY2.toISOString(), cwd: "/tmp" },
			assistantEntry({
				id: "m1",
				timestamp: DAY2.toISOString(),
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input: 250, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 300, cost: 0 },
			}),
		]);
		clearSessionUsageCache();

		const report = collectSessionUsage({ agentDir, from: DAY2, to: DAY2, now: NOW });
		const limits = resolveModelUsageLimits({ "deepseek/deepseek-v4-pro": 1_000 });
		const flash = limits.find((entry) => entry.key === "deepseek/deepseek-flash");
		const progress = {
			used: report.today.models.find((model) => model.key === "deepseek/deepseek-flash")?.totalTokens ?? 0,
			limit: flash?.limit,
			source: flash?.source,
		};
		expect(progress).toEqual({ used: 300, limit: 509_015, source: "default" });
		expect(limits.find((entry) => entry.key === "deepseek/deepseek-v4-pro")).toEqual({
			key: "deepseek/deepseek-v4-pro",
			limit: 1_000,
			source: "settings",
		});
	});
});

describe("AgentSession daily cap gate", () => {
	it("rejects a prompt before the model request is sent", async () => {
		const agentDir = tempAgentDir();
		const faux = registerFauxProvider();
		try {
			const model = faux.getModel();
			const usageKey = `${model.provider}/${model.id}`;
			const now = new Date();
			writeSession(agentDir, "today.jsonl", [
				{ type: "session", version: 3, id: "s1", timestamp: now.toISOString(), cwd: "/tmp" },
				assistantEntry({
					id: "m1",
					timestamp: now.toISOString(),
					provider: model.provider,
					model: model.id,
					usage: { input: 500, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 500, cost: 0 },
				}),
			]);
			mkdirSync(join(agentDir, "assistant"), { recursive: true });
			writeFileSync(
				join(agentDir, "assistant", "settings.json"),
				JSON.stringify({ ...defaultSettings(), usageLimits: { [usageKey]: 100 } }),
			);
			clearSessionUsageCache();

			const authStorage = AuthStorage.inMemory();
			await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
			const modelRuntime = await ModelRuntime.create({
				credentials: authStorage,
				modelsPath: null,
				allowModelNetwork: false,
			});
			modelRuntime.registerProvider(model.provider, {
				baseUrl: model.baseUrl,
				api: model.api,
				models: [
					{
						id: model.id,
						name: model.name,
						api: model.api,
						reasoning: model.reasoning,
						input: model.input,
						cost: model.cost,
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
						baseUrl: model.baseUrl,
					},
				],
			});
			faux.setResponses([fauxAssistantMessage("must not be sent")]);

			const { session } = await createAgentSession({
				cwd: agentDir,
				agentDir,
				model,
				modelRuntime,
				settingsManager: SettingsManager.inMemory(),
				sessionManager: SessionManager.inMemory(),
				resourceLoader: createTestResourceLoader(),
			});
			await session.prompt("hi");
			const last = session.messages[session.messages.length - 1];
			expect(last?.role).toBe("assistant");
			if (last?.role !== "assistant") throw new Error("expected an assistant message");
			expect(last.errorMessage).toMatch(/每日上限/);
			expect(faux.getPendingResponseCount()).toBe(1);
			session.dispose();
		} finally {
			faux.unregister();
		}
	});
});
