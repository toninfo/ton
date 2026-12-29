/** Shui chat delegation tool: hand real operations to the configured work Agent. */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { runAutoTask } from "../auto-task.ts";
import { renderPeopleAliasesForPrompt } from "../people-aliases.ts";
import { ulid } from "../time.ts";
import { agentInvocation, type ResolvedAgent, resolveCodingAgent } from "./agents.ts";
import { getAssistantDir } from "./paths.ts";
import { loadSettings } from "./settings.ts";
import type { AssistantSettings } from "./types.ts";

const DEFAULT_TIMEOUT_MINUTES = 5;
const MAX_TIMEOUT_MINUTES = 30;
const OUTPUT_TAIL_CHARS = 7000;
/** Keep enough time inside the chat turn for the model to report the delegated result. */
const TURN_REPLY_RESERVE_SECONDS = 30;
const MIN_DELEGATE_TIMEOUT_SECONDS = 15;

function stripAgentNoise(output: string): string {
	return output
		.split(/\r?\n/)
		.filter((line) => !line.startsWith("[claude-code:unrecognized_model]"))
		.join("\n")
		.trim();
}

export interface ShuiDelegateRunInput {
	agent: ResolvedAgent;
	agentDir: string;
	prompt: string;
	cwd: string;
	timeoutSeconds: number;
	logPath: string;
	fullAuto: boolean;
	approved?: boolean;
	signal?: AbortSignal;
}

export interface ShuiDelegateRunResult {
	ok: boolean;
	status: string;
	error?: string;
	output?: string;
}

export interface ShuiDelegateToolOptions {
	now?: Date;
	cwd?: string;
	fullAuto?: boolean;
	/** Tests/injectors can mark a task as approved without the process env marker. */
	approved?: boolean;
	/** Tests inject a fake agent/resolved worker. */
	agentOverride?: ResolvedAgent;
	run?: (input: ShuiDelegateRunInput) => Promise<ShuiDelegateRunResult>;
	/** Remaining milliseconds in the current chat turn; delegated work is capped below it. */
	remainingMs?: () => number | undefined;
}

function expandDir(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/")) return join(homedir(), value.slice(2));
	return resolve(value);
}

function validDir(value: string): string | undefined {
	try {
		return statSync(value).isDirectory() ? value : undefined;
	} catch {
		return undefined;
	}
}

async function runDelegatedWork(input: ShuiDelegateRunInput): Promise<ShuiDelegateRunResult> {
	const invocation =
		input.agent.id === "ton"
			? undefined
			: agentInvocation(input.agent.id, input.prompt, {
					agentDir: input.agentDir,
					fullAuto: input.fullAuto,
					dangerGuard: input.approved !== true,
				});
	const result = await runAutoTask({
		name: "shui-chat-work",
		agentDir: input.agentDir,
		cwd: input.cwd,
		prompt: input.prompt,
		timeoutSeconds: input.timeoutSeconds,
		logPath: input.logPath,
		...(invocation ? { command: { file: invocation.file, args: invocation.args, promptMode: "arg" as const } } : {}),
		...((invocation?.env ??
		(input.fullAuto && input.approved !== true && input.agent.id === "ton" ? { TON_DANGER_GUARD: "1" } : undefined))
			? { env: invocation?.env ?? { TON_DANGER_GUARD: "1" } }
			: {}),
		...(input.signal ? { signal: input.signal } : {}),
	});
	let output = "";
	try {
		output = readFileSync(input.logPath, "utf8").slice(-OUTPUT_TAIL_CHARS);
	} catch {
		// The runner may have produced no log on spawn failure.
	}
	return { ok: result.ok, status: result.status, error: result.error, output };
}

