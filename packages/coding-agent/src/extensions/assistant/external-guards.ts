/**
 * Per-invocation CIFS shell guards for external coding agents.
 *
 * Nothing here edits global agent config:
 * - Claude Code gets a private settings file via `--settings` (PreToolUse hook).
 * - Cursor gets a private plugin directory via `--plugin-dir` (preToolUse hook).
 * - OpenCode gets a private config file via `OPENCODE_CONFIG` env pointing at a plugin.
 * - All external agents get a scoped PATH shim directory; POSIX agents also get a `$SHELL`
 *   wrapper that checks commands before passing them to the real shell.
 */

import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripGuardEnv } from "../../core/guard-env.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";

export interface ExternalGuardSetup {
	args: string[];
	env: Record<string, string>;
}

function quoteArg(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
	if (process.platform === "win32") return `"${value.replace(/"/g, '\\"')}"`;
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function shellJoin(values: readonly string[]): string {
	return values.map(quoteArg).join(" ");
}

export function guardShellArgv(env: NodeJS.ProcessEnv = process.env): string[] {
	return [...tonCommand(env), "guard-shell"];
}

function guardShellCommand(extra: string[] = [], env: NodeJS.ProcessEnv = process.env): string {
	return shellJoin([...guardShellArgv(env), ...extra]);
}

function writeIfChanged(path: string, text: string, mode = 0o600): void {
	let current = "";
	try {
		if (existsSync(path)) current = readFileSync(path, "utf8");
	} catch {
		current = "";
	}
	if (current === text) return;
	atomicWriteFile(path, text, mode);
}

function guardDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "guards");
}

function isGuardShellPath(shell: string): boolean {
	const normalized = shell.replace(/\\/g, "/").replace(/\/+$/, "");
	return normalized.includes("shui-guard") || normalized.endsWith("/assistant/guards/shell/bash");
}

function realShellPath(env: NodeJS.ProcessEnv): string {
	const shell = env.SHELL?.trim();
	if (shell && !isGuardShellPath(shell) && existsSync(shell)) return shell;
	return process.platform === "win32" ? env.ComSpec?.trim() || "cmd.exe" : "/bin/bash";
}

function resolveTool(name: string, env: NodeJS.ProcessEnv, skipDir: string): string | undefined {
	const pathValue = env.PATH ?? "";
	const dirs = pathValue.split(delimiter).filter(Boolean);
	const extensions =
		process.platform === "win32" ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
	for (const dir of dirs) {
		if (dir === skipDir) continue;
		for (const ext of extensions) {
			const candidate = join(dir, `${name}${ext}`);
			try {
				if (!statSync(candidate).isFile()) continue;
				if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
				return candidate;
			} catch {
				// Try the next PATH entry.
			}
		}
	}
	return undefined;
}

function writePathShims(binDir: string, env: NodeJS.ProcessEnv): string[] {
	const tools = ["grep", "egrep", "fgrep", "find", "ssh", "sudo"];
	const argv = guardShellArgv(env);
	const argsPrefix = shellJoin([...argv, "--exec-tool"]);
	for (const name of tools) {
		const real = resolveTool(name, env, binDir);
		if (!real) continue;
		if (process.platform === "win32") {
			const content = `@echo off\r\n${quoteArg(process.execPath)} ${argsPrefix} ${quoteArg(real)} ${name} %*\r\n`;
			writeIfChanged(join(binDir, `${name}.cmd`), content, 0o644);
		} else {
			const content = `#!/bin/sh\nexec ${argsPrefix} ${quoteArg(real)} ${name} "$@"\n`;
			writeIfChanged(join(binDir, name), content, 0o755);
		}
	}
	return [binDir];
}

function writeShellWrapper(guardRoot: string, env: NodeJS.ProcessEnv): string | undefined {
	if (process.platform === "win32") return undefined;
	// Keep basename "bash": agents that pick flags from $SHELL still pass bash-style -lc/-c args.
	const path = join(guardRoot, "shell", "bash");
	const content = `#!/bin/sh\nexec ${guardShellCommand(["--wrap-shell"], env)} "$@"\n`;
	writeIfChanged(path, content, 0o755);
	return path;
}

function prepareClaudeGuard(guardRoot: string, env: NodeJS.ProcessEnv): string[] {
	const path = join(guardRoot, "claude-settings.json");
	const hook = {
		type: "command",
		command: guardShellCommand([], env),
		timeout: 30,
	};
	const settings = {
		hooks: {
			PreToolUse: ["Bash", "Grep", "Glob"].map((matcher) => ({ matcher, hooks: [hook] })),
		},
	};
	writeIfChanged(path, `${JSON.stringify(settings, null, 2)}\n`);
	return ["--settings", path];
}

function prepareCursorGuard(guardRoot: string, env: NodeJS.ProcessEnv): string[] {
	const pluginDir = join(guardRoot, "cursor-plugin");
	const manifestPath = join(pluginDir, ".cursor-plugin", "plugin.json");
	const hooksPath = join(pluginDir, "hooks", "hooks.json");
	writeIfChanged(
		manifestPath,
		`${JSON.stringify(
			{
				name: "shui-cifs-guard",
				version: "1.0.0",
				description: "Block recursive scans that cross CIFS mounts.",
				hooks: "./hooks/hooks.json",
			},
			null,
			2,
		)}\n`,
	);
	writeIfChanged(
		hooksPath,
		`${JSON.stringify(
			{
				version: 1,
				hooks: {
					preToolUse: [
						{
							command: guardShellCommand(["--cursor"], env),
							matcher: "Shell",
							timeout: 30,
							failClosed: true,
						},
					],
				},
			},
			null,
			2,
		)}\n`,
	);
	return ["--plugin-dir", pluginDir];
}

