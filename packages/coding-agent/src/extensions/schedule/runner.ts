import { spawn } from "node:child_process";
import { createWriteStream, existsSync, unlinkSync, type WriteStream } from "node:fs";
import { spawnProcess, waitForChildProcess } from "../../utils/child-process.ts";
import { killProcessTree } from "../../utils/shell.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { agentInvocation, resolveCodingAgent } from "../assistant/agents.ts";
import { workAgentName } from "../assistant/profile/core.ts";
import { DEFAULT_WORK_AGENT_NAME } from "../assistant/profile/names.ts";
import { loadSettings as loadAssistantSettings } from "../assistant/settings.ts";
import { notifyAutoTask, runAutoTask } from "../auto-task.ts";
import { toStored } from "../time.ts";
import { getRepairLogPath, getRunLogPaths } from "./paths.ts";
import { claimRepair, finishRepair, RepairSkip } from "./repair.ts";
import { ScheduleStore } from "./store.ts";
import type { Job, Run } from "./types.ts";

const TAIL_BYTES = 16 * 1024;
const LOG_LIMIT = 5 * 1024 * 1024;

function appendTail(current: string, chunk: string): string {
	const next = current + chunk;
	return next.length > TAIL_BYTES ? next.slice(next.length - TAIL_BYTES) : next;
}

function logWriter(path: string): { stream: WriteStream; write: (chunk: string) => void; close: () => void } {
	const stream = createWriteStream(path, { flags: "a", mode: 0o600 });
	let written = 0;
	return {
		stream,
		write(chunk: string) {
			if (written >= LOG_LIMIT) return;
			const room = LOG_LIMIT - written;
			const text = chunk.length > room ? chunk.slice(0, room) : chunk;
			written += text.length;
			stream.write(text);
			if (written >= LOG_LIMIT) stream.write("\n[log truncated at 5 MB]\n");
		},
		close() {
			stream.end();
		},
	};
}

function dropRun(store: ScheduleStore, runId: number, logs: { out: string; err: string }): void {
	store.deleteRun(runId);
	for (const path of [logs.out, logs.err]) {
		try {
			if (existsSync(path)) unlinkSync(path);
		} catch {
			// Best-effort cleanup; the run row is already gone.
		}
	}
}

function agentArgs(job: Job): string[] {
	const args = ["-p"];
	if (job.sessionId) args.push("--session-id", job.sessionId);
	else args.push("--no-session");
	args.push("--name", job.name, job.approve ? "--approve" : "--no-approve");
	if (job.model) args.push("--model", job.model);
	if (job.thinking) args.push("--thinking", job.thinking);
	if (job.noTools) args.push("--no-tools");
	else if (job.tools) args.push("--tools", job.tools);
	return args;
}

interface JobInvocation {
	file: string;
	args: string[];
	/** Written to stdin; absent when the prompt is already part of the arguments. */
	stdin?: string;
	env?: Record<string, string>;
}

function tonInvocation(job: Job, prompt: string): JobInvocation {
	const [file, ...prefix] = tonCommand();
	return { file, args: [...prefix, ...agentArgs(job)], stdin: prompt };
}

function workAgentInvocation(job: Job, agentDir: string, prompt: string): JobInvocation {
	const settings = loadAssistantSettings(agentDir).settings;
	const agent = resolveCodingAgent(settings.codingAgent);
	if (!agent.info.available) {
		const workName = settings.workAgentName?.trim() || DEFAULT_WORK_AGENT_NAME;
		throw new Error(`配置的${workName}「${agent.label}」不可用（没有找到可执行文件）`);
	}
	if (agent.id === "ton") return tonInvocation(job, prompt);
	const invocation = agentInvocation(agent.id, prompt, { agentDir, autoMcp: true });
	return { file: invocation.file, args: invocation.args, env: invocation.env };
}

const AUTO_ROUTE_TIMEOUT_MS = 30_000;

function autoRoutePrompt(job: Job, prompt: string, workName = DEFAULT_WORK_AGENT_NAME): string {
	return [
		`你是 ton 的任务调度判断器。下面是一个定时任务，请判断它应该由你自己（Ton Agent）完成，还是交给${workName}（工作 Agent，通常是 Claude Code 等完整编码 Agent）完成。`,
		"",
		`优先交给${workName}：需要读写或修改代码/仓库文件、运行测试或构建、调试、跨文件工程改动、Git/部署/系统配置操作、复杂多步骤实现、需要完整编码工具链的工作。`,
		"优先由 Ton Agent 自己完成：简单提醒/查询/总结、少量命令或只读检查、短文案、问答、通知等轻量任务。",
		"",
		"只输出一个 JSON 对象，不要解释、不要代码块：",
		'{"executor":"ton"或"work","reason":"一句话理由"}',
		"",
		`任务名称：${job.name}`,
		`工作目录：${job.cwd}`,
		`任务内容：\n${prompt.slice(0, 6000)}`,
	].join("\n");
}