export function createShuiDelegateTool(agentDir: string, options: ShuiDelegateToolOptions = {}): ToolDefinition {
	const now = options.now ?? new Date();
	const defaultCwd = options.cwd ?? homedir();
	return defineTool({
		name: "shui_delegate_task",
		label: "交给工作 Agent",
		description:
			"把写操作或需要实际动手的任务交给用户配置的工作 Agent（Claude Code/Codex/Ton 等）执行并取回结果。" +
			"运行 Python/其它脚本、登录服务器、写代码、改文件或配置、跑测试、发布、改数据库、发邮件等通过它完成；" +
			"只读查询先用你自己的只读 MCP/skills 做，做不到再交给它。把目标、背景、路径/主机、约束和验收要求写清楚。",
		parameters: Type.Object({
			task: Type.String({
				description: "要工作 Agent 完成的具体任务：目标、已知上下文、涉及的主机/路径、约束和期望结果",
			}),
			cwd: Type.Optional(Type.String({ description: "可选的工作目录绝对路径；不传使用默认目录" })),
			timeout_minutes: Type.Optional(Type.Number({ description: "可选：最多等待多少分钟（默认 5，最大 30）" })),
		}),
		execute: async (_toolCallId, params, signal) => {
			const task = typeof params.task === "string" ? params.task.trim() : "";
			if (!task) {
				return { content: [{ type: "text" as const, text: "task 不能为空。" }], details: {} };
			}
			let settings: AssistantSettings;
			try {
				settings = loadSettings(agentDir).settings;
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `读取设置失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {} as Record<string, unknown>,
				};
			}
			const fullAuto = options.fullAuto ?? settings.fullAuto === true;
			let agent: ResolvedAgent;
			try {
				agent = options.agentOverride ?? resolveCodingAgent(settings.codingAgent);
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `没有可用的工作 Agent：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {} as Record<string, unknown>,
				};
			}
			if (!agent.info.available) {
				return {
					content: [
						{
							type: "text" as const,
							text: `配置的工作 Agent「${agent.label}」不可用，请在设置里重新选择。`,
						},
					],
					details: {} as Record<string, unknown>,
				};
			}
			const requestedCwd = typeof params.cwd === "string" ? params.cwd.trim() : "";
			const cwd = requestedCwd ? validDir(expandDir(requestedCwd)) : validDir(defaultCwd);
			if (!cwd) {
				return {
					content: [{ type: "text" as const, text: `工作目录不存在：${requestedCwd || defaultCwd}` }],
					details: {} as Record<string, unknown>,
				};
			}
			const rawTimeout =
				typeof params.timeout_minutes === "number" ? params.timeout_minutes : Number(params.timeout_minutes);
			const timeoutMinutes = Number.isFinite(rawTimeout)
				? Math.min(MAX_TIMEOUT_MINUTES, Math.max(1, Math.round(rawTimeout)))
				: DEFAULT_TIMEOUT_MINUTES;
			let timeoutSeconds = timeoutMinutes * 60;
			let budgetNote = "";
			const remaining = options.remainingMs?.();
			if (typeof remaining === "number" && Number.isFinite(remaining)) {
				const budget = Math.floor((remaining - TURN_REPLY_RESERVE_SECONDS * 1000) / 1000);
				if (budget < MIN_DELEGATE_TIMEOUT_SECONDS) {
					return {
						content: [
							{
								type: "text" as const,
								text: `本轮对话剩余时间不足（约 ${Math.max(0, Math.round(remaining / 1000))} 秒），这次没有启动工作 Agent。请直接告诉对方稍后重试，或把任务拆小一点。`,
							},
						],
						details: {} as Record<string, unknown>,
					};
				}
				if (budget < timeoutSeconds) {
					timeoutSeconds = budget;
					budgetNote = `（受本轮对话时限约束，最多等待 ${timeoutSeconds} 秒）`;
				}
			}
			const logPath = join(getAssistantDir(agentDir), "chat-work", `${ulid(now)}.log`);
			const contacts = renderPeopleAliasesForPrompt(agentDir, agentDir);
			const prompt = [
				`你是用户的工作 Agent（${agent.label}）。请直接完成下面交给你的任务，不要只给建议：`,
				"- 需要查资料、命令、文件或远程主机时直接执行并核实；不要凭猜测下结论。",
				"- 优先选择可回滚、影响可控的做法，保留关键证据（命令输出摘要、文件路径、链接或失败原因）。",
				...(contacts
					? [
							"- 给同事发邮件或汇报时使用尊称，严禁直呼同事全名；优先用同事称呼参考里的称呼，不确定时用「姓 + 老师」。",
							`同事称呼参考：\n${contacts}`,
						]
					: []),
				fullAuto
					? "- 当前 Full Auto 已开启：一般高风险操作已授权由你自行判断执行并记录依据；但极其危险的命令（如 rm -rf、格式化磁盘、关机/重启、批量删除数据库等）即使 Full Auto 也必须跳过执行，原样报告命令等待用户确认，不要换写法绕过。"
					: "- 按当前工作 Agent 的权限策略执行；如果确实需要用户确认或提供信息，明确说明卡点。",
				"- 最后用简洁中文汇报结果：做了什么、关键结果/证据、还有什么没完成。",
				"",
				"任务：",
				task,
			].join("\n");
			const run = options.run ?? runDelegatedWork;
			const approved = process.env.TON_APPROVED_DELEGATE === "1" || options.approved === true;
			let result: ShuiDelegateRunResult;
			try {
				result = await run({
					agent,
					agentDir,
					prompt,
					cwd,
					timeoutSeconds,
					logPath,
					fullAuto,
					approved,
					...(signal ? { signal } : {}),
				});
			} catch (error) {
				result = {
					ok: false,
					status: "spawn failed",
					error: error instanceof Error ? error.message : String(error),
				};
			}
			const output = stripAgentNoise(result.output ?? "");
			const tail = output.length > 2000 ? output.slice(-2000) : output;
			const text = result.ok
				? output
					? `工作 Agent（${agent.label}）已完成：\n${output}`
					: `工作 Agent（${agent.label}）已完成，但没有返回文本输出。`
				: result.status === "timeout"
					? `工作 Agent（${agent.label}）超时：等待 ${timeoutSeconds} 秒后已停止${budgetNote}。${tail ? `\n中断前输出：\n${tail}` : "没有返回文本输出。"}`
					: `工作 Agent（${agent.label}）执行失败（${result.status}）：${(result.error ?? "未知错误").slice(-2000)}${tail ? `\n\n执行日志：\n${tail}` : ""}`;
			return {
				content: [{ type: "text" as const, text: text.slice(0, 8000) }],
				details: { agent: agent.id, ok: result.ok, status: result.status, log_path: logPath } as Record<
					string,
					unknown
				>,
			};
		},
	});
}
