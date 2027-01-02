/**
 * Assistant tests: the contract source layer, Zentao parsing, tick policy, the service write-back,
 * actions and the CLI. The old suite covered the deleted `probe/` module; this one follows the
 * generic data-source contract (docs/assistant/CONTRACT.md).
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { runAction, terminalArgs } from "../src/extensions/assistant/actions.ts";
import type { CodingAgentInfo } from "../src/extensions/assistant/agents.ts";
import { getBubbleDir } from "../src/extensions/assistant/bubble-queue.ts";
import { runAssistantCommand } from "../src/extensions/assistant/cli.ts";
import { type McpCaller, McpToolError, type McpToolInfo } from "../src/extensions/assistant/mcp.ts";
import { getSettingsPath } from "../src/extensions/assistant/paths.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { defaultSettings, loadSettings } from "../src/extensions/assistant/settings.ts";
import {
	CONTRACT_TOOL,
	callResolve,
	contractSince,
	normalizeContract,
	probeContract,
	RESOLVE_TOOL,
} from "../src/extensions/assistant/sources/contract.ts";
import { checkSources, discoverSources, sourceServers } from "../src/extensions/assistant/sources/discover.ts";
import { probeKb } from "../src/extensions/assistant/sources/kb.ts";
import {
	isZentaoServer,
	parseZentaoList,
	probeZentao,
	ZENTAO_ARGS,
	type ZentaoData,
	zentaoCandidates,
} from "../src/extensions/assistant/sources/zentao.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { EXIT_DEGRADED, EXIT_OK, EXIT_SKIPPED, runTick, setPause } from "../src/extensions/assistant/tick.ts";
import { buildUserPrompt, SYSTEM_PROMPT, validateDecision } from "../src/extensions/assistant/triage.ts";
import type { Candidate, ItemRow, SourceSnapshot, TickOutput } from "../src/extensions/assistant/types.ts";
import { toView } from "../src/extensions/assistant/view.ts";
import { inQuietHours, parseDuration } from "../src/extensions/time.ts";
import {
	agentRunnerFromCompleter,
	type LegacyCompleter as Completer,
	neverAgentRunner,
} from "./assistant-agent-test-utils.ts";

// actions.ts resolves the agent working root once at import time, so pin it before that import
// runs: a developer machine may export TON_AGENT_CWD while CI only has HOME, and the launched
// wrapper embeds the value.
const AGENT_CWD = vi.hoisted(() => {
	const dir = "/tmp/ton-agent-cwd";
	process.env.TON_AGENT_CWD = dir;
	return dir;
});

const HERE = fileURLToPath(new URL(".", import.meta.url));
const fixture = (name: string): string => join(HERE, "fixtures", "assistant", name);
const NOW = new Date("2026-11-13T10:00:00+08:00");
const at = (hours: number): Date => new Date(NOW.getTime() + hours * 3_600_000);

const stores: AssistantStore[] = [];
const services: AssistantService[] = [];
const dirs: string[] = [];

beforeAll(() => {
	process.env.TZ = "Asia/Shanghai";
});

afterEach(async () => {
	for (const service of services.splice(0)) await service.close();
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempAgentDir(overrides: Record<string, unknown> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-assistant-"));
	mkdirSync(join(dir, "assistant"), { recursive: true });
	const settings = {
		...defaultSettings(),
		quietHours: { start: "00:00", end: "00:00" },
		minGapMinutes: 0,
		terminal: "xfce4-terminal",
		...overrides,
	};
	writeFileSync(getSettingsPath(dir), JSON.stringify(settings, null, 2));
	dirs.push(dir);
	return dir;
}

function itemAt(store: AssistantStore, server: string, stream: string, key: string): ItemRow {
	const item = store.findByKey(server, stream, key);
	if (!item) throw new Error(`missing item ${server}/${stream}/${key}`);
	return item;
}

function cand(itemKey: string, over: Partial<Candidate> = {}): Candidate {
	return {
		id: `c-${itemKey}`,
		server: "demo",
		stream: "chat",
		itemKey,
		title: `事项 ${itemKey}`,
		context: `上下文 ${itemKey}`,
		urgencyHint: "P2",
		observedAt: NOW.toISOString(),
		suggested: "none",
		payload: { why: `原因 ${itemKey}` },
		...over,
	};
}

function snap(server: string, candidates: readonly Candidate[], over: Partial<SourceSnapshot> = {}): SourceSnapshot {
	const streams = [...new Set(candidates.map((candidate) => candidate.stream))];
	return {
		server,
		kind: "contract",
		ok: true,
		ms: 0,
		scope: streams.map((stream) => ({ stream, complete: true, fresh: true })),
		candidates: [...candidates],
		...over,
	};
}

interface FakeMcp extends McpCaller {
	calls: { server: string; tool: string; args: Record<string, unknown> }[];
	listCalls: string[];
}

function fakeMcp(options: {
	servers?: string[];
	tools?: Record<string, McpToolInfo[]>;
	call?: (server: string, tool: string, args: Record<string, unknown>) => unknown;
}): FakeMcp {
	const calls: FakeMcp["calls"] = [];
	const listCalls: string[] = [];
	return {
		calls,
		listCalls,
		enabledServers: () => options.servers ?? [],
		async listTools(server) {
			listCalls.push(server);
			return options.tools?.[server] ?? [];
		},
		async call(server, tool, args) {
			calls.push({ server, tool, args });
			return options.call ? options.call(server, tool, args) : {};
		},
		async close() {},
	};
}

const neverCompleter: Completer = async () => {
	throw new Error("model should not be called");
};

function acceptTriage(user: string): string {
	const ids = [...user.matchAll(/"id":"(c\d+)"/g)].map((match) => match[1]);
	return JSON.stringify({
		report: true,
		reason: "值得现在处理",
		items: ids.map((id) => ({ candidate_id: id, urgency: "P1", why: "值得现在处理" })),
	});
}

function acceptTriageWithHandle(user: string, handle: string): string {
	const ids = [...user.matchAll(/"id":"(c\d+)"/g)].map((match) => match[1]);
	return JSON.stringify({
		report: true,
		reason: "值得现在处理",
		items: ids.map((id) => ({ candidate_id: id, urgency: "P1", why: "值得现在处理", handle })),
	});
}

const acceptAll: Completer = async (_system, user) => acceptTriage(user);

function tickHarness(
	options: { settings?: Record<string, unknown>; realTriage?: boolean; completer?: Completer } = {},
) {
	const agentDir = tempAgentDir(options.settings);
	const store = AssistantStore.open(agentDir);
	stores.push(store);
	const settings = loadSettings(agentDir).settings;
	const triage: Completer = options.realTriage ? (options.completer ?? neverCompleter) : neverCompleter;
	return {
		agentDir,
		store,
		settings,
		tick: (input: { now?: Date; snapshots?: SourceSnapshot[]; force?: boolean } = {}) =>
			runTick({
				agentDir,
				store,
				settings,
				now: input.now ?? NOW,
				trigger: "test",
				probe: async () => [],
				snapshots: input.snapshots ?? [],
				agentRunner: agentRunnerFromCompleter(triage),
				...(input.force === undefined ? {} : { force: input.force }),
				...(options.realTriage ? {} : { mockTriage: "accept_all" as const }),
			}),
	};
}

function newService(
	agentDir: string,
	mcp: McpCaller,
	completer: Completer,
	launch?: (command: string, args: string[]) => void,
	spawnAuto?: (itemId: string) => void,
	agents?: CodingAgentInfo[],
): AssistantService {
	const service = new AssistantService({
		agentDir,
		cwd: agentDir,
		mcp,
		agentRunner: agentRunnerFromCompleter(completer),
		...(launch ? { launch } : {}),
		...(spawnAuto ? { spawnAuto } : {}),
		...(agents ? { agents } : {}),
	});
	services.push(service);
	return service;
}

function contractResponse(items: Record<string, unknown>[]): Record<string, unknown> {
	return {
		schema: 1,
		as_of: NOW.toISOString(),
		scope: [{ stream: "chat", complete: true, fresh: true }],
		items,
	};
}

describe("time helpers", () => {
	it("treats equal start and end as no quiet hours", () => {
		expect(inQuietHours(NOW, { start: "10:00", end: "10:00" })).toBe(false);
		expect(inQuietHours(new Date("2026-11-13T23:00:00+08:00"), { start: "22:00", end: "07:00" })).toBe(true);
		expect(inQuietHours(new Date("2026-11-13T12:00:00+08:00"), { start: "22:00", end: "07:00" })).toBe(false);
	});

	it("parses durations and rejects junk", () => {
		expect(parseDuration("2h", NOW)?.getTime()).toBe(NOW.getTime() + 2 * 3_600_000);
		expect(parseDuration("30m", NOW)?.getTime()).toBe(NOW.getTime() + 30 * 60_000);
		expect(parseDuration("nonsense", NOW)).toBeUndefined();
	});
});

describe("triage normalization", () => {
	it("passes the raw thread to the triage prompt", () => {
		const candidate = {
			id: "c1",
			server: "ton-memory",
			stream: "tasks",
			title: "群消息",
			context: "[消息 2026-12-09] 国元二期 张三: 你改的哪里？",
			urgencyHint: "P2" as const,
			observedAt: NOW.toISOString(),
			payload: {
				thread: [
					{ who: "我", text: "大家看下这个接口", ts: "2026-12-09T01:00:00.000Z" },
					{ who: "张三", text: "你改的哪里？", ts: "2026-12-09T01:01:00.000Z" },
				],
			},
		};
		const prompt = buildUserPrompt([candidate], "", NOW, "群聊非 @我 不报");
		expect(prompt).toContain("Shui 的经验");
		expect(prompt).toContain("群聊非 @我 不报");
		const jsonLine = prompt.split("\n").find((line) => line.startsWith('{"id"'));
		expect(jsonLine).toBeTruthy();
		const parsed = JSON.parse(jsonLine!) as { thread?: Array<{ who: string; text: string }> };
		expect(parsed.thread).toHaveLength(2);
		expect(parsed.thread?.[1]?.text).toContain("你改的哪里");
	});

	it("keeps stored text from carrying a stale relative time", () => {
		const candidate = {
			id: "c1",
			server: "spc",
			stream: "chat",
			title: "群消息",
			context: "",
			urgencyHint: "P1" as const,
			observedAt: NOW.toISOString(),
			payload: {},
		};
		const { decision } = validateDecision(
			{
				report: true,
				reason: "有人在等",
				items: [
					{
						candidate_id: "c1",
						urgency: "P1",
						title: "刚刚的会议通知",
						why: "3 分钟前点名，用户在等",
						suggested: "draft_reply",
					},
				],
			},
			[candidate],
		);
		expect(decision.items[0].title).toBe("此前的会议通知");
		expect(decision.items[0].why).toBe("此前点名，用户在等");
	});
});

describe("contract v1", () => {
	it("normalizes items and narrows duplicated scope", () => {
		const normalized = normalizeContract(
			{
				schema: 1,
				as_of: NOW.toISOString(),
				scope: [
					{ stream: "chat", complete: true, fresh: true },
					{ stream: "chat", complete: false },
				],
				items: [
					{
						id: "w1",
						stream: "chat",
						title: "t".repeat(100),
						context: "c".repeat(600),
						observed_at: "2026-11-13T09:00:00+08:00",
						due_at: "2026-11-14T09:00:00+08:00",
						priority: "P1",
						url: "https://example.com/w1",
						refs: { path: "/a", line: 3, bad: true },
						remind: { before_hours: 0, every_hours: 2 },
						reply: {
							last_incoming_at: "2026-11-13T08:00:00+08:00",
							last_me_at: null,
							pending: [{ ts: "2026-11-13T08:00:00+08:00", text: "在吗" }],
						},
					},
				],
			},
			"spc",
			NOW,
		);
		expect(normalized.scope).toHaveLength(1);
		expect(normalized.scope[0].complete).toBe(false);
		expect(normalized.warnings).toEqual([]);
		const [item] = normalized.candidates;
		expect(item.itemKey).toBe("w1");
		expect(item.title.endsWith("…")).toBe(true);
		expect(item.context.length).toBeLessThanOrEqual(500);
		expect(item.suggested).toBe("draft_reply");
		expect(item.urgencyHint).toBe("P1");
		expect(item.payload.due_at).toBe(new Date("2026-11-14T09:00:00+08:00").toISOString());
		expect(item.payload.refs).toEqual({ path: "/a", line: 3 });
		expect(item.payload.remind).toEqual({ every_hours: 2 });
		expect(item.payload.url).toBe("https://example.com/w1");
		const reply = item.payload.reply as Record<string, unknown>;
		expect(reply.mention).toBeNull();
		expect((reply.pending as unknown[]).length).toBe(1);
	});

	it("drops invalid items and explains why", () => {
		const normalized = normalizeContract(
			{
				schema: 1,
				as_of: NOW.toISOString(),
				scope: [{ stream: "chat", complete: true, fresh: true }],
				items: [
					{ stream: "chat", title: "no id", observed_at: NOW.toISOString() },
					{ id: "u1", stream: "other", title: "undeclared", observed_at: NOW.toISOString() },
					{ id: "t1", stream: "chat", observed_at: NOW.toISOString() },
					{ id: "o1", stream: "chat", title: "bad time", observed_at: "nope" },
					"not an object",
				],
			},
			"spc",
			NOW,
		);
		expect(normalized.candidates).toHaveLength(0);
		const warnings = normalized.warnings.join("\n");
		expect(warnings).toContain("id 缺失或超过 200 字符");
		expect(warnings).toContain("未在 scope 中声明");
		expect(warnings).toContain("title 缺失");
		expect(warnings).toContain("observed_at 缺失或非法");
		expect(warnings).toContain("不是对象");
	});

	it("warns instead of throwing when scope is missing", () => {
		const normalized = normalizeContract(
			{
				schema: 1,
				as_of: NOW.toISOString(),
				items: [{ id: "a", stream: "chat", title: "x", observed_at: NOW.toISOString() }],
			},
			"spc",
			NOW,
		);
		expect(normalized.candidates).toHaveLength(0);
		expect(normalized.warnings.join("")).toContain("scope 缺失或不是数组");
	});

	it("rejects unusable responses", () => {
		expect(() => normalizeContract(null, "spc", NOW)).toThrow("响应不是 JSON 对象");
		expect(() =>
			normalizeContract({ schema: 2, as_of: NOW.toISOString(), scope: [], items: [] }, "spc", NOW),
		).toThrow("契约版本不匹配");
		expect(() => normalizeContract({ schema: 1, as_of: NOW.toISOString(), scope: [] }, "spc", NOW)).toThrow(
			"响应缺少 items 数组",
		);
		expect(() => normalizeContract({ error: "auth_error", detail: "bad token" }, "spc", NOW)).toThrow(/auth_error/);
	});

	it("calls the items tool with contract arguments and only wires resolve when asked", async () => {
		const calls: { tool: string; args: Record<string, unknown> }[] = [];
		const caller = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: CONTRACT_TOOL }, { name: RESOLVE_TOOL }] },
			call: (_server, tool, args) => {
				calls.push({ tool, args });
				return tool === CONTRACT_TOOL
					? contractResponse([{ id: "w1", stream: "chat", title: "x", observed_at: NOW.toISOString() }])
					: { schema: 1, ok: true };
			},
		});
		const withResolve = await probeContract(caller, "spc", NOW, { timeoutMs: 1000, resolve: true });
		expect(withResolve.ok).toBe(true);
		expect(withResolve.candidates).toHaveLength(1);
		expect(withResolve.resolve).toBeDefined();
		expect(calls[0].tool).toBe(CONTRACT_TOOL);
		expect(calls[0].args).toEqual({ since: contractSince(NOW), limit: 200 });

		const without = await probeContract(caller, "spc", NOW, { timeoutMs: 1000, resolve: false });
		expect(without.resolve).toBeUndefined();
	});

	it("marks auth failures and reports resolve refusals", async () => {
		const failing = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: CONTRACT_TOOL }] },
			call: () => {
				throw new McpToolError("spc", CONTRACT_TOOL, "401 unauthorized", { auth: true });
			},
		});
		const snapshot = await probeContract(failing, "spc", NOW, { timeoutMs: 1000, resolve: false });
		expect(snapshot.ok).toBe(false);
		expect(snapshot.authError).toBe(true);
		expect(snapshot.error).toContain("401");

		const refuse = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: RESOLVE_TOOL }] },
			call: () => ({ schema: 1, ok: false, reason: "not_found" }),
		});
		expect(await callResolve(refuse, "spc", "chat", "w1", "cancel")).toEqual({ ok: false, message: "not_found" });

		const accept = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: RESOLVE_TOOL }] },
			call: () => ({ schema: 1, ok: true }),
		});
		expect((await callResolve(accept, "spc", "chat", "w1", "done")).ok).toBe(true);
	});
});

describe("zentao source", () => {
	function fixtureData(): ZentaoData {
		const raw = JSON.parse(readFileSync(fixture("zentao.json"), "utf8")) as {
			bugs: unknown;
			tasks: unknown;
			todos: unknown;
		};
		return {
			bugs: parseZentaoList("bugs", raw.bugs),
			tasks: parseZentaoList("tasks", raw.tasks),
			todos: parseZentaoList("todos", raw.todos),
			stories: [],
		};
	}

	it("detects the server by tool signature and parses list shapes", () => {
		expect(isZentaoServer([{ name: "get_my_bugs" }])).toBe(true);
		expect(isZentaoServer([{ name: CONTRACT_TOOL }])).toBe(false);
		expect(parseZentaoList("bugs", { bugs: [{ id: 1 }] })).toHaveLength(1);
		expect(parseZentaoList("bugs", { data: { list: [{ id: 2 }] } })).toHaveLength(1);
		expect(() => parseZentaoList("bugs", {})).toThrow("unexpected result");
	});

	it("maps fixture rows to candidates", () => {
		const candidates = zentaoCandidates(fixtureData(), "zentao", defaultSettings(), NOW);
		const bug101 = candidates.find(
			(candidate) => String(candidate.payload.type) === "bug" && String(candidate.payload.id) === "101",
		);
		expect(bug101?.urgencyHint).toBe("P0");
		expect(bug101?.suggested).toBe("open");
		expect(typeof bug101?.payload.assignedTo).toBe("string");

		const bug103 = candidates.find(
			(candidate) => String(candidate.payload.type) === "bug" && String(candidate.payload.id) === "103",
		);
		expect(String(bug103?.payload.why)).toContain("仍未处理");
		expect(bug103?.payload.remind).toEqual({ every_hours: 72 });

		const task203 = candidates.find(
			(candidate) => String(candidate.payload.type) === "task" && String(candidate.payload.id) === "203",
		);
		expect(String(task203?.payload.why)).toContain("仍未完成");

		// A `wait` task without a deadline is still work assigned to me: it must bypass triage.
		const task204 = candidates.find(
			(candidate) => String(candidate.payload.type) === "task" && String(candidate.payload.id) === "204",
		);
		expect(task204?.direct).toBe(true);
		expect(String(task204?.payload.why)).toContain("仍未完成");
		expect(candidates.every((candidate) => candidate.direct === true)).toBe(true);
		expect(candidates.every((candidate) => candidate.title.length <= 40)).toBe(true);
	});

	it("turns an unsplit assigned story into a direct candidate", () => {
		const story = {
			list: {
				id: 1018,
				title: "引文提取：少于5个字不提取",
				status: "active",
				stage: "projected",
				pri: "2",
				assignedTo: "user",
				assignedDate: "2026-11-01 10:00:00",
				product: "30",
				module: "1158",
			},
			detail: {
				id: 1018,
				spec: "<p>服务端过滤短引文</p>",
				verify: "<p>少于5字不展示</p>",
				executions: { "339": { id: "339" } },
				tasks: [],
			},
			productName: "最闻Office终端",
		};
		const candidates = zentaoCandidates(
			{ bugs: [], tasks: [], todos: [], stories: [story] },
			"zentao",
			defaultSettings(),
			NOW,
		);
		expect(candidates).toHaveLength(1);
		const [candidate] = candidates;
		expect(candidate.stream).toBe("story");
		expect(candidate.direct).toBe(true);
		expect(candidate.payload.executionId).toBe("339");
		expect(candidate.payload.spec).toContain("服务端过滤");
		expect(candidate.payload.assignedTo).toBe("user");

		const split = { ...story, list: { ...story.list, childItem: "1 / 1" } };
		expect(
			zentaoCandidates({ bugs: [], tasks: [], todos: [], stories: [split] }, "zentao", defaultSettings(), NOW),
		).toHaveLength(0);

		// A reminder does not need an execution; only task creation did.
		const noExecution = { ...story, detail: { ...story.detail, executions: {} } };
		expect(
			zentaoCandidates({ bugs: [], tasks: [], todos: [], stories: [noExecution] }, "zentao", defaultSettings(), NOW),
		).toHaveLength(1);
	});

	it("probes all three tools and fails closed", async () => {
		const calls: { tool: string; args: Record<string, unknown> }[] = [];
		const caller = fakeMcp({
			servers: ["zentao"],
			tools: { zentao: [{ name: "get_my_bugs" }] },
			call: (_server, tool, args) => {
				calls.push({ tool, args });
				return { bugs: [], tasks: [], todos: [] };
			},
		});
		const snapshot = await probeZentao(caller, "zentao", defaultSettings(), NOW, 1000);
		expect(snapshot.ok).toBe(true);
		expect(calls.map((call) => call.tool).sort()).toEqual([
			"get_my_bugs",
			"get_my_tasks",
			"get_my_todos",
			"get_products",
		]);
		expect(calls.find((call) => call.tool === "get_my_bugs")?.args).toEqual(ZENTAO_ARGS);
		expect(calls.find((call) => call.tool === "get_my_todos")?.args).toEqual({});
		expect(snapshot.scope.map((entry) => entry.stream).sort()).toEqual(["bug", "story", "task", "todo"]);

		const failing = fakeMcp({
			servers: ["zentao"],
			tools: { zentao: [{ name: "get_my_bugs" }] },
			call: () => {
				throw new Error("boom");
			},
		});
		const bad = await probeZentao(failing, "zentao", defaultSettings(), NOW, 1000);
		expect(bad.ok).toBe(false);
		expect(bad.candidates).toHaveLength(0);
	});

	it("probes assigned stories and loads their detail", async () => {
		const caller = fakeMcp({
			servers: ["zentao"],
			tools: { zentao: [{ name: "get_my_bugs" }] },
			call: (_server, tool) => {
				if (tool === "get_my_bugs" || tool === "get_my_tasks" || tool === "get_my_todos") {
					return { bugs: [], tasks: [], todos: [] };
				}
				if (tool === "get_products") return { products: [{ id: 30, name: "最闻Office终端" }] };
				if (tool === "get_products_productID_stories") {
					return {
						stories: [
							{
								id: 1018,
								title: "引文提取",
								status: "active",
								pri: "2",
								assignedDate: "2026-11-01 10:00:00",
								assignedTo: "user",
							},
						],
					};
				}
				if (tool === "get_stories_storyID") {
					return {
						story: {
							id: 1018,
							spec: "<p>正文</p>",
							verify: "<p>验收</p>",
							executions: { "339": {} },
							tasks: [],
						},
					};
				}
				return {};
			},
		});
		const snapshot = await probeZentao(caller, "zentao", defaultSettings(), NOW, 1000);
		expect(snapshot.ok).toBe(true);
		expect(snapshot.scope.find((entry) => entry.stream === "story")?.complete).toBe(true);
		const story = snapshot.candidates.find((candidate) => candidate.stream === "story");
		expect(story?.payload.id).toBe("1018");
		expect(story?.payload.executionId).toBe("339");
	});
});

describe("ton-kb source", () => {
	it("skips when no knowledge root is configured", () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-kb-"));
		dirs.push(dir);
		const snapshot = probeKb(dir, NOW);
		expect(snapshot.ok).toBe(true);
		expect(snapshot.skipped).toBe(true);
	});

	it("ignores archive docs whose message date is older than 30 days", () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-kb-"));
		dirs.push(dir);
		const archive = mkdtempSync(join(tmpdir(), "ton-kb-archive-"));
		dirs.push(archive);
		mkdirSync(join(dir, "kb"), { recursive: true });
		writeFileSync(
			join(dir, "kb", "config.json"),
			JSON.stringify({
				roots: [{ id: "archive-wechat", path: archive, glob: ["**/*.md"], exclude: [], type: "wechat" }],
			}),
			"utf8",
		);
		const db = new DatabaseSync(join(dir, "kb", "index.sqlite"));
		db.exec("CREATE TABLE docs (path TEXT PRIMARY KEY, root_id TEXT, mtime_ms REAL, hash TEXT, title TEXT)");
		db.exec("CREATE TABLE chunks (path TEXT, seq INTEGER, text TEXT)");
		const insert = db.prepare("INSERT INTO docs(path, root_id, mtime_ms, hash, title) VALUES (?, ?, ?, ?, ?)");
		const addChunk = db.prepare("INSERT INTO chunks(path, seq, text) VALUES (?, 0, ?)");
		const mtime = NOW.getTime() - 60_000;
		const recentPath = join(archive, "group/a/text/2026-11-12.md");
		insert.run(recentPath, "archive-wechat", mtime, "h1", "2026-11-12");
		addChunk.run(recentPath, "[10:00:00] 张三: 下午把方案发你");
		insert.run(join(archive, "group/a/text/2024-01-01.md"), "archive-wechat", mtime, "h2", "2024-01-01");
		addChunk.run(join(archive, "group/a/text/2024-01-01.md"), "[10:00:00] 张三: 旧消息");
		db.close();
		const snapshot = probeKb(dir, NOW);
		expect(snapshot.candidates).toHaveLength(1);
		expect(snapshot.candidates[0]?.title).toBe("2026-11-12");
		expect(snapshot.candidates[0]?.suggested).toBe("none");
		expect(snapshot.candidates[0]?.context).toContain("下午把方案发你");
	});

	it("skips archive documents that have no indexed text yet", () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-kb-"));
		dirs.push(dir);
		const archive = mkdtempSync(join(tmpdir(), "ton-kb-empty-"));
		dirs.push(archive);
		mkdirSync(join(dir, "kb"), { recursive: true });
		writeFileSync(
			join(dir, "kb", "config.json"),
			JSON.stringify({
				roots: [{ id: "archive-wechat", path: archive, glob: ["**/*.md"], exclude: [], type: "wechat" }],
			}),
			"utf8",
		);
		const db = new DatabaseSync(join(dir, "kb", "index.sqlite"));
		db.exec("CREATE TABLE docs (path TEXT PRIMARY KEY, root_id TEXT, mtime_ms REAL, hash TEXT, title TEXT)");
		db.exec("CREATE TABLE chunks (path TEXT, seq INTEGER, text TEXT)");
		const path = join(archive, "group/a/text/2026-12-29.md");
		db.prepare("INSERT INTO docs(path, root_id, mtime_ms, hash, title) VALUES (?, ?, ?, ?, ?)").run(
			path,
			"archive-wechat",
			NOW.getTime(),
			"h",
			"2026-12-29",
		);
		db.close();
		expect(probeKb(dir, NOW).candidates).toHaveLength(0);
	});

	it("ignores memory files mirrored into the git archive", () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-kb-"));
		dirs.push(dir);
		const archive = mkdtempSync(join(tmpdir(), "ton-kb-git-"));
		dirs.push(archive);
		mkdirSync(join(dir, "kb"), { recursive: true });
		writeFileSync(
			join(dir, "kb", "config.json"),
			JSON.stringify({
				roots: [{ id: "archive-git", path: archive, glob: ["**/*.md"], exclude: [], type: "local" }],
			}),
			"utf8",
		);
		const db = new DatabaseSync(join(dir, "kb", "index.sqlite"));
		db.exec("CREATE TABLE docs (path TEXT PRIMARY KEY, root_id TEXT, mtime_ms REAL, hash TEXT, title TEXT)");
		const insert = db.prepare("INSERT INTO docs(path, root_id, mtime_ms, hash, title) VALUES (?, ?, ?, ?, ?)");
		insert.run(
			join(archive, "note/memory/cancelled/2026-12-04__T__abc.md"),
			"archive-git",
			NOW.getTime(),
			"h",
			"old",
		);
		db.close();
		expect(probeKb(dir, NOW).candidates).toHaveLength(0);
	});

	it("parses colleague email sender, body and request metadata", () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-kb-"));
		dirs.push(dir);
		const archive = mkdtempSync(join(tmpdir(), "ton-kb-mail-"));
		dirs.push(archive);
		mkdirSync(join(dir, "kb"), { recursive: true });
		writeFileSync(
			join(dir, "kb", "config.json"),
			JSON.stringify({
				roots: [{ id: "archive-email", path: archive, glob: ["**/*.md"], exclude: [], type: "email" }],
			}),
			"utf8",
		);
		writeFileSync(
			join(dir, "kb", "collectors.json"),
			JSON.stringify({ email: [{ user: "me@example.internal" }] }),
			"utf8",
		);
		const db = new DatabaseSync(join(dir, "kb", "index.sqlite"));
		db.exec("CREATE TABLE docs (path TEXT PRIMARY KEY, root_id TEXT, mtime_ms REAL, hash TEXT, title TEXT)");
		db.exec("CREATE TABLE chunks (path TEXT, seq INTEGER, text TEXT)");
		const path = join(archive, "dingtalk/INBOX/mail-test.md");
		const snippet = [
			"---",
			'subject: "测试邮件：需要确认配置"',
			'from: "colleague@example.internal"',
			'to: "me@example.internal"',
			'date: "2026-12-24T07:53:44.000Z"',
			"---",
			"",
			"高老师，你好：",
			"你好，我在测试系统里遇到一个问题，需要确认配置。",
			"麻烦帮忙确认一下，谢谢！",
		].join("\n");
		db.prepare("INSERT INTO docs(path, root_id, mtime_ms, hash, title) VALUES (?, ?, ?, ?, ?)").run(
			path,
			"archive-email",
			NOW.getTime(),
			"h1",
			"测试邮件：需要确认配置",
		);
		db.prepare("INSERT INTO chunks(path, seq, text) VALUES (?, 0, ?)").run(path, snippet);
		const promoPath = join(archive, "gmail/INBOX/promo.md");
		db.prepare("INSERT INTO docs(path, root_id, mtime_ms, hash, title) VALUES (?, ?, ?, ?, ?)").run(
			promoPath,
			"archive-email",
			NOW.getTime() - 1000,
			"h2",
			"Teamily AI newsletter",
		);
		db.prepare("INSERT INTO chunks(path, seq, text) VALUES (?, 0, ?)").run(
			promoPath,
			'---\nsubject: "Agentic Email"\nfrom: "Teamily AI" <notify@mail.teamily.ai>\n---\n\nUnlock new features today',
		);
		db.close();
		const snapshot = probeKb(dir, NOW);
		const email = snapshot.candidates.find(
			(candidate) => candidate.stream === "email" && candidate.title.includes("测试邮件"),
		);
		expect(email).toBeTruthy();
		expect(email?.title).toBe("测试邮件：需要确认配置");
		expect(email?.urgencyHint).toBe("P2");
		expect(email?.suggested).toBe("draft_reply");
		expect(email?.payload.email).toMatchObject({
			fromEmail: "colleague@example.internal",
			human: true,
			internal: true,
			request: true,
			protected: true,
		});
		expect(email?.payload.doc).toMatchObject({ from: "colleague@example.internal", automated: false });
		expect(email?.context).toContain("麻烦帮忙确认");
		const promo = snapshot.candidates.find((candidate) => candidate.title === "Agentic Email");
		expect(promo?.payload.email).toMatchObject({ human: false, automated: true, protected: false });
		expect(promo?.urgencyHint).toBe("P3");
	});

	it("leaves GitHub Actions failure mail to the mail source", () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-kb-"));
		dirs.push(dir);
		const archive = mkdtempSync(join(tmpdir(), "ton-kb-mail-"));
		dirs.push(archive);
		mkdirSync(join(dir, "kb"), { recursive: true });
		writeFileSync(
			join(dir, "kb", "config.json"),
			JSON.stringify({
				roots: [{ id: "archive-email", path: archive, glob: ["**/*.md"], exclude: [], type: "email" }],
			}),
			"utf8",
		);
		const db = new DatabaseSync(join(dir, "kb", "index.sqlite"));
		db.exec("CREATE TABLE docs (path TEXT PRIMARY KEY, root_id TEXT, mtime_ms REAL, hash TEXT, title TEXT)");
		const insert = db.prepare("INSERT INTO docs(path, root_id, mtime_ms, hash, title) VALUES (?, ?, ?, ?, ?)");
		insert.run(
			join(archive, "[toninfo_ton] Run failed_ CI - main (3d87c78)-abc.md"),
			"archive-email",
			NOW.getTime(),
			"h1",
			"[toninfo_ton] Run failed_ CI - main (3d87c78)-abc",
		);
		insert.run(join(archive, "普通邮件.md"), "archive-email", NOW.getTime(), "h2", "普通邮件");
		db.close();
		const snapshot = probeKb(dir, NOW);
		expect(snapshot.candidates.filter((candidate) => candidate.stream === "email")).toHaveLength(1);
	});
});