function parseAutoRoute(raw: string): { executor: "ton" | "work"; reason: string } | undefined {
	const match = /\{[^{}]*"executor"\s*:\s*"(ton|work)"[^{}]*\}/i.exec(raw);
	if (!match) return undefined;
	try {
		const record = JSON.parse(match[0]) as { executor?: unknown; reason?: unknown };
		if (record.executor !== "ton" && record.executor !== "work") return undefined;
		return {
			executor: record.executor,
			reason: typeof record.reason === "string" ? record.reason.trim().slice(0, 200) : "",
		};
	} catch {
		return undefined;
	}
}

/** In auto mode the built-in ton agent (no tools) decides ton vs the configured work Agent. */
async function decideAutoExecutor(
	job: Job,
	agentDir: string,
	prompt: string,
): Promise<{ executor: "ton" | "work"; reason: string }> {
	const [file, ...prefix] = tonCommand();
	const child = spawnProcess(file, [...prefix, "-p", "--no-session", "--no-approve", "--no-tools"], {
		cwd: job.cwd,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		detached: false,
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir, TON_SCHEDULE_JOB_ID: job.id },
	});
	let stdout = "";
	let stderr = "";
	let timedOut = false;
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout = appendTail(stdout, chunk.toString("utf8"));
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr = appendTail(stderr, chunk.toString("utf8"));
	});
	child.stdin?.on("error", () => {});
	child.stdin?.end(autoRoutePrompt(job, prompt, workAgentName(agentDir)));
	const timer = setTimeout(() => {
		timedOut = true;
		if (child.pid) killProcessTree(child.pid);
	}, AUTO_ROUTE_TIMEOUT_MS);
	let code: number | null = null;
	try {
		code = await waitForChildProcess(child);
	} catch (error) {
		stderr = `${stderr}\n${error instanceof Error ? error.message : String(error)}`;
	} finally {
		clearTimeout(timer);
	}
	const decision = parseAutoRoute(stdout);
	if (timedOut) return { executor: "ton", reason: "auto route timed out; fallback to ton" };
	if (code !== 0 || !decision) {
		const detail = (stderr || stdout).trim().replace(/\s+/g, " ").slice(0, 160);
		return { executor: "ton", reason: `auto route failed${detail ? `: ${detail}` : ""}; fallback to ton` };
	}
	return decision;
}

/** Resolve the job executor, including the auto decision made by the built-in ton agent. */
async function jobInvocation(
	job: Job,
	agentDir: string,
	prompt: string,
	note: (line: string) => void,
): Promise<JobInvocation> {
	let executor = job.executor;
	if (executor === "auto") {
		const decision = await decideAutoExecutor(job, agentDir, prompt);
		executor = decision.executor;
		note(`[dispatch] auto -> ${executor}${decision.reason ? ` (${decision.reason})` : ""}\n`);
	}
	if (executor === "work") {
		try {
			return workAgentInvocation(job, agentDir, prompt);
		} catch (error) {
			if (job.executor === "auto") {
				note(
					`[dispatch] work agent unavailable, fallback to ton: ${error instanceof Error ? error.message : String(error)}\n`,
				);
				return tonInvocation(job, prompt);
			}
			throw error;
		}
	}
	return tonInvocation(job, prompt);
}

