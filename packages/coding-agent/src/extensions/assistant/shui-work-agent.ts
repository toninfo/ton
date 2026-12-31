/** Shui chat delegation tool: hand real operations to the configured work Agent in the background. */

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { DANGER_GUARD_ONCE_ENV } from "../../core/guard-env.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { runAutoTask } from "../auto-task.ts";
import { renderPeopleAliasesForPrompt } from "../people-aliases.ts";
import { ulid } from "../time.ts";
import { agentInvocation, type CodingAgentChoice, type ResolvedAgent, resolveCodingAgent } from "./agents.ts";
import { registerChatTask, removeChatTask, updateChatTaskPid } from "./chat-tasks.ts";
import { getAssistantDir } from "./paths.ts";
import { workAgentName } from "./profile/core.ts";
import { DEFAULT_WORK_AGENT_NAME } from "./profile/names.ts";
import { loadSettings } from "./settings.ts";
import type { AssistantSettings } from "./types.ts";

/** Default/maximum wait for a delegated background worker: 60 minutes (3600 seconds). */
export const DEFAULT_TIMEOUT_MINUTES = 60;
export const MAX_TIMEOUT_MINUTES = 60;
const OUTPUT_TAIL_CHARS = 7000;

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

export interface ShuiDelegateWorkerInput {
	taskId: string;
	agentId: string;
	agentLabel: string;
	agentDir: string;
	prompt: string;
	promptPath: string;
	cwd: string;
	timeoutSeconds: number;
	logPath: string;
	fullAuto: boolean;
	approved: boolean;
}