describe("source discovery", () => {
	it("finds contract and Zentao servers, caches by mcp.json mtime, and re-lists on demand", async () => {
		const dir = tempAgentDir();
		const mcp = fakeMcp({
			servers: ["a-zentao", "spc", "b-zentao"],
			tools: {
				"a-zentao": [{ name: "get_my_bugs" }],
				"b-zentao": [{ name: "get_my_bugs" }],
				spc: [{ name: CONTRACT_TOOL }, { name: RESOLVE_TOOL }],
			},
		});
		const first = await discoverSources(dir, mcp, 1000);
		expect(
			sourceServers(first)
				.map((server) => server.name)
				.sort(),
		).toEqual(["a-zentao", "spc"]);
		expect([...mcp.listCalls].sort()).toEqual(["a-zentao", "b-zentao", "spc"]);

		const second = await discoverSources(dir, mcp, 1000);
		expect(sourceServers(second)).toHaveLength(2);
		expect(mcp.listCalls).toHaveLength(3);

		const fresh = await discoverSources(dir, mcp, 1000, { fresh: true });
		expect(sourceServers(fresh)).toHaveLength(2);
		expect(mcp.listCalls).toHaveLength(6);
	});

	it("checks a contract source for the CLI", async () => {
		const dir = tempAgentDir();
		const mcp = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: CONTRACT_TOOL }] },
			call: () => contractResponse([{ id: "w1", stream: "chat", title: "x", observed_at: NOW.toISOString() }]),
		});
		const result = await checkSources(dir, mcp, loadSettings(dir).settings, NOW, 1000);
		expect(result.failed).toHaveLength(0);
		expect(result.checks).toHaveLength(1);
		expect(result.checks[0]).toMatchObject({ server: "spc", kind: "contract", ok: true, items: 1 });
	});
});

