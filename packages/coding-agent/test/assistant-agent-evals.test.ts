/**
 * Deterministic agent invocation evals: approval resume, task-agent submit protocol,
 * model profile selection, unified call logging, and profile/knowledge safeguards.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadModels, modelsPath, resolveAgentProfile } from "../src/extensions/assistant/models.ts";
import { runProfileAnalysis } from "../src/extensions/assistant/profile/analyze.ts";
import { emptyProfile, loadProfile, saveProfile } from "../src/extensions/assistant/profile/store.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import {
	approvalQuestionText,
	approveToolApproval,
	createOrGetPendingApproval,
	openToolApprovals,
	runShuiAgentTurn,
} from "../src/extensions/assistant/shui-agent.ts";
import { readAgentCallLog } from "../src/extensions/assistant/shui-agent-log.ts";
import { rotateSessionFileIfNeeded, runShuiAgentSession } from "../src/extensions/assistant/shui-agent-session.ts";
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
		expect(promptSeen).toContain("不要重复调用刚才已执行的操作");
		expect(openToolApprovals(dir, now)).toEqual([]);
	});

	it("reports the executed outcome instead of a bare 好了 when approval resume has no useful model text", async () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		const record = createOrGetPendingApproval(
			dir,
			{
				toolName: "write",
				fingerprint: "fp-generic-resume",
				summary: "写入文件：/tmp/generic.txt",
				scope: "/tmp/generic.txt",
				toolInput: { path: "/tmp/generic.txt", content: "hello" },
			},
			now,
		);
		approveToolApproval(dir, record.id, now);
		const createSession = (async () => ({
			session: fakeSession({
				definition: {
					execute: async () => ({
						content: [{ type: "text", text: "Successfully wrote to /tmp/generic.txt" }],
						details: {},
					}),
				},
				finalText: "好了。",
			}),
			extensionsResult: {},
		})) as never;
		const result = await runShuiAgentTurn({
			agentDir: dir,
			cwd: dir,
			now,
			prompt: "同意",
			approvedTool: record,
			createSession,
		});
		expect(result.reply).toContain("已执行：");
		expect(result.reply).toContain("Successfully wrote to /tmp/generic.txt");
		expect(result.reply).not.toBe("好了。");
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

	it("previews exact write and multi-edit inputs in approval questions", () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		const write = createOrGetPendingApproval(
			dir,
			{
				toolName: "write",
				fingerprint: "fp-write-preview",
				summary: "写入文件：/tmp/a.txt",
				scope: "/tmp/a.txt",
				toolInput: { path: "/tmp/a.txt", content: "第一行\n第二行" },
			},
			now,
		);
		const writeText = approvalQuestionText(write);
		expect(writeText).toContain("路径：/tmp/a.txt");
		expect(writeText).toContain("第一行\n第二行");
		const edit = createOrGetPendingApproval(
			dir,
			{
				toolName: "edit",
				fingerprint: "fp-edit-preview",
				summary: "修改文件：/tmp/a.txt",
				scope: "/tmp/a.txt",
				toolInput: {
					path: "/tmp/a.txt",
					edits: [
						{ oldText: "旧一", newText: "新一" },
						{ oldText: "旧二", newText: "新二" },
					],
				},
			},
			now,
		);
		const editText = approvalQuestionText(edit);
		expect(editText).toContain("旧一");
		expect(editText).toContain("新二");
		expect(editText).toContain("第 2 处修改");
	});

	it("surfaces retry/compaction status events and logs cache usage", async () => {
		const dir = setup();
		const events: unknown[] = [];
		const session = fakeSession({
			model: { provider: "deepseek", id: "deepseek-flash" },
			events: [
				{ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "rate limit" },
				{ type: "auto_retry_end", success: true, attempt: 1 },
				{ type: "compaction_start", reason: "threshold" },
				{ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false, result: undefined },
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
							cacheRead: 70,
							cacheWrite: 5,
							totalTokens: 120,
							cost: { total: 0.001 },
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
			task: "eval",
			kind: "task",
			onProgress: (event) => events.push(event),
			createSession,
		});
		const statuses = events
			.filter((event): event is { type: string; text: string } => {
				const record = event as { type?: unknown; text?: unknown };
				return record.type === "status" && typeof record.text === "string";
			})
			.map((event) => event.text);
		expect(statuses).toContain("请求失败，2 秒后重试（1/3）…");
		expect(statuses).toContain("重试成功，继续处理…");
		expect(statuses).toContain("正在压缩上下文…");
		expect(statuses).toContain("上下文已压缩，继续处理…");
		expect(readAgentCallLog(dir, 1)[0].usage).toMatchObject({
			input: 100,
			output: 20,
			cacheRead: 70,
			cacheWrite: 5,
			total: 120,
		});
	});

	it("archives oversized session files and keeps session files private", async () => {
		const dir = setup();
		const sessionPath = join(dir, "assistant", "shui-session.jsonl");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(sessionPath, "x".repeat(5000));
		chmodSync(sessionPath, 0o664);
		const archived = rotateSessionFileIfNeeded(sessionPath, 1000);
		expect(archived).toBeTruthy();
		expect(existsSync(sessionPath)).toBe(false);
		expect(existsSync(archived as string)).toBe(true);
		expect(statSync(archived as string).mode & 0o777).toBe(0o600);
		writeFileSync(
			sessionPath,
			'{"type":"session","version":3,"id":"test","timestamp":"2026-12-28T00:00:00.000Z","cwd":"/tmp"}\n',
		);
		chmodSync(sessionPath, 0o664);
		const session = fakeSession();
		const createSession = (async () => ({ session, extensionsResult: {} })) as never;
		await runShuiAgentSession({
			agentDir: dir,
			cwd: dir,
			systemPrompt: "test",
			prompt: "test",
			sessionPath,
			maxSessionBytes: 1000,
			createSession,
		});
		expect(statSync(sessionPath).mode & 0o777).toBe(0o600);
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
