/**
 * Deterministic agent invocation evals: approval resume, task-agent submit protocol,
 * model profile selection, unified call logging, and profile/knowledge safeguards.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadModels, modelsPath, resolveAgentProfile } from "../src/extensions/assistant/models.ts";
import { runProfileAnalysis } from "../src/extensions/assistant/profile/analyze.ts";
import { emptyProfile, loadProfile, saveProfile } from "../src/extensions/assistant/profile/store.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import {
	approveToolApproval,
	createOrGetPendingApproval,
	openToolApprovals,
	runShuiAgentTurn,
} from "../src/extensions/assistant/shui-agent.ts";
import { readAgentCallLog } from "../src/extensions/assistant/shui-agent-log.ts";
import { runShuiAgentSession } from "../src/extensions/assistant/shui-agent-session.ts";
import type { ShuiTaskAgentOptions } from "../src/extensions/assistant/shui-task-agent.ts";
import { runTriage } from "../src/extensions/assistant/triage.ts";
import { agentRunnerFromCompleter } from "./assistant-agent-test-utils.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-agent-evals-"));
	dirs.push(dir);
	return dir;
}

function fakeSession(
	options: {
		definition?: Record<string, unknown>;
		finalText?: string;
		onPrompt?: (text: string) => void;
		events?: unknown[];
		model?: { provider: string; id: string };
	} = {},
) {
	const listeners: Array<(event: unknown) => void> = [];
	return {
		setAutoCompactionEnabled() {},
		subscribe(listener: (event: unknown) => void) {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		async prompt(text: string) {
			options.onPrompt?.(text);
			for (const event of options.events ?? []) {
				for (const listener of listeners) listener(event);
			}
		},
		getLastAssistantText() {
			return options.finalText ?? "处理完成";
		},
		getToolDefinition() {
			return options.definition;
		},
		model: options.model,
		sessionManager: {},
		thinkingLevel: "off",
		dispose() {},
	};
}

describe("agent invocation evals", () => {
	it("resumes an approved tool call with the exact original input and never executes it twice", async () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		const input = { path: "/tmp/example.txt", content: "approved content" };
		const record = createOrGetPendingApproval(
			dir,
			{
				toolName: "write",
				fingerprint: "fp-resume",
				summary: "写入文件：/tmp/example.txt",
				scope: "/tmp/example.txt",
				toolInput: input,
			},
			now,
		);
		expect(openToolApprovals(dir, now)).toHaveLength(1);
		approveToolApproval(dir, record.id, now);
		const executed: unknown[] = [];
		let promptSeen = "";
		const createSession = (async () => ({
			session: fakeSession({
				definition: {
					execute: async (_id: string, params: unknown) => {
						executed.push(params);
						return { content: [{ type: "text", text: "Successfully wrote to /tmp/example.txt" }], details: {} };
					},
				},
				finalText: "写好了。",
				onPrompt: (text) => {
					promptSeen = text;
				},
			}),
			extensionsResult: {},
		})) as never;
		const result = await runShuiAgentTurn({
			agentDir: dir,
			cwd: dir,
			now,
			prompt: "同意\n\n[系统] 用户已同意操作",
			approvedTool: record,
			createSession,
		});
		expect(result.reply).toBe("写好了。");
		expect(executed).toEqual([input]);
		expect(promptSeen).toContain("执行结果");
		expect(promptSeen).toContain("Successfully wrote");
		expect(promptSeen).toContain("不要再次调用同一工具");
		expect(openToolApprovals(dir, now)).toEqual([]);
	});

	it("keeps legacy approvals without stored input usable", async () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		const record = createOrGetPendingApproval(
			dir,
			{ toolName: "bash", fingerprint: "fp-legacy", summary: "执行命令：uptime", scope: "本机" },
			now,
		);
		approveToolApproval(dir, record.id, now);
		let promptSeen = "";
		const createSession = (async () => ({
			session: fakeSession({
				onPrompt: (text) => {
					promptSeen = text;
				},
			}),
			extensionsResult: {},
		})) as never;
		const result = await runShuiAgentTurn({
			agentDir: dir,
			cwd: dir,
			now,
			prompt: "同意 — 继续",
			approvedTool: record,
			createSession,
		});
		expect(result.reply).toBe("处理完成");
		expect(promptSeen).toBe("同意 — 继续");
	});

	it("submits triage through the structured task tool", async () => {
		const dir = setup();
		let toolName = "";
		const result = await runTriage({
			agentDir: dir,
			cwd: dir,
			candidates: [
				{
					id: "c1",
					server: "demo",
					stream: "chat",
					title: "测试",
					context: "",
					urgencyHint: "P2",
					observedAt: new Date().toISOString(),
					payload: {},
				},
			],
			prefs: "",
			now: new Date("2026-12-28T10:00:00Z"),
			timeoutMs: 5000,
			agentRunner: async (options: ShuiTaskAgentOptions) => {
				const tool = options.customTools?.find((entry) => entry.name === "shui_triage_submit");
				toolName = tool?.name ?? "";
				await tool?.execute(
					"t",
					{
						report: true,
						reason: "需要处理",
						items: [{ candidate_id: "c1", urgency: "P1", why: "现在处理" }],
					} as never,
					undefined,
					undefined,
					{} as never,
				);
				return { assistantText: "" };
			},
		});
		expect(toolName).toBe("shui_triage_submit");
		expect(result).toMatchObject({ ok: true, decision: { report: true, reason: "需要处理" } });
	});

	it("drops disallowed profile sections/evidence during agent extraction", async () => {
		const dir = setup();
		mkdirSync(join(dir, "assistant", "profile"), { recursive: true });
		saveProfile(dir, emptyProfile(new Date("2026-12-28T00:00:00Z")), { historyLimit: 5, snapshot: false });
		const bundle = {
			blocks: [
				{
					id: "W1",
					source: "wechat" as const,
					text: "微信 场 2026-12-28 我: 负责金融产品",
					ref: "peer@2026-12-28",
					quote: "负责金融产品",
					date: "2026-12-28",
				},
			],
			quotes: new Map(),
			notes: [],
			counts: { wechat: 1 },
			sessionsProcessed: 0,
		};
		const result = await runProfileAnalysis({
			agentDir: dir,
			cwd: dir,
			settings: defaultSettings(),
			now: new Date("2026-12-28T10:00:00Z"),
			mode: "incremental",
			evidenceOverride: bundle,
			agentRunner: agentRunnerFromCompleter(async () =>
				JSON.stringify({
					summary: "用户负责金融产品",
					observations: [
						{
							section: "work",
							op: "add",
							text: "负责金融产品",
							confidence: 0.9,
							evidence: ["W1", "W99"],
						},
						{ section: "hacked", op: "add", text: "不允许的分区", confidence: 0.9, evidence: ["W1"] },
					],
				}),
			),
		});
		expect(result.ok).toBe(true);
		expect(result.ops.add).toBe(1);
		const profile = loadProfile(dir).profile;
		expect(profile?.sections.work.some((item) => item.text === "负责金融产品")).toBe(true);
		expect(profile?.sections.work.some((item) => item.evidence.some((ev) => ev.ref === "W99"))).toBe(false);
	});

	it("reads per-role agent profiles with legacy fallbacks", () => {
		const dir = setup();
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(
			modelsPath(dir),
			JSON.stringify({
				triage: "deepseek-flash",
				agentProfiles: {
					chat: { model: "deepseek-flash", thinkingLevel: "low", maxTokens: 2048, timeoutMs: 120000 },
					maintenance: { model: "", thinkingLevel: "", maxTokens: 0, timeoutMs: 30000 },
				},
			}),
		);
		const models = loadModels(dir);
		expect(resolveAgentProfile(models, "chat")).toMatchObject({
			model: "deepseek-flash",
			thinkingLevel: "low",
			maxTokens: 2048,
			timeoutMs: 120000,
		});
		expect(resolveAgentProfile(models, "triage").model).toBe("deepseek-flash");
		expect(resolveAgentProfile(models, "maintenance")).toMatchObject({ model: "", timeoutMs: 30000 });
	});

	it("records in-memory task session usage into the shared usage ledger", async () => {
		const dir = setup();
		const session = fakeSession({
			model: { provider: "deepseek", id: "deepseek-flash" },
			events: [
				{
					type: "message_end",
					message: {
						role: "assistant",
						provider: "deepseek",
						model: "deepseek-flash",
						content: [{ type: "text", text: "ok" }],
						usage: {
							input: 100,
							output: 20,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 120,
							cost: { input: 0.0001, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.0003 },
						},
					},
				},
			],
		});
		const createSession = (async () => ({ session, extensionsResult: {} })) as never;
		await runShuiAgentSession({
			agentDir: dir,
			cwd: dir,
			systemPrompt: "test",
			prompt: "test",
			inMemory: true,
			task: "triage",
			kind: "task",
			createSession,
		});
		const ledger = readFileSync(join(dir, "usage", "usage.jsonl"), "utf8");
		expect(ledger).toContain('"provider":"deepseek"');
		expect(ledger).toContain('"totalTokens":120');
		expect(readAgentCallLog(dir, 1)[0]).toMatchObject({
			task: "triage",
			kind: "task",
			model: "deepseek/deepseek-flash",
			usage: { total: 120 },
		});
	});

	it("logs every generic AgentSession invocation with task/model/tools and errors", async () => {
		const dir = setup();
		let seenPrompt = "";
		const okSession = fakeSession({
			onPrompt: (text) => {
				seenPrompt = text;
			},
		});
		const createSession = (async () => ({ session: okSession, extensionsResult: {} })) as never;
		await runShuiAgentSession({
			agentDir: dir,
			cwd: dir,
			systemPrompt: "test",
			prompt: "你好",
			inMemory: true,
			customTools: [],
			task: "eval",
			kind: "task",
			createSession,
		});
		expect(seenPrompt).toBe("你好");
		const calls = readAgentCallLog(dir, 5);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ task: "eval", kind: "task", ok: true, prompt_chars: 2 });
	});
});