describe("tick policy", () => {
	it("stays silent without candidates", async () => {
		const harness = tickHarness();
		const output = await harness.tick();
		expect(output.decision).toBe("silent");
		expect(output.reason).toBe("没有新候选");
		expect(output.exit_code).toBe(EXIT_OK);
	});

	it("reports a new candidate once", async () => {
		const harness = tickHarness();
		const output = await harness.tick({ snapshots: [snap("demo", [cand("a")])] });
		expect(output.decision).toBe("report");
		expect(output.batch?.items).toHaveLength(1);
		expect(output.reason).toBe("mock：1 条全部上报");
		expect(output.model_calls).toBe(0);
		expect(output.pending).toBe(1);
		const item = itemAt(harness.store, "demo", "chat", "a");
		expect(item.state).toBe("reported");
		expect(item.why).toBe("原因 a");
		expect(item.notified_at).not.toBeNull();
		const notified = (): number =>
			harness.store.eventsForItem(item.id).filter((event) => event.action === "notified").length;
		expect(notified()).toBe(1);
		const again = await harness.tick({ snapshots: [snap("demo", [cand("a")])], now: at(1 / 60) });
		expect(again.batch).toBeNull();
		expect(notified()).toBe(1);
	});

	it("delivers notify items once while normal items still repeat after cooldown", async () => {
		const notifyHarness = tickHarness();
		const notice = notifyHarness.store.insertItem(
			cand("notice", {
				server: "ton",
				stream: "notify",
				payload: {
					why: "夜间迭代完成",
					body: "夜间迭代完成",
					source: "self-iteration",
					kind: "notice",
					ref: "abc1234",
				},
			}),
			NOW,
		);
		notifyHarness.store.setState(notice.id, { to: "reported", now: NOW, actor: "system", reason: "notify" });
		const first = await notifyHarness.tick();
		expect(first.batch?.items.map((item) => item.id)).toEqual([notice.id]);
		expect(notifyHarness.store.getItem(notice.id)?.notified_at).not.toBeNull();
		const immediate = await notifyHarness.tick({ now: at(1 / 60) });
		expect(immediate.batch).toBeNull();
		const afterCooldown = await notifyHarness.tick({ now: at(25), force: true });
		expect(afterCooldown.batch).toBeNull();

		const normalHarness = tickHarness();
		const normal = normalHarness.store.insertItem(cand("normal"), NOW);
		normalHarness.store.setState(normal.id, { to: "reported", now: NOW, actor: "system", reason: "triage" });
		expect((await normalHarness.tick()).batch?.items.map((item) => item.id)).toEqual([normal.id]);
		expect((await normalHarness.tick({ now: at(25) })).batch?.items.map((item) => item.id)).toEqual([normal.id]);
	});

	it("does not repeat a notify item already delivered through --bubble", async () => {
		const harness = tickHarness();
		const notice = harness.store.insertItem(
			cand("bubbled", {
				server: "ton",
				stream: "notify",
				payload: { why: "已即时弹出", body: "已即时弹出", source: "auto", kind: "progress", ref: "itm_task" },
			}),
			NOW,
		);
		harness.store.setState(notice.id, { to: "reported", now: NOW, actor: "system", reason: "notify" });
		harness.store.updateItem(notice.id, { notified_at: NOW.toISOString() });
		expect((await harness.tick({ now: at(1 / 60) })).batch).toBeNull();
		expect((await harness.tick({ now: at(25) })).batch).toBeNull();
	});

	it("treats dailyCap 0 as unlimited", async () => {
		const harness = tickHarness({ settings: { dailyCap: 1, minGapMinutes: 0 } });
		await harness.tick({ snapshots: [snap("demo", [cand("a")])] });
		const blocked = await harness.tick({ snapshots: [snap("demo", [cand("b")])], now: at(1 / 60) });
		expect(blocked.batch).toBeNull();
		expect(blocked.reason).toContain("今日提醒已达上限 1");
		harness.settings.dailyCap = 0;
		const uncapped = await harness.tick({ snapshots: [snap("demo", [cand("c")])], now: at(2 / 60) });
		expect(uncapped.batch?.items).toHaveLength(1);
		expect(uncapped.reason).toContain("1 条全部上报");
	});

	it("closes items missing from a complete and fresh snapshot", async () => {
		const harness = tickHarness();
		await harness.tick({ snapshots: [snap("demo", [cand("a")])] });
		const item = itemAt(harness.store, "demo", "chat", "a");
		await harness.tick({
			snapshots: [snap("demo", [], { scope: [{ stream: "chat", complete: true, fresh: true }] })],
			now: at(1),
		});
		expect(harness.store.getItem(item.id)?.state).toBe("done");
		expect(harness.store.getItem(item.id)?.close_reason).toBe("resolved");
	});

	it("keeps items open when a snapshot is failed, incomplete or stale", async () => {
		const broken: Partial<SourceSnapshot>[] = [
			{ ok: false },
			{ scope: [{ stream: "chat", complete: false, fresh: true }] },
			{ scope: [{ stream: "chat", complete: true, fresh: false }] },
		];
		for (const over of broken) {
			const harness = tickHarness();
			await harness.tick({ snapshots: [snap("demo", [cand("a")])] });
			const item = itemAt(harness.store, "demo", "chat", "a");
			await harness.tick({ snapshots: [snap("demo", [], over)], now: at(1) });
			expect(harness.store.getItem(item.id)?.state).toBe("reported");
		}
	});

	it("honors pause and the disabled switch", async () => {
		const harness = tickHarness();
		setPause(harness.store, at(2), NOW);
		const paused = await harness.tick();
		expect(paused.exit_code).toBe(EXIT_SKIPPED);
		expect(paused.reason).toContain("paused until");
		setPause(harness.store, undefined, NOW);
		expect((await harness.tick()).exit_code).toBe(EXIT_OK);

		const off = tickHarness({ settings: { enabled: false } });
		const disabled = await off.tick();
		expect(disabled.exit_code).toBe(EXIT_SKIPPED);
		expect(disabled.reason).toBe("assistant disabled");
		expect((await off.tick({ force: true })).reason).toBe("没有新候选");
	});

	it("never interrupts during quiet hours unless P0", async () => {
		const quiet = { quietHours: { start: "09:00", end: "18:00" } };
		const harness = tickHarness({ settings: quiet });
		const output = await harness.tick({ snapshots: [snap("demo", [cand("q")])] });
		expect(output.batch).toBeNull();
		expect(output.exit_code).toBe(EXIT_SKIPPED);
		expect(output.reason).toBe("静默时段，候选已入库");
		expect(itemAt(harness.store, "demo", "chat", "q").state).toBe("new");

		const urgent = tickHarness({ settings: quiet });
		const p0 = await urgent.tick({ snapshots: [snap("demo", [cand("q0", { urgencyHint: "P0" })])] });
		expect(p0.batch?.items).toHaveLength(1);
		expect(p0.exit_code).toBe(EXIT_OK);
	});

	it("falls back to raw text when the judge fails", async () => {
		const harness = tickHarness({
			realTriage: true,
			completer: async () => {
				throw new Error("boom");
			},
		});
		const output = await harness.tick({
			snapshots: [snap("demo", [cand("f1", { urgencyHint: "P1" }), cand("f2")])],
		});
		expect(output.exit_code).toBe(EXIT_DEGRADED);
		expect(output.reason).toBe("模型判断失败，紧急事项按原文展示");
		const f1 = itemAt(harness.store, "demo", "chat", "f1");
		expect(f1.state).toBe("reported");
		expect(f1.why).toBe("模型判断失败，原文展示");
		expect(itemAt(harness.store, "demo", "chat", "f2").state).toBe("new");
	});

	it("expires time-boxed items and writes the cancel back", async () => {
		const writes: { stream: string; id: string; action: string }[] = [];
		const harness = tickHarness();
		const expired = cand("e", {
			payload: { why: "到期", expires_at: new Date(NOW.getTime() - 60_000).toISOString() },
		});
		await harness.tick({
			snapshots: [
				snap("demo", [expired], {
					resolve: {
						write: async (stream, id, action) => {
							writes.push({ stream, id, action });
							return { ok: false, message: "not_found" };
						},
					},
				}),
			],
		});
		const item = itemAt(harness.store, "demo", "chat", "e");
		expect(item.state).toBe("expired");
		expect(item.close_reason).toBe("expires_at");
		expect(writes).toEqual([{ stream: "chat", id: "e", action: "cancel" }]);
	});

	it("returns muted items to the inbox when the mute expires", async () => {
		const harness = tickHarness();
		await harness.tick({ snapshots: [snap("demo", [cand("m")])] });
		const item = itemAt(harness.store, "demo", "chat", "m");
		harness.store.setState(item.id, { to: "muted", now: NOW, actor: "user", until: at(72) });
		await harness.tick({ snapshots: [snap("demo", [cand("m")])], now: at(1) });
		expect(
			harness.store.listByKey("demo", "chat", "m", ["new", "reported", "working", "later", "muted"]),
		).toHaveLength(1);
		await harness.tick({ snapshots: [snap("demo", [cand("m")])], now: at(73) });
		expect(harness.store.getItem(item.id)?.state).toBe("reported");
	});
});