/** Start the wrapper that owns one run; used by `run-due` after the claim commits. */
export function spawnDetachedExecute(agentDir: string, runId: number): void {
	const [command, ...prefix] = tonCommand();
	const child = spawn(command, [...prefix, "schedule", "execute", String(runId)], {
		cwd: agentDir,
		stdio: "ignore",
		detached: process.platform !== "win32",
		windowsHide: true,
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.on("error", () => {});
	child.unref();
}

interface GateResult {
	send: boolean;
	prompt: string;
	reason: string;
}

/** Run the executable gate with JSON on stdin and one JSON object on stdout. */
async function runGate(agentDir: string, job: Job, run: Run): Promise<GateResult> {
	if (!job.script) throw new Error("gated schedule has no script");
	const input = JSON.stringify({
		schema: 1,
		job: { id: job.id, name: job.name },
		trigger: { scheduled_for: run.scheduledFor, now: toStored(new Date()) },
		last: { status: job.lastStatus, finished_at: job.lastRunAt },
	});
	const child = spawnProcess(job.script, job.scriptArgs, {
		cwd: job.cwd,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir, TON_SCHEDULE_JOB_ID: job.id },
	});
	let stdout = "";
	let stderr = "";
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		if (child.pid) killProcessTree(child.pid);
	}, job.scriptTimeoutSeconds * 1000);
	try {
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = appendTail(stdout, chunk.toString("utf8"));
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = appendTail(stderr, chunk.toString("utf8"));
		});
		child.stdin?.on("error", () => {});
		child.stdin?.end(input);
		const code = await waitForChildProcess(child);
		if (timedOut) throw new Error(`gate timed out after ${job.scriptTimeoutSeconds}s`);
		if (code !== 0) throw new Error(`gate exit ${code}: ${stderr.trim().slice(0, 500)}`);
		let value: unknown;
		try {
			value = JSON.parse(stdout.trim());
		} catch {
			throw new Error(`gate did not print JSON: ${stdout.trim().slice(0, 200)}`);
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("gate JSON must be an object");
		const record = value as Record<string, unknown>;
		const send = record.send === true;
		const prompt = typeof record.prompt === "string" ? record.prompt.trim() : "";
		const reason = typeof record.reason === "string" ? record.reason.trim() : "";
		if (send && !prompt && !job.prompt.trim()) throw new Error("gate sent true without a prompt");
		return { send, prompt, reason };
	} finally {
		clearTimeout(timer);
	}
}

/** Execute one queued run synchronously and persist its result. */
export async function executeRun(agentDir: string, runId: number): Promise<Run> {
	const store = ScheduleStore.open(agentDir);
	let oneShotJobId: string | undefined;
	try {
		const run = store.getRun(runId);
		if (!run) throw new Error(`no such run: ${runId}`);
		if (run.status !== "queued") throw new Error(`run ${runId} is ${run.status}, not queued`);
		const job = store.getJob(run.jobId);
		if (!job) {
			store.updateRun(runId, { status: "error", finishedAt: toStored(new Date()), error: "schedule was deleted" });
			throw new Error("schedule was deleted");
		}
		if (job.oneShot) oneShotJobId = job.id;
		const now = new Date();
		store.updateRun(runId, { status: "running", startedAt: toStored(now) });

		const started = Date.now();
		const logs = getRunLogPaths(agentDir, job.id, runId);
		const out = logWriter(logs.out);
		const err = logWriter(logs.err);
		let outputTail = "";
		let errorTail = "";
		let timedOut = false;
		let child: ReturnType<typeof spawnProcess> | undefined;

		try {
			let prompt = job.prompt;
			let gate: string | null = null;
			if (job.kind === "gated") {
				const decision = await runGate(agentDir, job, run);
				gate = decision.reason || (decision.send ? "send" : "skip");
				if (!decision.send) {
					dropRun(store, runId, logs);
					store.markJobCheck(job.id, new Date(), gate);
					store.clearResolvedGateError(job.id);
					return {
						...run,
						status: "gated",
						gate,
						finishedAt: toStored(new Date()),
						durationMs: Date.now() - started,
					};
				}
				prompt = decision.prompt || job.prompt;
				if (!prompt) throw new Error("gate returned no prompt");
			}
			if (!run.manual && !store.reservePromptCall(runId, now)) {
				dropRun(store, runId, logs);
				store.markJobCheck(job.id, new Date(), "hourly cap (20)");
				return {
					...run,
					status: "capped",
					gate,
					finishedAt: toStored(new Date()),
					durationMs: Date.now() - started,
				};
			}
			if (run.manual) store.updateRun(runId, { sent: true });

			const invocation = await jobInvocation(job, agentDir, prompt, (line) => {
				outputTail = appendTail(outputTail, line);
				out.write(line);
			});
			child = spawnProcess(invocation.file, invocation.args, {
				cwd: job.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
				detached: process.platform !== "win32",
				env: { ...process.env, ...invocation.env, TON_CODING_AGENT_DIR: agentDir, TON_SCHEDULE_JOB_ID: job.id },
			});
			if (child.pid) store.updateRun(runId, { pid: child.pid });
			child.stdout?.on("data", (chunk: Buffer) => {
				const text = chunk.toString("utf8");
				outputTail = appendTail(outputTail, text);
				out.write(text);
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				const text = chunk.toString("utf8");
				errorTail = appendTail(errorTail, text);
				err.write(text);
			});
			child.stdin?.on("error", () => {});
			child.stdin?.end(invocation.stdin);
			const timer = setTimeout(() => {
				timedOut = true;
				if (child?.pid) killProcessTree(child.pid);
			}, job.timeoutSeconds * 1000);
			let code: number | null = null;
			try {
				code = await waitForChildProcess(child);
			} finally {
				clearTimeout(timer);
			}
			const status = timedOut ? "timeout" : code === 0 ? "ok" : "failed";
			store.updateRun(runId, {
				status,
				finishedAt: toStored(new Date()),
				exitCode: code,
				durationMs: Date.now() - started,
				gate,
				outputTail,
				errorTail,
				logPath: logs.out,
				error: timedOut ? `timed out after ${job.timeoutSeconds}s` : code === 0 ? null : `exit ${code}`,
			});
			store.markJobRun(job.id, new Date(), status);
		} catch (error) {
			store.updateRun(runId, {
				status: "error",
				finishedAt: toStored(new Date()),
				durationMs: Date.now() - started,
				outputTail,
				errorTail,
				logPath: logs.out,
				error: error instanceof Error ? error.message : String(error),
			});
			store.markJobRun(job.id, new Date(), "error");
		} finally {
			out.close();
			err.close();
		}
		const result = store.getRun(runId);
		if (!result) throw new Error(`run disappeared: ${runId}`);
		return result;
	} finally {
		if (oneShotJobId) {
			const latest = store.getJob(oneShotJobId);
			if (latest?.enabled) {
				latest.enabled = false;
				latest.updatedAt = toStored(new Date());
				store.saveJob(latest);
			}
		}
		store.close();
	}
}