function prepareOpenCodeGuard(guardRoot: string, env: NodeJS.ProcessEnv): Record<string, string> {
	const pluginPath = join(guardRoot, "opencode-plugin.js");
	const configPath = join(guardRoot, "opencode-config.json");
	const argv = guardShellArgv(env);
	const plugin = `import { spawnSync } from "node:child_process";

const GUARD = ${JSON.stringify(argv)};

async function guardBash(input, output) {
\tif (input?.tool !== "bash" && input?.tool !== "shell") return;
\tconst command = output?.args?.command;
\tif (typeof command !== "string" || !command.trim()) return;
\tconst result = spawnSync(GUARD[0], [...GUARD.slice(1), "--command", command, "--cwd", process.cwd()], {
\t\tencoding: "utf8",
\t\ttimeout: 15000,
\t});
\tif (result.error) throw new Error(\`CIFS guard failed: \${result.error.message}\`);
\tif (result.status === 2) throw new Error((result.stderr || "CIFS 安全拦截").trim());
\tif (result.status !== 0) throw new Error(\`CIFS guard failed (exit \${result.status}): \${(result.stderr || "").trim()}\`);
}

export const ShuiCifsGuard = async () => ({ "tool.execute.before": guardBash });
export default ShuiCifsGuard;
`;
	writeIfChanged(pluginPath, plugin);
	writeIfChanged(
		configPath,
		`${JSON.stringify({ $schema: "https://opencode.ai/config.json", plugin: [pathToFileURL(pluginPath).href] }, null, 2)}\n`,
	);
	return { OPENCODE_CONFIG: configPath };
}

function readMcpServers(path: string): Record<string, Record<string, unknown>> {
	try {
		if (!existsSync(path)) return {};
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: unknown };
		if (!parsed || typeof parsed !== "object" || !parsed.mcpServers || typeof parsed.mcpServers !== "object") {
			return {};
		}
		const out: Record<string, Record<string, unknown>> = {};
		for (const [name, value] of Object.entries(parsed.mcpServers as Record<string, unknown>)) {
			if (value && typeof value === "object" && !Array.isArray(value)) {
				out[name] = value as Record<string, unknown>;
			}
		}
		return out;
	} catch {
		return {};
	}
}

/**
 * Build a minimal Claude Code MCP config for background auto tasks: only the built-in ton
 * knowledge MCP and Jenkins MCP are loaded, instead of every MCP server configured for the
 * owner's interactive sessions.
 */
export function prepareClaudeAutoMcpConfig(
	agentDir: string,
	env: NodeJS.ProcessEnv = process.env,
): { path: string; servers: string[] } {
	const homeServers = readMcpServers(join(homedir(), ".claude.json"));
	const tonServers = readMcpServers(join(agentDir, "mcp.json"));
	const servers: Record<string, Record<string, unknown>> = {};
	const tonServer = homeServers["ton-knowledge"] ?? tonServers["ton-knowledge"];
	if (tonServer) {
		servers["ton-knowledge"] = tonServer;
	} else {
		const [file, ...prefix] = tonCommand(env);
		servers["ton-knowledge"] = { command: file, args: [...prefix, "mcp", "serve"] };
	}
	const jenkins = homeServers.jenkins ?? tonServers.jenkins;
	if (jenkins) servers.jenkins = jenkins;
	const path = join(guardDir(agentDir), "claude-auto-mcp.json");
	writeIfChanged(path, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
	return { path, servers: Object.keys(servers) };
}

/** Prepare scoped guard files and return extra args/env for one external agent invocation. */
export function prepareExternalAgentGuard(
	agent: string,
	agentDir: string,
	env: NodeJS.ProcessEnv = process.env,
	fullAuto = false,
	dangerGuard = true,
): ExternalGuardSetup {
	const root = guardDir(agentDir);
	const binDir = join(root, "bin");
	// Start from a clean env so nested agent invocations never stack PATH shims or inherit a
	// leaked danger guard from a parent process.
	const cleanEnv = stripGuardEnv(env);
	writePathShims(binDir, cleanEnv);
	const guardEnv: Record<string, string> = {
		PATH: [binDir, cleanEnv.PATH ?? process.env.PATH ?? ""].filter(Boolean).join(delimiter),
		// Explicit empty value overrides any stale TON_DANGER_GUARD in a merged process.env.
		TON_DANGER_GUARD: fullAuto && dangerGuard ? "1" : "",
		TON_GUARD_BIN: binDir,
	};
	const shell = writeShellWrapper(root, cleanEnv);
	if (shell) {
		guardEnv.SHELL = shell;
		guardEnv.SHUI_REAL_SHELL = realShellPath(cleanEnv);
		guardEnv.TON_GUARD_SHELL = shell;
	}
	const args = (() => {
		switch (agent) {
			case "claude":
				return prepareClaudeGuard(root, env);
			case "cursor":
				return prepareCursorGuard(root, env);
			case "opencode":
				Object.assign(guardEnv, prepareOpenCodeGuard(root, env));
				return [];
			case "codex":
				return [];
			default:
				return [];
		}
	})();
	return { args, env: guardEnv };
}
