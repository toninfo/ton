/**
 * CLI / hook entrypoint used to enforce the CIFS shell redline for external coding agents.
 *
 * Protocols:
 * - Claude Code / Codex PreToolUse hook JSON on stdin (exit 2 + stderr blocks the tool).
 * - Cursor preToolUse hook JSON on stdin (`--cursor`, stdout JSON permission decision).
 * - OpenCode plugin (`--command` + `--cwd`).
 * - `$SHELL` wrapper (`--wrap-shell ...`) and PATH tool shims (`--exec-tool ...`).
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { checkShellCommand } from "../../core/cifs-safety.ts";
import { checkCriticalDangerCommand, isDangerGuardEnabled } from "../../core/danger-safety.ts";

interface GuardOptions {
	command?: string;
	cwd?: string;
	cursor: boolean;
	wrapShell: boolean;
	shellArgs?: string[];
	execTool?: { real: string; name: string; args: string[] };
}

function parseArgs(args: string[]): GuardOptions {
	const options: GuardOptions = { cursor: false, wrapShell: false };
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--cursor") options.cursor = true;
		else if (arg === "--wrap-shell") {
			options.wrapShell = true;
			options.shellArgs = args.slice(i + 1);
			break;
		} else if (arg === "--exec-tool") {
			options.execTool = { real: args[i + 1], name: args[i + 2], args: args.slice(i + 3) };
			break;
		} else if (arg === "--command") options.command = args[++i];
		else if (arg === "--cwd") options.cwd = args[++i];
	}
	return options;
}

function readStdin(): string {
	if (process.stdin.isTTY) return "";
	try {
		return readFileSync(0, "utf8");
	} catch {
		return "";
	}
}

function shellQuote(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function blockedCommand(toolName: string, toolInput: Record<string, unknown>): string | undefined {
	if (["Bash", "Shell", "bash", "shell", "exec_command"].includes(toolName)) {
		return typeof toolInput.command === "string" ? toolInput.command : undefined;
	}
	if (toolName === "Grep" || toolName === "Glob" || toolName === "grep" || toolName === "glob") {
		const rawPath =
			typeof toolInput.path === "string"
				? toolInput.path
				: typeof toolInput.folder === "string"
					? toolInput.folder
					: ".";
		const path =
			rawPath === "~" || rawPath.startsWith("~/") ? rawPath.replace(/^~/, process.env.HOME ?? "") : rawPath;
		return `grep -r x ${shellQuote(path)}`;
	}
	return undefined;
}

function extractHookInput(raw: string): {
	skip?: boolean;
	command?: string;
	cwd?: string;
} {
	if (!raw.trim()) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== "object") return {};
	const record = parsed as Record<string, unknown>;
	const toolName = typeof record.tool_name === "string" ? record.tool_name : "";
	if (
		toolName &&
		!["Bash", "Shell", "bash", "shell", "exec_command", "Grep", "Glob", "grep", "glob"].includes(toolName)
	) {
		return { skip: true };
	}
	const toolInput =
		record.tool_input && typeof record.tool_input === "object" ? (record.tool_input as Record<string, unknown>) : {};
	const cwd =
		typeof record.cwd === "string"
			? record.cwd
			: typeof toolInput.working_directory === "string"
				? toolInput.working_directory
				: undefined;
	return { command: blockedCommand(toolName || "Bash", toolInput), cwd };
}

function emitCursor(allow: boolean, reason = ""): number {
	if (allow) process.stdout.write(`${JSON.stringify({ permission: "allow" })}\n`);
	else process.stdout.write(`${JSON.stringify({ permission: "deny", user_message: reason })}\n`);
	return 0;
}

function deny(cursor: boolean, reason: string): number {
	if (cursor) return emitCursor(false, reason);
	process.stderr.write(`${reason}\n`);
	return 2;
}

function checkDanger(command: string): string | undefined {
	if (!isDangerGuardEnabled()) return undefined;
	const danger = checkCriticalDangerCommand(command);
	if (!danger) return undefined;
	return `${danger}。该命令需要用户确认，请停止执行并在结果中明确报告这条命令，不要尝试改写绕过。`;
}

function runWrappedShell(shellArgs: string[]): number | Promise<number> {
	let commandIndex = -1;
	for (let i = 0; i < shellArgs.length; i += 1) {
		const arg = shellArgs[i];
		if (arg === "--") break;
		if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
			commandIndex = i + 1;
			break;
		}
		if (!arg.startsWith("-")) break;
	}
	if (commandIndex >= 0 && commandIndex < shellArgs.length) {
		const danger = checkDanger(shellArgs[commandIndex] ?? "");
		if (danger) return deny(false, danger);
		const check = checkShellCommand(shellArgs[commandIndex], process.cwd());
		if (!check.ok) return deny(false, check.reason);
	}
	const realShell = process.env.SHUI_REAL_SHELL?.trim() || "/bin/bash";
	const result = spawnSync(realShell, shellArgs, {
		stdio: "inherit",
		env: { ...process.env, SHELL: realShell },
	});
	if (result.error) {
		process.stderr.write(`无法启动 shell：${result.error.message}\n`);
		return 126;
	}
	if (result.signal) return 128;
	return result.status ?? 1;
}

function runRealTool(tool: { real: string; name: string; args: string[] }): number {
	const reconstructed = [tool.name, ...tool.args.map(shellQuote)].join(" ");
	const danger = checkDanger(reconstructed);
	if (danger) return deny(false, danger);
	const check = checkShellCommand(reconstructed, process.cwd());
	if (!check.ok) return deny(false, check.reason);
	const result = spawnSync(tool.real, tool.args, { stdio: "inherit" });
	if (result.error) {
		process.stderr.write(`无法执行 ${tool.name}：${result.error.message}\n`);
		return 126;
	}
	if (result.signal) return 128;
	return result.status ?? 1;
}

export async function runShellGuardCommand(args: string[]): Promise<number> {
	const options = parseArgs(args);
	if (options.wrapShell && options.shellArgs) return runWrappedShell(options.shellArgs);
	if (options.execTool) return runRealTool(options.execTool);
	let command = options.command;
	let cwd = options.cwd;
	let skipped = false;
	if (command === undefined) {
		const hook = extractHookInput(readStdin());
		if (hook.skip) skipped = true;
		command = hook.command;
		cwd = cwd ?? hook.cwd;
	}
	if (skipped) return options.cursor ? emitCursor(true) : 0;
	if (typeof command !== "string" || command.trim() === "") {
		return deny(options.cursor, "CIFS 安全拦截：无法读取 shell 命令，拒绝执行");
	}
	const danger = checkDanger(command);
	if (danger) return deny(options.cursor, danger);
	const result = checkShellCommand(command, cwd);
	if (result.ok) return options.cursor ? emitCursor(true) : 0;
	return deny(options.cursor, result.reason);
}