describe("assistant service", () => {
	it("writes acks back to the source", async () => {
		const agentDir = tempAgentDir();
		let round = 1;
		const mcp = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: CONTRACT_TOOL }, { name: RESOLVE_TOOL }] },
			call: (_server, tool) =>
				tool === CONTRACT_TOOL
					? contractResponse([
							{
								id: `w${round}`,
								stream: "chat",
								title: "王老师：周五家长会",
								observed_at: NOW.toISOString(),
							},
						])
					: { schema: 1, ok: true },
		});
		const service = newService(agentDir, mcp, acceptAll);
		const first = await service.tick("test", NOW);
		expect(first.batch?.items).toHaveLength(1);
		const w1 = itemAt(service.store, "spc", "chat", "w1");
		const done = await service.ack(w1.id, { state: "done", actor: "user", now: at(1 / 60) });
		expect(done.note).toBe("已回写来源");
		expect(mcp.calls.find((call) => call.tool === RESOLVE_TOOL)?.args).toEqual({
			stream: "chat",
			id: "w1",
			action: "done",
		});

		round = 2;
		await service.tick("test", at(2 / 60));
		const w2 = itemAt(service.store, "spc", "chat", "w2");
		const cancelled = await service.ack(w2.id, {
			state: "done",
			reason: "not_mine",
			actor: "user",
			now: at(3 / 60),
		});
		expect(cancelled.note).toBe("已通知来源取消");
		expect(mcp.calls.filter((call) => call.tool === RESOLVE_TOOL).map((call) => call.args.action)).toEqual([
			"done",
			"cancel",
		]);
	});

	it("batch-acks done items and writes each back to the source", async () => {
		const agentDir = tempAgentDir();
		const mcp = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: CONTRACT_TOOL }, { name: RESOLVE_TOOL }] },
			call: (_server, tool) =>
				tool === CONTRACT_TOOL
					? contractResponse([
							{ id: "w1", stream: "chat", title: "王老师：周五家长会", observed_at: NOW.toISOString() },
							{ id: "w2", stream: "chat", title: "李老师：作业签字", observed_at: NOW.toISOString() },
						])
					: { schema: 1, ok: true },
		});
		const service = newService(agentDir, mcp, acceptAll);
		const first = await service.tick("test", NOW);
		expect(first.batch?.items).toHaveLength(2);
		const ids = ["w1", "w2"].map((key) => itemAt(service.store, "spc", "chat", key).id);
		const result = await service.ackMany([...ids, ids[0], "missing-item"], {
			state: "done",
			actor: "user",
			now: at(1 / 60),
		});
		expect(result.acked.map((item) => item.id).sort()).toEqual([...ids].sort());
		expect(result.skipped.map((row) => row.reason).sort()).toEqual(["duplicate", "unknown"]);
		expect(result.notes).toEqual(["已回写来源"]);
		expect(mcp.calls.filter((call) => call.tool === RESOLVE_TOOL)).toHaveLength(2);
		const stale = await service.ackMany([ids[0]], {
			state: "working",
			actor: "user",
			now: at(2 / 60),
		});
		expect(stale.acked).toHaveLength(0);
		expect(stale.skipped).toEqual([{ id: ids[0], reason: "closed" }]);
		expect(service.store.getItem(ids[0])?.state).toBe("done");
	});

	it("refuses to reopen a waiting item as working", async () => {
		const agentDir = tempAgentDir();
		const service = newService(agentDir, fakeMcp({ servers: [] }), acceptAll);
		const item = service.store.insertItem(cand("waiting"), NOW);
		service.store.updateItem(item.id, { needs_approval: 1 });
		const result = await service.ackMany([item.id], {
			state: "working",
			actor: "user",
			now: at(1 / 60),
		});
		expect(result.acked).toHaveLength(0);
		expect(result.skipped).toEqual([{ id: item.id, reason: "waiting" }]);
		expect(service.store.getItem(item.id)?.needs_approval).toBe(1);
	});

	it("dispatches Zentao items to the coding agent exactly once", async () => {
		const agentDir = tempAgentDir();
		const mcp = fakeMcp({
			servers: ["zentao"],
			tools: { zentao: [{ name: "get_my_bugs" }, { name: "get_my_tasks" }, { name: "get_my_todos" }] },
			call: (_server, tool) => {
				if (tool === "get_my_bugs") {
					return {
						bugs: [
							{
								id: 101,
								title: "登录报错",
								status: "active",
								pri: 1,
								openedDate: "2026-11-10 09:00:00",
								assignedDate: "2026-11-10 09:00:00",
							},
						],
					};
				}
				if (tool === "get_my_tasks") return { tasks: [] };
				return { todos: [] };
			},
		});
		const launches: { command: string; args: string[] }[] = [];
		// Pin the registry: the launch branch checks availability, and CI has no coding agent installed.
		const claude: CodingAgentInfo = {
			id: "claude",
			label: "Claude Code",
			binary: "claude",
			available: true,
			version: "test",
			path: "/test/bin/claude",
		};
		const service = newService(
			agentDir,
			mcp,
			acceptAll,
			(command, args) => launches.push({ command, args }),
			undefined,
			[claude],
		);
		await service.tick("test", NOW);
		expect(launches).toHaveLength(1);
		const [launched] = launches;
		expect(launched.command).toBe("xfce4-terminal");
		expect(launched.args.slice(0, 3)).toEqual(["-x", "bash", "-lc"]);
		const guardShell = join(agentDir, "assistant", "guards", "shell", "bash");
		expect(launched.args[3]).toContain(`export SHELL='${guardShell}'; `);
		expect(launched.args[3]).toContain(`trap '' HUP INT TERM; cd '${AGENT_CWD}' || exit 1; `);
		expect(launched.args[4]).toBe("claude");
		expect(launched.args).toContain(join(agentDir, "assistant", "guards", "claude-settings.json"));
		expect(launched.args.slice(5, 8)).toEqual(["-p", "--permission-mode", "auto"]);
		const allowed = String(launched.args.find((arg) => arg.startsWith("--allowedTools=")));
		expect(allowed).toContain("mcp__zentao__put_bugs_bugID_resolve");
		expect(allowed).toContain("mcp__zentao__put_tasks_taskID_finish");
		expect(allowed).not.toContain("delete_");
		expect(launched.args.at(-1)).toContain("Bug #101");
		expect(service.store.listByStates(["working"])).toHaveLength(1);

		await service.tick("test", at(1 / 60));
		expect(launches).toHaveLength(1);
	});

	it("reports a new wait task directly instead of letting triage drop it", async () => {
		// Keep autoHandle out of this test: here we only care that triage never sees the task.
		const agentDir = tempAgentDir({ autoHandle: false });
		const mcp = fakeMcp({
			servers: ["zentao"],
			tools: { zentao: [{ name: "get_my_bugs" }, { name: "get_my_tasks" }, { name: "get_my_todos" }] },
			call: (_server, tool) => {
				if (tool === "get_my_bugs") return { bugs: [] };
				if (tool === "get_my_tasks") {
					return {
						tasks: [
							{
								id: 4296,
								name: "改标题",
								status: "wait",
								pri: 3,
								assignedDate: "2026-11-13 09:00:00",
							},
						],
					};
				}
				return { todos: [] };
			},
		});
		// neverCompleter throws: reaching triage at all would fail this run.
		const service = newService(agentDir, mcp, neverCompleter);
		const result = await service.tick("test", NOW);
		const item = itemAt(service.store, "zentao", "task", "4296");
		expect(item.state).toBe("reported");
		expect(item.why).toContain("仍未完成");
		expect(result.batch?.items.map((view) => view.id)).toContain(item.id);
	});

	it("auto-handles a contract item triage marks as agent", async () => {
		const agentDir = tempAgentDir();
		const mcp = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: CONTRACT_TOOL }] },
			call: () =>
				contractResponse([
					{
						id: "x1",
						stream: "chat",
						title: "准备发布说明",
						observed_at: NOW.toISOString(),
						doc: { from: "me", automated: false },
					},
				]),
		});
		const completer: Completer = async (_system, user) => acceptTriageWithHandle(user, "agent");
		const spawned: string[] = [];
		const service = newService(agentDir, mcp, completer, undefined, (id) => spawned.push(id));
		await service.tick("test", NOW);
		const item = itemAt(service.store, "spc", "chat", "x1");
		expect(item.auto_kind).toBe("agent");
		expect(item.state).toBe("working");
		expect(spawned).toEqual([item.id]);
	});

	it("auto-drafts a reply and reuses it on demand", async () => {
		const agentDir = tempAgentDir();
		const reply = { last_incoming_at: NOW.toISOString(), sender: "王老师", text: "周五家长会能来吗" };
		const mcp = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: CONTRACT_TOOL }] },
			call: () =>
				contractResponse([
					{
						id: "w1",
						stream: "chat",
						title: "王老师：周五家长会能来吗",
						observed_at: NOW.toISOString(),
						reply: { last_incoming_at: NOW.toISOString(), sender: "王老师", text: "周五家长会能来吗" },
					},
				]),
		});
		const completer: Completer = async (system, user) =>
			system.includes("你替用户起草") ? "“好的，我周五到会。”" : acceptTriage(user);
		const service = newService(agentDir, mcp, completer);
		await service.tick("test", NOW);
		const item = itemAt(service.store, "spc", "chat", "w1");
		expect(item.state).toBe("reported");
		expect(item.suggested).toBe("draft_reply");
		expect(reply.text).toBe("周五家长会能来吗");
		const auto = service.store.eventsForItem(item.id).filter((event) => event.action === "auto_handle");
		expect(auto.length).toBeGreaterThanOrEqual(1);

		const act = await service.act(item.id, undefined, at(1 / 60));
		expect(act.result).toBe("draft");
		expect(act.message).toBe("草稿已备好（自动生成）");
		expect(act.text).toBe("好的，我周五到会。");
	});
});