export interface ShuiDelegateToolOptions {
	now?: Date;
	cwd?: string;
	fullAuto?: boolean;
	/** Tests/injectors can mark a task as approved without the process env marker. */
	approved?: boolean;
	/** Tests inject a fake agent/resolved worker. */
	agentOverride?: ResolvedAgent;
	/** Tests inject the detached worker launcher. */
	spawnWorker?: (
		input: ShuiDelegateWorkerInput,
	) => Promise<{ pid?: number; error?: string }> | { pid?: number; error?: string };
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

export async function runDelegatedWork(input: ShuiDelegateRunInput): Promise<ShuiDelegateRunResult> {
	const invocation =
		input.agent.id === "ton"
			? undefined
			: agentInvocation(input.agent.id, input.prompt, {
					agentDir: input.agentDir,
					fullAuto: input.fullAuto,
					dangerGuard: input.approved !== true,
				});
	const tonGuardEnv =
		!invocation && input.fullAuto && input.approved !== true && input.agent.id === "ton"
			? { [DANGER_GUARD_ONCE_ENV]: "1" }
			: undefined;
	const taskEnv = invocation?.env ?? tonGuardEnv;
	const result = await runAutoTask({
		name: "shui-chat-work",
		agentDir: input.agentDir,
		cwd: input.cwd,
		prompt: input.prompt,
		timeoutSeconds: input.timeoutSeconds,
		logPath: input.logPath,
		...(invocation ? { command: { file: invocation.file, args: invocation.args, promptMode: "arg" as const } } : {}),
		...(taskEnv ? { env: taskEnv } : {}),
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

export function formatDelegateResult(
	result: ShuiDelegateRunResult,
	agentLabel: string,
	timeoutSeconds: number,
	workName = DEFAULT_WORK_AGENT_NAME,
): string {
	const output = stripAgentNoise(result.output ?? "");
	const tail = output.length > 2000 ? output.slice(-2000) : output;
	return result.ok
		? output
			? `${workName}（${agentLabel}）已完成：\n${output}`
			: `${workName}（${agentLabel}）已完成，但没有返回文本输出。`
		: result.status === "timeout"
			? `${workName}（${agentLabel}）超时：等待 ${timeoutSeconds} 秒后已停止。${tail ? `\n中断前输出：\n${tail}` : "没有返回文本输出。"}`
			: `${workName}（${agentLabel}）执行失败（${result.status}）：${(result.error ?? "未知错误").slice(-2000)}${tail ? `\n\n执行日志：\n${tail}` : ""}`;
}

export async function runDelegatedWorker(options: {
	agentDir: string;
	agentId?: string;
	prompt: string;
	cwd: string;
	timeoutSeconds: number;
	logPath: string;
	fullAuto: boolean;
	approved: boolean;
}): Promise<{ ok: boolean; status: string; agentId: string; agentLabel: string; text: string }> {
	let settings: AssistantSettings;
	try {
		settings = loadSettings(options.agentDir).settings;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			status: "settings failed",
			agentId: "work",
			agentLabel: DEFAULT_WORK_AGENT_NAME,
			text: `${DEFAULT_WORK_AGENT_NAME}执行失败：读取设置失败：${message}`,
		};
	}
	const workName = settings.workAgentName?.trim() || DEFAULT_WORK_AGENT_NAME;
	let agent: ResolvedAgent;
	try {
		const choice = (options.agentId || settings.codingAgent) as CodingAgentChoice;
		agent = resolveCodingAgent(choice);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			status: "agent unavailable",
			agentId: "work",
			agentLabel: workName,
			text: `${workName}执行失败：没有可用的工作 Agent：${message}`,
		};
	}
	if (!agent.info.available) {
		return {
			ok: false,
			status: "unavailable",
			agentId: agent.id,
			agentLabel: agent.label,
			text: `${workName}（${agent.label}）执行失败：没有找到可执行文件，请在设置里重新选择。`,
		};
	}
	let result: ShuiDelegateRunResult;
	try {
		result = await runDelegatedWork({
			agent,
			agentDir: options.agentDir,
			prompt: options.prompt,
			cwd: options.cwd,
			timeoutSeconds: options.timeoutSeconds,
			logPath: options.logPath,
			fullAuto: options.fullAuto,
			approved: options.approved,
		});
	} catch (error) {
		result = {
			ok: false,
			status: "spawn failed",
			error: error instanceof Error ? error.message : String(error),
		};
	}
	return {
		ok: result.ok,
		status: result.status,
		agentId: agent.id,
		agentLabel: agent.label,
		text: formatDelegateResult(result, agent.label, options.timeoutSeconds, workName),
	};
}

function defaultSpawnWorker(input: ShuiDelegateWorkerInput): { pid?: number; error?: string } {
	try {
		mkdirSync(dirname(input.promptPath), { recursive: true, mode: 0o700 });
		writeFileSync(input.promptPath, input.prompt, { mode: 0o600 });
		const [command, ...prefix] = tonCommand();
		const args = [
			...prefix,
			"assistant",
			"chat",
			"delegate-run",
			"--task-id",
			input.taskId,
			"--agent-id",
			input.agentId,
			"--cwd",
			input.cwd,
			"--timeout-seconds",
			String(input.timeoutSeconds),
			"--log-path",
			input.logPath,
			"--prompt-path",
			input.promptPath,
			...(input.fullAuto ? ["--full-auto"] : []),
			...(input.approved ? ["--approved"] : []),
		];
		const child = spawn(command, args, {
			cwd: input.agentDir,
			stdio: "ignore",
			detached: process.platform !== "win32",
			windowsHide: true,
			env: { ...process.env, TON_CODING_AGENT_DIR: input.agentDir },
		});
		child.on("error", () => {
			try {
				unlinkSync(input.promptPath);
			} catch {
				// Prompt cleanup is best effort.
			}
		});
		child.unref();
		return { pid: child.pid };
	} catch (error) {
		try {
			unlinkSync(input.promptPath);
		} catch {
			// Prompt cleanup is best effort.
		}
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

export function createShuiDelegateTool(agentDir: string, options: ShuiDelegateToolOptions = {}): ToolDefinition {
	const now = options.now ?? new Date();
	const defaultCwd = options.cwd ?? homedir();
	const configuredName = workAgentName(agentDir);
	return defineTool({
		name: "shui_delegate_task",
		label: `交给${configuredName}`,
		description:
			`把写操作或需要实际动手的任务交给${configuredName}（用户配置的工作 Agent，Claude Code/Codex/Ton 等）在后台执行，完成后结果会自动发回对话。` +
			"运行 Python/其它脚本、登录服务器、写代码、改文件或配置、跑测试、发布、改数据库、发邮件等通过它完成；" +
			"只读查询先用你自己的只读 MCP/skills 做，做不到再交给它。把目标、背景、路径/主机、约束和验收要求写清楚；" +
			"后台默认最多等待 60 分钟（3600 秒）；需要等外部构建/排队的任务让它先回报状态，别挂着等，之后用 shui_followup 回访。",
		parameters: Type.Object({
			task: Type.String({
				description: `要${configuredName}完成的具体任务：目标、已知上下文、涉及的主机/路径、约束和期望结果`,
			}),
			cwd: Type.Optional(Type.String({ description: "可选的工作目录绝对路径；不传使用默认目录" })),
			timeout_minutes: Type.Optional(
				Type.Number({
					minimum: 1,
					maximum: MAX_TIMEOUT_MINUTES,
					description: "可选：后台最多等待多少分钟（默认 60，最大 60；不传即 60 分钟 / 3600 秒）",
				}),
			),
		}),
		execute: async (_toolCallId, params) => {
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
			const workName = settings.workAgentName?.trim() || DEFAULT_WORK_AGENT_NAME;
			let agent: ResolvedAgent;
			try {
				agent = options.agentOverride ?? resolveCodingAgent(settings.codingAgent);
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `没有可用的${workName}：${error instanceof Error ? error.message : String(error)}`,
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
							text: `配置的${workName}「${agent.label}」不可用，请在设置里重新选择。`,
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
			// The worker runs detached in the background, so this cap is independent of the chat turn clock.
			const timeoutMinutes = Number.isFinite(rawTimeout)
				? Math.min(MAX_TIMEOUT_MINUTES, Math.max(1, Math.round(rawTimeout)))
				: DEFAULT_TIMEOUT_MINUTES;
			const timeoutSeconds = timeoutMinutes * 60;
			const taskId = `ct-${ulid(now)}`;
			const logPath = join(getAssistantDir(agentDir), "chat-work", `${taskId}.log`);
			const promptPath = join(getAssistantDir(agentDir), "chat-work", `${taskId}.prompt.txt`);
			const contacts = renderPeopleAliasesForPrompt(agentDir, agentDir);
			const prompt = [
				`你是${workName}（用户的工作 Agent，${agent.label}）。请直接完成下面交给你的任务，不要只给建议：`,
				"- 需要查资料、命令、文件或远程主机时直接执行并核实；不要凭猜测下结论。",
				"- 优先选择可回滚、影响可控的做法，保留关键证据（命令输出摘要、文件路径、链接或失败原因）。",
				"- 遇到需要等待外部长时间运行的任务（Jenkins 排队/构建、部署、长跑测试等），不要挂起等待或循环轮询到超时：先查清当前状态（队列位置、构建号、预计耗时），触发/记录好后续查看方式后立即汇报现状并结束，之后由主对话安排回访再查。",
				...(contacts
					? [
							"- 给同事发邮件或汇报时使用尊称，严禁直呼同事全名；优先用同事称呼参考里的称呼，不确定时用「姓 + 老师」。",
							`同事称呼参考：\n${contacts}`,
						]
					: []),
				fullAuto
					? "- 当前全自主已开启：一般高风险操作已授权由你自行判断执行并记录依据；但极其危险的命令（如 rm -rf、格式化磁盘、关机/重启、批量删除数据库等）即使全自主也必须跳过执行，原样报告命令等待用户确认，不要换写法绕过。"
					: "- 按当前工作 Agent 的权限策略执行；如果确实需要用户确认或提供信息，明确说明卡点。",
				"- 最后用简洁中文汇报结果：做了什么、关键结果/证据、还有什么没完成。",
				"",
				"任务：",
				task,
			].join("\n");
			const approved = process.env.TON_APPROVED_DELEGATE === "1" || options.approved === true;
			await registerChatTask(agentDir, {
				id: taskId,
				at: now.toISOString(),
				kind: "task",
				status: "running",
				executor: agent.id === "ton" ? "ton" : "work",
				started_at: now.toISOString(),
				user_text: task.slice(0, 120),
				agent: agent.label,
				timeout_seconds: timeoutSeconds,
				log_path: logPath,
			});
			const spawnWorker = options.spawnWorker ?? defaultSpawnWorker;
			let spawned: { pid?: number; error?: string };
			try {
				spawned = await spawnWorker({
					taskId,
					agentId: agent.id,
					agentLabel: agent.label,
					agentDir,
					prompt,
					promptPath,
					cwd,
					timeoutSeconds,
					logPath,
					fullAuto,
					approved,
				});
			} catch (error) {
				spawned = { error: error instanceof Error ? error.message : String(error) };
			}
			if (spawned.error) {
				await removeChatTask(agentDir, taskId);
				return {
					content: [{ type: "text" as const, text: `启动${workName}失败：${spawned.error}` }],
					details: { agent: agent.id, ok: false, error: spawned.error } as Record<string, unknown>,
				};
			}
			if (spawned.pid) await updateChatTaskPid(agentDir, taskId, spawned.pid);
			const text = `已交给${workName}（${agent.label}）在后台处理（最多等待 ${timeoutSeconds} 秒），完成后结果会自动发到对话里（任务 ${taskId}）。先回复对方已交给${workName}在办即可，不用等它。`;
			return {
				content: [{ type: "text" as const, text }],
				details: { agent: agent.id, ok: true, status: "queued", task_id: taskId, log_path: logPath } as Record<
					string,
					unknown
				>,
			};
		},
	});
}
