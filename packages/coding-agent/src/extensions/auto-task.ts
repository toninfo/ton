//! Generic auto-task runner: spawn a tool-enabled ton prompt, capture its log, enforce a timeout,
//! and (optionally) notify after it finishes. Callers supply the task context; the agent decides
//! whether it can complete the work.

import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { spawnProcess, waitForChildProcess } from "../utils/child-process.ts";
import { killProcessTree } from "../utils/shell.ts";
import { tonCommand } from "../utils/ton-command.ts";

const LOG_LIMIT = 5 * 1024 * 1024;
const TAIL_LIMIT = 4096;

export interface AutoTaskCommand {
	file: string;
	args: string[];
	/** `stdin` (default) writes the prompt to the child's stdin; `arg` means args already contains it. */
	promptMode?: "stdin" | "arg";
}

export interface AutoTask {
	name: string;
	agentDir: string;
	cwd: string;
	prompt: string;
	timeoutSeconds: number;
	logPath: string;
	/** Extra environment for the child (for example a repair-run marker). */
	env?: Record<string, string>;
	/** External coding agent; omitted means the built-in ton agent. */
	command?: AutoTaskCommand;
	/** Optional cancellation hook; kills the child process tree. */
	signal?: AbortSignal;
	/** Called right after the child process starts, for run tracking / stop controls. */
	onSpawn?: (pid: number) => void;
}

export interface AutoTaskResult {
	ok: boolean;
	status: string;
	error?: string;
}

/** Run one auto task synchronously; never throws for agent failures. */
export async function runAutoTask(task: AutoTask): Promise<AutoTaskResult> {
	mkdirSync(dirname(task.logPath), { recursive: true, mode: 0o700 });
	const log = createWriteStream(task.logPath, { flags: "a", mode: 0o600 });
	let written = 0;
	const write = (text: string) => {
		if (written >= LOG_LIMIT) return;
		const room = LOG_LIMIT - written;
		const part = text.length > room ? text.slice(0, room) : text;
		written += part.length;
		log.write(part);
		if (written >= LOG_LIMIT) log.write("\n[log truncated at 5 MB]\n");
	};
	let timedOut = false;
	let aborted = false;
	let code: number | null = null;
	let errorText = "";
	try {
		const [defaultFile, ...defaultArgs] = tonCommand();
		const command = task.command;
		const child = spawnProcess(
			command?.file ?? defaultFile,
			command?.args ?? [...defaultArgs, "-p", "--no-session", "--no-approve", "--name", task.name],
			{
				cwd: task.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
				detached: process.platform !== "win32",
				env: { ...process.env, TON_CODING_AGENT_DIR: task.agentDir, ...task.env },
			},
		);
		if (child.pid) task.onSpawn?.(child.pid);
		const abortHandler = (): void => {
			aborted = true;
			if (child.pid) killProcessTree(child.pid);
		};
		if (task.signal) {
			if (task.signal.aborted) abortHandler();
			else task.signal.addEventListener("abort", abortHandler, { once: true });
		}
		child.stdout?.on("data", (chunk: Buffer) => write(chunk.toString("utf8")));
		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			errorText = (errorText + text).slice(-TAIL_LIMIT);
			write(text);
		});
		child.stdin?.on("error", () => {});
		child.stdin?.end(command?.promptMode === "arg" ? undefined : task.prompt);
		const timer = setTimeout(() => {
			timedOut = true;
			if (child.pid) killProcessTree(child.pid);
		}, task.timeoutSeconds * 1000);
		try {
			code = await waitForChildProcess(child);
		} finally {
			clearTimeout(timer);
			task.signal?.removeEventListener("abort", abortHandler);
		}
	} catch (error) {
		errorText = error instanceof Error ? error.message : String(error);
	} finally {
		// Wait for the buffered log to reach the file: callers may read it as soon as this resolves.
		await new Promise<void>((resolve) => log.end(resolve));
	}
	if (aborted) return { ok: false, status: "cancelled", error: "cancelled" };
	if (timedOut) return { ok: false, status: "timeout", error: `timed out after ${task.timeoutSeconds}s` };
	if (code === 0) return { ok: true, status: "ok" };
	if (code === null) return { ok: false, status: "spawn failed", error: errorText };
	return { ok: false, status: `exit ${code}`, error: errorText };
}

export interface AutoTaskNotice {
	title: string;
	body: string;
	urgency: "P0" | "P1" | "P2" | "P3";
	key: string;
	source: string;
	ref?: string;
	kind?: string;
	agentDir: string;
	/** Also show the inbox item as a bubble (desktop watches the bubble queue). */
	bubble?: boolean;
}

/** Fire-and-forget inbox notice for an auto task outcome. */
export function notifyAutoTask(notice: AutoTaskNotice): void {
	const [command, ...prefix] = tonCommand();
	const args = [
		...prefix,
		"assistant",
		"notify",
		"--title",
		notice.title,
		"--body",
		notice.body,
		"--urgency",
		notice.urgency,
		"--key",
		notice.key,
		"--source",
		notice.source,
	];
	if (notice.ref) args.push("--ref", notice.ref);
	if (notice.kind) args.push("--kind", notice.kind);
	if (notice.bubble) args.push("--bubble");
	const child = spawn(command, args, {
		cwd: notice.agentDir,
		stdio: "ignore",
		detached: process.platform !== "win32",
		windowsHide: true,
		env: { ...process.env, TON_CODING_AGENT_DIR: notice.agentDir },
	});
	child.on("error", () => {});
	child.unref();
}