describe("actions", () => {
	it("maps terminal arguments", () => {
		expect(terminalArgs("gnome-terminal", ["bash"])).toEqual(["--", "bash"]);
		expect(terminalArgs("xfce4-terminal", ["bash"])).toEqual(["-x", "bash"]);
		expect(terminalArgs("xterm", ["bash"])).toEqual(["-e", "bash"]);
	});

	it("refuses Zentao actions on contract items", async () => {
		const harness = tickHarness();
		await harness.tick({ snapshots: [snap("demo", [cand("plain")])] });
		const item = itemAt(harness.store, "demo", "chat", "plain");
		const result = await runAction(item, "open_zentao", {
			store: harness.store,
			settings: harness.settings,
			now: NOW,
			agentRunner: neverAgentRunner(),
		});
		expect(result.ok).toBe(false);
		expect(result.message).toBe("不是禅道事项");
	});

	it("strips quotes from a fresh draft and reuses it", async () => {
		const harness = tickHarness();
		const reply = { last_incoming_at: NOW.toISOString(), sender: "王老师", text: "周五家长会能来吗" };
		await harness.tick({
			snapshots: [snap("demo", [cand("draft", { suggested: "draft_reply", payload: { why: "回复", reply } })])],
		});
		const item = itemAt(harness.store, "demo", "chat", "draft");
		const context = {
			store: harness.store,
			settings: harness.settings,
			now: NOW,
			agentRunner: agentRunnerFromCompleter(async () => "“好的，我周五到会。”"),
		};
		const first = await runAction(item, "reply_draft", context);
		expect(first.result).toBe("draft");
		expect(first.text).toBe("好的，我周五到会。");
	});
});