/** Start a detached repair process; the child claims the run and runs the agent. */
export function spawnDetachedRepair(agentDir: string, runId: number): void {
	const [command, ...prefix] = tonCommand();
	const child = spawn(command, [...prefix, "schedule", "repair", String(runId)], {
		cwd: agentDir,
		stdio: "ignore",
		detached: process.platform !== "win32",
		windowsHide: true,
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.on("error", () => {});
	child.unref();
}

/** Run one repair pass synchronously: claim, run the agent, record the result and fallback notice. */
export async function executeRepair(
	agentDir: string,
	runId: number,
): Promise<{ status: "ok" | "failed" | "skipped"; error?: string }> {
	const store = ScheduleStore.open(agentDir);
	try {
		const run = store.getRun(runId);
		const failedJob = run ? store.getJob(run.jobId) : undefined;
		let claim: ReturnType<typeof claimRepair>;
		try {
			claim = claimRepair(store, runId, new Date());
		} catch (error) {
			if (error instanceof RepairSkip) {
				if (!/already (repaired|running)/.test(error.message)) {
					notifyAutoTask({
						title: `定时任务修复失败：${failedJob?.name ?? "定时任务"}`,
						body: error.message,
						urgency: "P2",
						key: `schedule-repair-${runId}`,
						source: "schedule",
						ref: failedJob?.id,
						agentDir,
					});
				}
				return { status: "skipped", error: error.message };
			}
			throw error;
		}
		const { job, prompt } = claim;
		const result = await runAutoTask({
			name: `repair:${job.name}`,
			agentDir,
			cwd: job.cwd,
			prompt,
			timeoutSeconds: job.timeoutSeconds,
			logPath: getRepairLogPath(agentDir, runId),
			env: { TON_SCHEDULE_REPAIR: String(runId) },
		});
		finishRepair(store, runId, result.ok ? "ok" : "failed", result.ok ? undefined : result.status);
		if (result.ok) {
			notifyAutoTask({
				title: `已自动修复：${job.name}`,
				body: `定时任务 run #${runId} 已修复并验证`,
				urgency: "P3",
				key: `schedule-repair-${runId}-done`,
				source: "schedule",
				ref: job.id,
				agentDir,
			});
		} else {
			const detail = result.error ? ` · ${result.error.slice(-400)}` : "";
			notifyAutoTask({
				title: `定时任务修复失败：${job.name}`,
				body: `${result.status}${detail}`,
				urgency: "P2",
				key: `schedule-repair-${runId}`,
				source: "schedule",
				ref: job.id,
				agentDir,
			});
		}
		return result.ok ? { status: "ok" } : { status: "failed", error: result.status };
	} finally {
		store.close();
	}
}
