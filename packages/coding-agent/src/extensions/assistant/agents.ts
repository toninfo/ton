/**
 * Coding-agent registry: detection, priority resolution and per-agent CLI invocation.
 *
 * Only the agents ton knows how to run unattended are listed. Detection is intentionally cheap
 * (`--version` with a timeout); it never starts a model turn or triggers a login flow.
 */

import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { DANGER_GUARD_ONCE_ENV } from "../../core/guard-env.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { prepareClaudeAutoMcpConfig, prepareExternalAgentGuard } from "./external-guards.ts";

export type CodingAgentId = "claude" | "codex" | "ton" | "opencode" | "cursor";
export type CodingAgentChoice = "auto" | CodingAgentId;

export const CODING_AGENT_ORDER: readonly CodingAgentId[] = ["claude", "codex", "ton", "opencode", "cursor"];

const LABELS: Record<CodingAgentId, string> = {
	claude: "Claude Code",
	codex: "Codex",
	ton: "Ton",
	opencode: "OpenCode",
	cursor: "Cursor Agent",
};

const BINARIES: Record<CodingAgentId, string> = {
	claude: "claude",
	codex: "codex",
	ton: "ton",
	opencode: "opencode",
	cursor: "cursor-agent",
};

export interface CodingAgentInfo {
	id: CodingAgentId;
	label: string;
	binary: string;
	available: boolean;
	version?: string;
	path?: string;
}

export interface ResolveOptions {
	env?: NodeJS.ProcessEnv;
	/** Tests can inject a fixed registry. */
	agents?: CodingAgentInfo[];
	refresh?: boolean;
}

const CACHE_TTL_MS = 60_000;
let cached: { at: number; agents: CodingAgentInfo[] } | undefined;

function versionCommand(id: CodingAgentId, env: NodeJS.ProcessEnv): { file: string; args: string[] } {
	if (id === "ton") {
		const [file, ...prefix] = tonCommand(env);
		return { file, args: [...prefix, "--version"] };
	}
	return { file: BINARIES[id], args: ["--version"] };
}

function which(file: string, env: NodeJS.ProcessEnv): string | undefined {
	if (file.includes("/") || file.includes("\\")) return file;
	const finder = process.platform === "win32" ? "where" : "which";
	const found = spawnSync(finder, [file], { env, encoding: "utf8", timeout: 2000, windowsHide: true });
	const line = String(found.stdout ?? "")
		.split(/\r?\n/)
		.map((value) => value.trim())
		.find(Boolean);
	return found.status === 0 && line ? line : undefined;
}

function detectOne(id: CodingAgentId, env: NodeJS.ProcessEnv): CodingAgentInfo {
	const command = versionCommand(id, env);
	const result = spawnSync(command.file, command.args, {
		env,
		encoding: "utf8",
		timeout: 3000,
		windowsHide: true,
		shell: process.platform === "win32",
	});
	const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
		.split(/\r?\n/)
		.map((value) => value.trim())
		.find(Boolean);
	const available = !result.error && result.status === 0;
	return {
		id,
		label: LABELS[id],
		binary: BINARIES[id],
		available,
		...(available && output ? { version: output.slice(0, 120) } : {}),
		...(available ? { path: which(command.file, env) ?? command.file } : {}),
	};
}