describe("cli", () => {
	function cliOptions(agentDir: string, extra: { service?: AssistantService } = {}) {
		const lines: string[] = [];
		const errors: string[] = [];
		return {
			lines,
			errors,
			options: {
				cwd: agentDir,
				agentDir,
				log: (line: string) => lines.push(line),
				error: (line: string) => errors.push(line),
				...(extra.service ? { service: extra.service } : {}),
			},
		};
	}

	it("runs tick --mock, acks an item and reports inbox counts", async () => {
		const agentDir = tempAgentDir();
		const run = cliOptions(agentDir);
		const code = await runAssistantCommand(
			["tick", "--mock", fixture("batch.json"), "--now", NOW.toISOString(), "--json"],
			run.options,
		);
		expect(code).toBe(EXIT_OK);
		const output = JSON.parse(run.lines.join("\n")) as TickOutput;
		expect(output.batch?.items.map((item) => item.urgency)).toEqual(["P0", "P1", "P2"]);
		const first = output.batch?.items[0];
		if (!first) throw new Error("batch item missing");

		const ackCode = await runAssistantCommand(
			["ack", first.id, "--state", "later", "--for", "2h", "--json"],
			run.options,
		);
		expect(ackCode).toBe(EXIT_OK);

		const inbox = cliOptions(agentDir);
		expect(await runAssistantCommand(["inbox", "--json"], inbox.options)).toBe(EXIT_OK);
		const data = JSON.parse(inbox.lines.join("\n")) as {
			counts: Record<string, number>;
			items: { id: string; state: string }[];
		};
		expect(data.counts.pending).toBe(2);
		expect(data.counts.later).toBe(1);
		expect(data.counts.open).toBe(3);
		expect(data.items.some((item) => item.id === first.id && item.state === "later")).toBe(true);
	});

	it("does not count hidden flow updates in tray totals", () => {
		const harness = tickHarness();
		const task = harness.store.insertItem(cand("task"), NOW);
		const flow = harness.store.insertItem(
			cand("flow", {
				server: "ton",
				stream: "notify",
				payload: { ref: task.id, body: "进度更新", source: "auto" },
			}),
			NOW,
		);
		for (const item of [task, flow]) {
			harness.store.setState(item.id, { to: "reported", now: NOW, actor: "system" });
		}
		expect(harness.store.counts().pending).toBe(2);
		expect(harness.store.visibleCounts().pending).toBe(1);
		expect(harness.store.visibleCounts().open).toBe(1);
	});

	it("marks a --bubble notify item delivered and queues one bubble file", async () => {
		const agentDir = tempAgentDir();
		const run = cliOptions(agentDir);
		const code = await runAssistantCommand(
			[
				"notify",
				"--title",
				"夜间迭代",
				"--body",
				"本轮完成",
				"--urgency",
				"P3",
				"--key",
				"night-1",
				"--source",
				"self-iteration",
				"--ref",
				"abc1234",
				"--bubble",
				"--json",
			],
			run.options,
		);
		expect(code).toBe(EXIT_OK);
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = store.findByKey("ton", "notify", "user:night-1");
		expect(item?.notified_at).not.toBeNull();
		expect(store.eventsForItem(item!.id).some((event) => event.action === "notified")).toBe(true);
		const files = existsSync(getBubbleDir(agentDir))
			? readdirSync(getBubbleDir(agentDir)).filter((name) => name.endsWith(".json"))
			: [];
		expect(files).toHaveLength(1);

		const offDir = tempAgentDir({ enabled: false });
		await runAssistantCommand(
			["notify", "--title", "未上班", "--body", "之后送达", "--key", "night-off", "--bubble", "--json"],
			cliOptions(offDir).options,
		);
		const offStore = AssistantStore.open(offDir);
		stores.push(offStore);
		expect(offStore.findByKey("ton", "notify", "user:night-off")?.notified_at).toBeNull();
		expect(existsSync(getBubbleDir(offDir)) ? readdirSync(getBubbleDir(offDir)).length : 0).toBe(0);
	});

	it("reports an unknown item as skipped instead of failing the call", async () => {
		const agentDir = tempAgentDir();
		const run = cliOptions(agentDir);
		const code = await runAssistantCommand(["ack", "does-not-exist", "--state", "done", "--json"], run.options);
		expect(code).toBe(EXIT_OK);
		const data = JSON.parse(run.lines.join("\n")) as {
			acked: unknown[];
			skipped: { id: string; reason: string }[];
		};
		expect(data.acked).toHaveLength(0);
		expect(data.skipped).toEqual([{ id: "does-not-exist", reason: "unknown" }]);
	});

	it("batch-acks, skips what cannot change and undoes in one call", async () => {
		const agentDir = tempAgentDir();
		const run = cliOptions(agentDir);
		expect(
			await runAssistantCommand(
				["tick", "--mock", fixture("batch.json"), "--now", NOW.toISOString(), "--json"],
				run.options,
			),
		).toBe(EXIT_OK);
		const output = JSON.parse(run.lines.join("\n")) as TickOutput;
		const ids = output.batch?.items.map((item) => item.id) ?? [];
		expect(ids).toHaveLength(3);

		const ack = cliOptions(agentDir);
		const code = await runAssistantCommand(
			["ack", ...ids, "missing-item", "--state", "later", "--for", "2h", "--json"],
			ack.options,
		);
		expect(code).toBe(EXIT_OK);
		const acked = JSON.parse(ack.lines.join("\n")) as {
			acked: { id: string; state: string }[];
			skipped: { id: string; reason: string }[];
		};
		expect(acked.acked.map((item) => item.id).sort()).toEqual([...ids].sort());
		expect(acked.acked.every((item) => item.state === "later")).toBe(true);
		expect(acked.skipped).toEqual([{ id: "missing-item", reason: "unknown" }]);

		// Repeating without a new duration is idempotent and reported instead of re-acked.
		const repeat = cliOptions(agentDir);
		expect(await runAssistantCommand(["ack", ...ids, "--state", "later", "--json"], repeat.options)).toBe(EXIT_OK);
		const repeated = JSON.parse(repeat.lines.join("\n")) as {
			acked: unknown[];
			skipped: { reason: string }[];
		};
		expect(repeated.acked).toHaveLength(0);
		expect(repeated.skipped.map((row) => row.reason)).toEqual(["unchanged", "unchanged", "unchanged"]);
	});

	it("shows overdue items with the payload deadline instead of a stale why", async () => {
		const harness = tickHarness();
		await harness.tick({
			snapshots: [
				snap("demo", [
					cand("late", {
						payload: {
							why: "今天新建的任务，11/26 10:00 截止，需要推进",
							due_at: "2026-11-12T10:00:00.000Z",
						},
					}),
				]),
			],
		});
		const service = newService(harness.agentDir, fakeMcp({ servers: [] }), acceptAll);
		const view = service.inbox().items.find((entry) => entry.id === itemAt(harness.store, "demo", "chat", "late").id);
		expect(view?.why).toContain("已逾期");
		expect(view?.why).not.toContain("今天新建");
	});

	it("closes an item on the agent's done note but not on the wrapper note", async () => {
		const harness = tickHarness();
		await harness.tick({ snapshots: [snap("demo", [cand("a"), cand("b")])] });
		const first = itemAt(harness.store, "demo", "chat", "a");
		const run = cliOptions(harness.agentDir);
		expect(
			await runAssistantCommand(
				["note", first.id, "--status", "done", "--message", "做完了", "--json"],
				run.options,
			),
		).toBe(EXIT_OK);
		expect(itemAt(harness.store, "demo", "chat", "a").state).toBe("done");
		expect(itemAt(harness.store, "demo", "chat", "a").close_reason).toBe("agent_done");

		const second = itemAt(harness.store, "demo", "chat", "b");
		const wrapper = cliOptions(harness.agentDir);
		expect(
			await runAssistantCommand(
				["note", second.id, "--wrapper", "--status", "done", "--message", "exit 0", "--json"],
				wrapper.options,
			),
		).toBe(EXIT_OK);
		expect(itemAt(harness.store, "demo", "chat", "b").state).toBe("reported");
	});

	it("searches the inbox and history by text", async () => {
		const harness = tickHarness();
		await harness.tick({ snapshots: [snap("demo", [cand("alpha"), cand("beta")])] });
		const run = cliOptions(harness.agentDir);
		expect(await runAssistantCommand(["inbox", "--query", "alpha", "--json"], run.options)).toBe(EXIT_OK);
		const inbox = JSON.parse(run.lines.join("\n")) as { items: { title: string }[] };
		expect(inbox.items.map((item) => item.title)).toEqual(["事项 alpha"]);

		const item = itemAt(harness.store, "demo", "chat", "beta");
		harness.store.setState(item.id, { to: "done", now: NOW, actor: "user" });
		const history = cliOptions(harness.agentDir);
		expect(await runAssistantCommand(["inbox", "--history", "--query", "beta", "--json"], history.options)).toBe(
			EXIT_OK,
		);
		const closed = JSON.parse(history.lines.join("\n")) as { items: { title: string }[] };
		expect(closed.items.map((entry) => entry.title)).toEqual(["事项 beta"]);
	});

	it("marks whether a source can cancel the item", async () => {
		const harness = tickHarness();
		await harness.tick({ snapshots: [snap("demo", [cand("a")])] });
		const service = newService(harness.agentDir, fakeMcp({ servers: [] }), acceptAll);
		expect(service.inbox().items[0]?.resolvable).toBe(false);
		writeFileSync(
			join(harness.agentDir, "assistant", "sources.json"),
			JSON.stringify({
				mcp_mtime_ms: null,
				servers: [{ name: "demo", contract: true, resolve: true, zentao: false }],
				failed: [],
			}),
		);
		expect(service.inbox().items[0]?.resolvable).toBe(true);
	});

	it("downranks a stream after repeated mutes", async () => {
		const harness = tickHarness();
		for (let index = 0; index < 4; index++) {
			const item = harness.store.insertItem(cand(`old${index}`), NOW);
			harness.store.event({
				now: NOW,
				actor: "system",
				action: "notified",
				itemId: item.id,
				detail: { batch: "b" },
			});
			harness.store.setState(item.id, { to: "muted", now: NOW, actor: "user", until: at(72), action: "ack" });
		}
		await harness.tick({ snapshots: [snap("demo", [cand("fresh")])] });
		expect(itemAt(harness.store, "demo", "chat", "fresh").state).toBe("ignored");
	});

	it("does not downrank a stream when ignored history is cleaned up", async () => {
		const harness = tickHarness();
		for (let index = 0; index < 4; index++) {
			const item = harness.store.insertItem(cand(`noise${index}`), NOW);
			harness.store.event({
				now: NOW,
				actor: "system",
				action: "notified",
				itemId: item.id,
				detail: { batch: "b" },
			});
			harness.store.setState(item.id, { to: "ignored", now: NOW, actor: "model", reason: "triage" });
			harness.store.deleteItem(item.id, NOW, "user");
		}
		await harness.tick({ snapshots: [snap("demo", [cand("fresh")])] });
		expect(itemAt(harness.store, "demo", "chat", "fresh").state).toBe("reported");
	});

	it("does not count deleted Shui notifications as source feedback", () => {
		const harness = tickHarness();
		for (let index = 0; index < 4; index++) {
			const item = harness.store.insertItem(
				cand(`note${index}`, { server: "ton", stream: "notify", itemKey: `note${index}` }),
				NOW,
			);
			harness.store.event({ now: NOW, actor: "system", action: "notified", itemId: item.id, detail: {} });
			harness.store.setState(item.id, { to: "reported", now: NOW, actor: "system", reason: "notify" });
			harness.store.deleteItem(item.id, NOW, "user");
		}
		const signals = harness.store.streamSignals(at(-24));
		expect(signals.find((signal) => signal.server === "ton" && signal.stream === "notify")).toBeUndefined();
	});

	it("lets P0 through a downranked stream and recovers after the window", async () => {
		const harness = tickHarness();
		for (let index = 0; index < 4; index++) {
			const item = harness.store.insertItem(cand(`old${index}`), NOW);
			harness.store.event({
				now: NOW,
				actor: "system",
				action: "notified",
				itemId: item.id,
				detail: { batch: "b" },
			});
			harness.store.setState(item.id, { to: "muted", now: NOW, actor: "user", until: at(72), action: "ack" });
		}
		await harness.tick({
			snapshots: [snap("demo", [cand("p0", { urgencyHint: "P0" })])],
			now: at(1),
		});
		expect(itemAt(harness.store, "demo", "chat", "p0").state).toBe("reported");

		// The negative events age out of the 7-day window; the stream is trusted again.
		await harness.tick({
			snapshots: [snap("demo", [cand("later")])],
			now: at(24 * 8),
		});
		expect(itemAt(harness.store, "demo", "chat", "later").state).toBe("reported");
	});

	it("does not downrank human colleague emails from a downgraded email stream", async () => {
		const harness = tickHarness();
		for (let index = 0; index < 4; index++) {
			const item = harness.store.insertItem(
				cand(`noise${index}`, { server: "ton-kb", stream: "email", itemKey: `noise${index}` }),
				NOW,
			);
			harness.store.event({
				now: NOW,
				actor: "system",
				action: "notified",
				itemId: item.id,
				detail: { batch: "b" },
			});
			harness.store.setState(item.id, { to: "muted", now: NOW, actor: "user", until: at(72), action: "ack" });
		}
		const colleague = cand("colleague", {
			server: "ton-kb",
			stream: "email",
			payload: { email: { human: true, internal: true, request: false, protected: false } },
		});
		await harness.tick({ snapshots: [snap("ton-kb", [colleague])] });
		expect(itemAt(harness.store, "ton-kb", "email", "colleague").state).toBe("reported");
	});

	it("rescues a rejected colleague request email into automatic handling", async () => {
		const harness = tickHarness({
			realTriage: true,
			completer: async () => '{"report":false,"reason":"邮件类默认降级","items":[]}',
		});
		const colleague = cand("mail", {
			server: "ton-kb",
			stream: "email",
			title: "测试邮件：需要确认配置",
			context: "发件人：colleague@example.internal\n麻烦帮忙确认一下",
			urgencyHint: "P2",
			suggested: "draft_reply",
			payload: {
				email: {
					subject: "测试邮件：需要确认配置",
					from: "colleague@example.internal",
					fromEmail: "colleague@example.internal",
					human: true,
					internal: true,
					request: true,
					protected: true,
					body: "麻烦帮忙确认一下",
				},
				doc: { from: "colleague@example.internal", automated: false },
			},
		});
		const marketing = cand("promo", {
			server: "ton-kb",
			stream: "email",
			payload: {
				email: { human: false, internal: false, request: false, protected: false, automated: true },
			},
		});
		await harness.tick({ snapshots: [snap("ton-kb", [colleague, marketing])] });
		const rescued = itemAt(harness.store, "ton-kb", "email", "mail");
		expect(rescued.state).toBe("reported");
		expect(rescued.auto_kind).toBe("agent");
		expect(rescued.suggested).toBe("draft_reply");
		expect(rescued.urgency).toBe("P2");
		expect(rescued.why).toContain("自动");
		expect(harness.store.eventsForItem(rescued.id).some((event) => event.action === "triage_accept")).toBe(true);
		expect(itemAt(harness.store, "ton-kb", "email", "promo").state).toBe("ignored");
	});

	it("keeps triage-rejected items in the inbox as ignored", async () => {
		const harness = tickHarness({
			realTriage: true,
			completer: async () => '{"report":false,"reason":"现在不用打扰","items":[]}',
		});
		const output = await harness.tick({ snapshots: [snap("demo", [cand("x")])] });
		expect(output.decision).toBe("silent");
		const item = itemAt(harness.store, "demo", "chat", "x");
		expect(item.state).toBe("ignored");
		expect(item.why).toBe("现在不用打扰");
		const service = newService(harness.agentDir, fakeMcp({ servers: [] }), acceptAll);
		expect(service.inbox().items.some((entry) => entry.id === item.id)).toBe(true);

		// Ignored items do not re-enter triage on every tick.
		const again = await harness.tick({ snapshots: [snap("demo", [cand("x")])], now: at(1) });
		expect(again.model_calls).toBe(0);

		// The user can promote it back into the actionable inbox.
		const run = cliOptions(harness.agentDir);
		const code = await runAssistantCommand(["ack", item.id, "--state", "reported", "--json"], run.options);
		expect(code).toBe(EXIT_OK);
		expect(itemAt(harness.store, "demo", "chat", "x").state).toBe("reported");
	});

	it("holds an item until remind.before_hours before its due time", async () => {
		const harness = tickHarness();
		const due = new Date(NOW.getTime() + 48 * 3_600_000);
		const candidate = cand("due", {
			payload: { why: "交报销", due_at: due.toISOString(), remind: { before_hours: 24 } },
		});
		const early = await harness.tick({ snapshots: [snap("demo", [candidate])] });
		expect(early.decision).toBe("silent");
		expect(early.model_calls).toBe(0);
		expect(itemAt(harness.store, "demo", "chat", "due").state).toBe("new");

		const close = new Date(due.getTime() - 12 * 3_600_000);
		const later = await harness.tick({ snapshots: [snap("demo", [candidate])], now: close });
		expect(later.decision).toBe("report");
		expect(itemAt(harness.store, "demo", "chat", "due").state).toBe("reported");
	});

	it("holds an explicit (direct) task until its remind window opens, then reports it without triage", async () => {
		const harness = tickHarness({ realTriage: true });
		const due = new Date(NOW.getTime() + 48 * 3_600_000);
		const candidate = cand("due-direct", {
			direct: true,
			payload: { why: "核验月度备份", due_at: due.toISOString(), remind: { before_hours: 24, every_hours: 12 } },
		});
		const early = await harness.tick({ snapshots: [snap("demo", [candidate])] });
		expect(early.decision).toBe("silent");
		expect(early.model_calls).toBe(0);
		expect(itemAt(harness.store, "demo", "chat", "due-direct").state).toBe("new");

		const close = new Date(due.getTime() - 12 * 3_600_000);
		const later = await harness.tick({ snapshots: [snap("demo", [candidate])], now: close });
		expect(later.decision).toBe("report");
		expect(later.model_calls).toBe(0);
		const item = itemAt(harness.store, "demo", "chat", "due-direct");
		expect(item.state).toBe("reported");
		expect(item.notified_at).not.toBeNull();
		expect(later.batch?.items.map((entry) => entry.id)).toContain(item.id);
	});

	it("treats a date-only due as end of day when opening the remind window", async () => {
		const harness = tickHarness();
		const candidate = cand("date-only", {
			payload: { why: "月末对账", due_at: "2026-11-15", remind: { before_hours: 24 } },
		});
		const early = await harness.tick({
			snapshots: [snap("demo", [candidate])],
			now: new Date("2026-11-14T12:00:00+08:00"),
		});
		expect(early.decision).toBe("silent");
		expect(itemAt(harness.store, "demo", "chat", "date-only").state).toBe("new");
		const open = await harness.tick({
			snapshots: [snap("demo", [candidate])],
			now: new Date("2026-11-15T07:30:00+08:00"),
		});
		expect(open.decision).toBe("report");
		expect(itemAt(harness.store, "demo", "chat", "date-only").state).toBe("reported");
	});

	it("resurfaces an ignored explicit task when its due time arrives, without triage", async () => {
		const reject: Completer = async () => JSON.stringify({ report: false, reason: "还有一天，先不打扰", items: [] });
		const harness = tickHarness({ realTriage: true, completer: reject });
		const due = new Date(NOW.getTime() + 2 * 3_600_000);
		const payload = { why: "核验首次 pigz 备份", due_at: due.toISOString(), remind: { before_hours: 24 } };
		// Before the explicit-task fix a task could be triaged away before its window elapsed.
		const legacy = cand("pigz", { payload });
		const first = await harness.tick({ snapshots: [snap("demo", [legacy])] });
		expect(first.model_calls).toBe(1);
		const ignored = itemAt(harness.store, "demo", "chat", "pigz");
		expect(ignored.state).toBe("ignored");

		const direct = cand("pigz", { direct: true, payload });
		const dueTick = await harness.tick({
			snapshots: [snap("demo", [direct])],
			now: new Date(due.getTime() + 5 * 60_000),
		});
		expect(dueTick.decision).toBe("report");
		expect(dueTick.model_calls).toBe(0);
		expect(itemAt(harness.store, "demo", "chat", "pigz").state).toBe("reported");
		const resurfaced = harness.store.eventsForItem(ignored.id).filter((event) => event.action === "due_resurface");
		expect(resurfaced).toHaveLength(1);
		expect(JSON.parse(resurfaced[0]!.detail ?? "{}")).toMatchObject({ mode: "direct" });

		const again = await harness.tick({
			snapshots: [snap("demo", [direct])],
			now: new Date(due.getTime() + 10 * 60_000),
		});
		expect(again.model_calls).toBe(0);
		expect(harness.store.eventsForItem(ignored.id).filter((event) => event.action === "due_resurface")).toHaveLength(
			1,
		);
	});

	it("notifies a due resurface even when an earlier reminder is still inside the cooldown", async () => {
		const harness = tickHarness();
		const due = new Date(NOW.getTime() + 2 * 3_600_000);
		const payload = { why: "核验月度备份", due_at: due.toISOString(), remind: { before_hours: 24 } };
		const candidate = cand("pigz-note", { direct: true, payload });
		const first = await harness.tick({
			snapshots: [snap("demo", [candidate])],
			now: new Date(due.getTime() - 60 * 60_000),
		});
		expect(first.decision).toBe("report");
		const item = itemAt(harness.store, "demo", "chat", "pigz-note");
		expect(item.notified_at).not.toBeNull();
		// The user parked it as ignored after the earlier reminder.
		harness.store.setState(item.id, {
			to: "ignored",
			now: new Date(due.getTime() - 30 * 60_000),
			actor: "user",
			reason: "ignored",
		});
		// Due arrives within 24h of that reminder; the due resurface must still notify.
		const dueNow = new Date(due.getTime() + 5 * 60_000);
		const dueTick = await harness.tick({ snapshots: [snap("demo", [candidate])], now: dueNow });
		expect(dueTick.decision).toBe("report");
		expect(dueTick.batch?.items.map((entry) => entry.id)).toContain(item.id);
		const after = itemAt(harness.store, "demo", "chat", "pigz-note");
		expect(after.state).toBe("reported");
		expect(after.notified_at).toBe(dueNow.toISOString());
	});

	it("shows a date-only due deadline as end of day in the item view", async () => {
		const harness = tickHarness();
		const candidate = cand("date-view", { payload: { why: "月末对账", due_at: "2026-11-15" } });
		await harness.tick({
			snapshots: [snap("demo", [candidate])],
			now: new Date("2026-11-13T10:00:00+08:00"),
		});
		const view = toView(itemAt(harness.store, "demo", "chat", "date-view"));
		expect(view.why).toContain("11-15 23:59");
	});

	it("re-triages an ignored deadline item once when due arrives, and again only if the due changes", async () => {
		const reject: Completer = async () => JSON.stringify({ report: false, reason: "还没到能核验的时候", items: [] });
		const harness = tickHarness({ realTriage: true, completer: reject });
		const due = new Date(NOW.getTime() + 2 * 3_600_000);
		const payload = { why: "检查周报", due_at: due.toISOString(), remind: { before_hours: 24 } };
		const candidate = cand("watch", { payload });
		const first = await harness.tick({ snapshots: [snap("demo", [candidate])] });
		expect(first.model_calls).toBe(1);
		const item = itemAt(harness.store, "demo", "chat", "watch");
		expect(item.state).toBe("ignored");

		const dueAt = new Date(due.getTime() + 5 * 60_000);
		const second = await harness.tick({ snapshots: [snap("demo", [candidate])], now: dueAt });
		expect(second.model_calls).toBe(1);
		expect(itemAt(harness.store, "demo", "chat", "watch").state).toBe("ignored");
		const resurfaced = harness.store.eventsForItem(item.id).filter((event) => event.action === "due_resurface");
		expect(resurfaced).toHaveLength(1);
		expect(JSON.parse(resurfaced[0]!.detail ?? "{}")).toMatchObject({ mode: "triage" });

		const third = await harness.tick({
			snapshots: [snap("demo", [candidate])],
			now: new Date(dueAt.getTime() + 5 * 60_000),
		});
		expect(third.model_calls).toBe(0);
		expect(harness.store.eventsForItem(item.id).filter((event) => event.action === "due_resurface")).toHaveLength(1);

		// Moving the deadline gives the item a fresh resurface instead of staying buried.
		const moved = new Date(due.getTime() + 24 * 3_600_000);
		const movedCandidate = cand("watch", {
			payload: { ...payload, due_at: moved.toISOString() },
		});
		const fourth = await harness.tick({
			snapshots: [snap("demo", [movedCandidate])],
			now: new Date(moved.getTime() + 5 * 60_000),
		});
		expect(fourth.model_calls).toBe(1);
		expect(harness.store.eventsForItem(item.id).filter((event) => event.action === "due_resurface")).toHaveLength(2);
	});

	it("shows remind cadence to triage and explains the before-hours window", () => {
		const user = buildUserPrompt(
			[
				{
					id: "c1",
					server: "ton-memory",
					stream: "tasks",
					title: "核验备份",
					context: "",
					urgencyHint: "P2",
					observedAt: NOW.toISOString(),
					payload: { why: "核验", due_at: "2026-11-15 10:00", remind: { before_hours: 24, every_hours: 12 } },
				},
			],
			"",
			NOW,
		);
		expect(user).toContain("提前 24 小时提醒");
		expect(user).toContain("每 12 小时重复");
		expect(SYSTEM_PROMPT).toContain("remind.before_hours");
	});

	it("merges items sharing a repeat_key into one notification", async () => {
		const harness = tickHarness();
		const first = cand("a", { payload: { why: "第一封", repeat_key: "mail:thread" } });
		const second = cand("b", { payload: { why: "第二封", repeat_key: "mail:thread" } });
		const output = await harness.tick({ snapshots: [snap("demo", [first, second])] });
		expect(output.decision).toBe("report");
		expect(output.batch?.items).toHaveLength(1);
		expect(output.batch?.items[0]?.why).toContain("同类共 2 条");
		expect(itemAt(harness.store, "demo", "chat", "a").state).toBe("reported");
		expect(itemAt(harness.store, "demo", "chat", "b").state).toBe("reported");
	});

	it("checks a contract source", async () => {
		const agentDir = tempAgentDir();
		const mcp = fakeMcp({
			servers: ["spc"],
			tools: { spc: [{ name: CONTRACT_TOOL }] },
			call: () => contractResponse([]),
		});
		const service = newService(agentDir, mcp, acceptAll);
		const run = cliOptions(agentDir, { service });
		const code = await runAssistantCommand(["contract", "check", "spc", "--json"], run.options);
		expect(code).toBe(EXIT_OK);
		const data = JSON.parse(run.lines.join("\n")) as { ok: boolean; servers: { server: string }[] };
		expect(data.ok).toBe(true);
		expect(data.servers[0].server).toBe("spc");
	});
});