/** Detect installed agents in the configured priority order. */
export function detectCodingAgents(options: ResolveOptions = {}): CodingAgentInfo[] {
	const env = options.env ?? process.env;
	if (!options.refresh && !options.agents && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.agents;
	const agents = options.agents ?? CODING_AGENT_ORDER.map((id) => detectOne(id, env));
	if (!options.agents) cached = { at: Date.now(), agents };
	return agents;
}

export interface ResolvedAgent {
	/** `auto` or the user's explicit choice. */
	choice: CodingAgentChoice;
	id: CodingAgentId;
	label: string;
	info: CodingAgentInfo;
	auto: boolean;
}

/** Resolve `auto` to the first installed agent; an explicit unavailable choice is returned as-is. */
export function resolveCodingAgent(choice: CodingAgentChoice, options: ResolveOptions = {}): ResolvedAgent {
	const agents = detectCodingAgents(options);
	const explicit = choice !== "auto" ? agents.find((agent) => agent.id === choice) : undefined;
	const picked =
		explicit ?? agents.find((agent) => agent.available) ?? agents.find((agent) => agent.id === "ton") ?? agents[0];
	if (!picked) throw new Error("no coding agents configured");
	return {
		choice,
		id: picked.id,
		label: picked.label,
		info: picked,
		auto: choice === "auto",
	};
}

export function codingAgentLabel(choice: CodingAgentChoice, options: ResolveOptions = {}): string {
	return resolveCodingAgent(choice, options).label;
}

export interface AgentInvocation {
	file: string;
	args: string[];
	/** Extra environment for the one-shot agent process (scoped CIFS guards). */
	env?: Record<string, string>;
}

export interface InvocationOptions {
	env?: NodeJS.ProcessEnv;
	/** Claude Code only: pre-approve these tools for the unattended Zentao flow. */
	allowedTools?: readonly string[];
	/** Headless auto task: request machine-readable output so token usage can be recorded. */
	usageJson?: boolean;
	/** Assistant data directory; when set, external agents get a scoped CIFS shell guard. */
	agentDir?: string;
	/** Full Auto: bypass external agent approval prompts where the CLI supports it. */
	fullAuto?: boolean;
	/** Block catastrophic commands in external work agents unless this specific task was approved. */
	dangerGuard?: boolean;
	/** Background auto task: for Claude Code load only the minimal ton + Jenkins MCP config. */
	autoMcp?: boolean;
}

/** Build a one-shot, unattended invocation for the configured agent. */
export function agentInvocation(id: CodingAgentId, prompt: string, options: InvocationOptions = {}): AgentInvocation {
	const env = options.env ?? process.env;
	const guard =
		options.agentDir && id !== "ton"
			? prepareExternalAgentGuard(
					id,
					options.agentDir,
					env,
					options.fullAuto === true,
					options.dangerGuard !== false,
				)
			: undefined;
	const guardArgs = guard?.args ?? [];
	const guardEnv = guard?.env;
	const withEnv = <T extends AgentInvocation>(invocation: T): T =>
		guardEnv ? { ...invocation, env: guardEnv } : invocation;
	switch (id) {
		case "claude": {
			const args = [
				"-p",
				"--permission-mode",
				options.fullAuto ? "bypassPermissions" : "auto",
				"--no-session-persistence",
			];
			if (options.usageJson) args.push("--output-format", "json");
			if (options.autoMcp && options.agentDir) {
				const mcp = prepareClaudeAutoMcpConfig(options.agentDir, env);
				args.push("--strict-mcp-config", "--mcp-config", mcp.path);
			}
			if (options.allowedTools && options.allowedTools.length > 0) {
				args.push(`--allowedTools=${options.allowedTools.join(",")}`);
			}
			args.push(...guardArgs, prompt);
			return withEnv({ file: BINARIES.claude, args });
		}
		case "codex":
			return withEnv({
				file: BINARIES.codex,
				args: [
					"-a",
					"never",
					"-s",
					options.fullAuto ? "danger-full-access" : "workspace-write",
					...guardArgs,
					"exec",
					"--skip-git-repo-check",
					...(options.usageJson ? ["--json"] : []),
					prompt,
				],
			});
		case "opencode":
			return withEnv({
				file: BINARIES.opencode,
				args: ["run", "--auto", ...guardArgs, ...(options.usageJson ? ["--format", "json"] : []), prompt],
			});
		case "cursor":
			return withEnv({
				file: BINARIES.cursor,
				args: ["-p", "--force", ...guardArgs, ...(options.usageJson ? ["--output-format", "json"] : []), prompt],
			});
		case "ton": {
			const [file, ...prefix] = tonCommand(env);
			return {
				file,
				args: [...prefix, "-p", "--no-session", "--no-approve", prompt],
				...(options.fullAuto && options.dangerGuard !== false ? { env: { [DANGER_GUARD_ONCE_ENV]: "1" } } : {}),
			};
		}
	}
}

/** Human-readable name for logs and UI. */
export function agentLabel(id: CodingAgentId): string {
	return LABELS[id] ?? id;
}

/** Basename helper for displaying the selected binary without exposing the whole path in titles. */
export function agentBinaryName(id: CodingAgentId): string {
	return basename(BINARIES[id]);
}
