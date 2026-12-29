/**
 * MCP and shared-skill wiring for Shui's own pi sessions.
 *
 * Shui gets the same MCP servers and shared skills as the other agents (at least the ton
 * knowledge MCP and Jenkins, plus the servers configured for Claude Code and this ton install).
 * MCP tools are called through codemode; a guard keeps mutating MCP tools out of Shui's own turn
 * so those operations are delegated to the work agent instead.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "../../core/extensions/types.ts";
import { isMcpToolName, validateMcpServerConfig } from "../../core/mcp-servers.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { createCodemodeExtension } from "../codemode/index.ts";
import type { LoadedMcpConfig, McpServerEntry } from "../mcp/config.ts";
import { createMcpExtension } from "../mcp/index.ts";
import { loadSettings } from "./settings.ts";

export const SHUI_MCP_WRITE_REASON =
	"MCP 写操作由工作 Agent 处理：请调用 shui_delegate_task 完成任务，不要直接调用 MCP 写工具。";

/** Servers Claude Code has configured but Shui's own sessions must not load. */
const SHUI_EXCLUDED_MCP_SERVERS = new Set(["nextcloud", "penpot", "silentis", "context7", "prometheus"]);

function isExcludedMcpServer(name: string): boolean {
	return SHUI_EXCLUDED_MCP_SERVERS.has(name.trim().toLowerCase());
}

type ServerConfigMap = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonObject(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function readServerMap(doc: Record<string, unknown>): ServerConfigMap {
	const servers = doc.mcpServers;
	if (!isRecord(servers)) return {};
	const out: ServerConfigMap = {};
	for (const [name, value] of Object.entries(servers)) {
		if (isRecord(value)) out[name] = value;
	}
	return out;
}

export interface ShuiMcpConfigOptions {
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
}

/**
 * Merge the MCP servers available to Claude Code (minus its disabled list) with this ton install's
 * `mcp.json`, and make sure the built-in ton knowledge MCP is present. The built-in entry is
 * resolved with `tonCommand()` so it works from the daemon without relying on the shell PATH.
 */
export function loadShuiMcpConfig(agentDir: string, options: ShuiMcpConfigOptions = {}): LoadedMcpConfig {
	const home = options.homeDir ?? homedir();
	const claudePath = join(home, ".claude.json");
	const tonPath = join(agentDir, "mcp.json");
	const claudeDoc = readJsonObject(claudePath);
	const claudeServers = readServerMap(claudeDoc);
	const disabled = new Set(
		Array.isArray(claudeDoc.disabledMcpServers)
			? claudeDoc.disabledMcpServers.filter((name): name is string => typeof name === "string")
			: [],
	);
	const tonServers = readServerMap(readJsonObject(tonPath));

	const merged: ServerConfigMap = {};
	for (const [name, config] of Object.entries(claudeServers)) {
		if (!disabled.has(name) && !isExcludedMcpServer(name)) merged[name] = config;
	}
	for (const [name, config] of Object.entries(tonServers)) {
		if (!isExcludedMcpServer(name)) merged[name] = config;
	}

	const tonKnowledge = merged["ton-knowledge"];
	const existingCommand =
		isRecord(tonKnowledge) && typeof tonKnowledge.command === "string" ? tonKnowledge.command.trim() : "";
	if (!isRecord(tonKnowledge) || existingCommand === "" || existingCommand === "ton") {
		const [command, ...prefix] = tonCommand(options.env);
		merged["ton-knowledge"] = {
			...(isRecord(tonKnowledge) ? tonKnowledge : {}),
			command,
			args: [...prefix, "mcp", "serve"],
		};
	}

	const servers: McpServerEntry[] = [];
	const errors: string[] = [];
	for (const [name, raw] of Object.entries(merged)) {
		const config = validateMcpServerConfig(name, raw);
		if (typeof config === "string") {
			errors.push(config);
			continue;
		}
		servers.push({
			name,
			config,
			source: Object.hasOwn(tonServers, name) ? tonPath : claudePath,
			scope: "global",
		});
	}
	return { servers, errors };
}

function safeRealpath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function expandLocalPath(path: string, home: string): string {
	const trimmed = path.trim();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/")) return join(home, trimmed.slice(2));
	return isAbsolute(trimmed) ? resolve(trimmed) : resolve(process.cwd(), trimmed);
}

/** Shared skill directories: configured skillRoots first, then the common agent skill locations. */
export function shuiSkillRoots(agentDir: string, options: { homeDir?: string } = {}): string[] {
	const home = options.homeDir ?? homedir();
	const roots: string[] = [];
	const seen = new Set<string>();
	const add = (value: string) => {
		if (!value.trim()) return;
		const full = expandLocalPath(value, home);
		try {
			if (!statSync(full).isDirectory()) return;
		} catch {
			return;
		}
		const key = safeRealpath(full);
		if (seen.has(key)) return;
		seen.add(key);
		roots.push(full);
	};
	let configured: readonly string[] = [];
	try {
		configured = loadSettings(agentDir).settings.skillRoots ?? [];
	} catch {
		configured = [];
	}
	for (const root of configured) add(root);
	add(join(agentDir, "skills"));
	if (roots.length === 0) {
		for (const candidate of [
			join(home, ".claude", "skills"),
			join(home, ".codex", "skills"),
			join(home, ".config", "opencode", "skills"),
		]) {
			add(candidate);
			if (roots.length > 0) break;
		}
	}
	return roots;
}

const JENKINS_READ_TOOLS = new Set([
	"jenkins_ping",
	"jenkins_list_jobs",
	"jenkins_job",
	"jenkins_builds",
	"jenkins_build_status",
	"jenkins_console",
	"jenkins_queue",
	"jenkins_nodes",
]);

const PROMETHEUS_READ_TOOLS = new Set([
	"prometheus_ping",
	"prometheus_query",
	"prometheus_query_range",
	"prometheus_top",
	"prometheus_alerts",
	"prometheus_targets",
]);

const TON_KNOWLEDGE_READ_TOOLS = new Set([
	"knowledge_search",
	"knowledge_read",
	"spc_semantic_search",
	"spc_vector_stats",
	"spc_status",
	"agent_sessions_recent",
	"agent_memory_status",
	"list_memories",
	"task_list",
	"task_get",
	"sources_recent",
	"shui_history",
	"resolve_colleague",
	"wechat_archive_search",
	"wechat_archive_semantic_search",
	"wechat_archive_read",
	"wechat_archive_sessions",
	"wechat_archive_stats",
	"wechat_archive_vector_stats",
	"wechat_recent",
]);

const GENERIC_WRITE_TOOL =
	/(^|_)(?:create|update|delete|remove|add|set|edit|write|post|put|patch|move|copy|share|enable|disable|join|leave|rename|reorder|submit|send|upload|trash|restore|complete|close|assign|pin|unpin|vote|accept|decline|import|export|run|execute|build|rebuild|stop|cancel|clear|dismiss|mark|save|start|finish|reindex|revoke|extend|reissue|resolve)(?:_|$)/;

const GENERIC_READ_TOOL =
	/^(?:get|list|search|query|read|describe|show|status|ping|info|find|check|count|lookup|inspect|fetch|view)(?:_|$)/;

function isSharedContractReadTool(tool: string): boolean {
	return tool === "ton_assistant_items" || tool.startsWith("ton_assistant_items_");
}

/** Split `mcp__<server>__<tool>` as emitted by the MCP extension. */
export function splitMcpToolName(toolName: string): { server: string; tool: string } | undefined {
	if (!isMcpToolName(toolName) || !toolName.startsWith("mcp__")) return undefined;
	const rest = toolName.slice("mcp__".length);
	const separator = rest.indexOf("__");
	if (separator <= 0 || separator + 2 >= rest.length) return undefined;
	return { server: rest.slice(0, separator), tool: rest.slice(separator + 2) };
}

/**
 * Whether an MCP tool is safe for Shui to call directly. Read-only tools are allowed; mutations
 * stay with the work agent. Server-specific rules come first because names like `jenkins_build`
 * and `jenkins_build_status` share a prefix.
 */
export function isReadOnlyMcpTool(toolName: string): boolean {
	const parsed = splitMcpToolName(toolName);
	if (!parsed) return false;
	const server = parsed.server.replace(/-/g, "_").toLowerCase();
	const tool = parsed.tool.toLowerCase();
	if (server === "zentao") return /^get_/.test(tool);
	if (server === "jenkins") return JENKINS_READ_TOOLS.has(tool) || isSharedContractReadTool(tool);
	if (server === "prometheus") return PROMETHEUS_READ_TOOLS.has(tool) || isSharedContractReadTool(tool);
	if (server === "context7") return tool === "resolve_library_id" || tool === "query_docs";
	if (server === "nextcloud") return tool === "unified_search" || /^(?:get|list|search)_/.test(tool);
	if (server === "ton_knowledge") return TON_KNOWLEDGE_READ_TOOLS.has(tool) || isSharedContractReadTool(tool);
	return GENERIC_READ_TOOL.test(tool) && !GENERIC_WRITE_TOOL.test(tool);
}

function withinRoots(candidate: string, roots: readonly string[]): boolean {
	const isInside = (path: string, root: string): boolean => {
		const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
		return path === root || path.startsWith(prefix);
	};
	const lexical = resolve(candidate);
	const real = safeRealpath(candidate);
	return roots.some((root) => {
		const resolvedRoot = resolve(root);
		if (isInside(lexical, resolvedRoot)) return true;
		return isInside(real, safeRealpath(resolvedRoot));
	});
}

/**
 * Tool gate shared by Shui's main chat and support Q&A. It blocks MCP writes (which belong to the
 * work agent) and, when `allowReadPaths` is set, limits the `read` tool to skill files.
 */
export function createShuiMcpGuard(options: { reason: string; allowReadPaths?: readonly string[] }): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		pi.on("tool_call", async (event) => {
			if (isMcpToolName(event.toolName)) {
				if (isReadOnlyMcpTool(event.toolName)) return undefined;
				return { block: true, terminate: false, reason: options.reason };
			}
			if (options.allowReadPaths && event.toolName === "read") {
				const input = isRecord(event.input) ? event.input : {};
				const path = typeof input.path === "string" ? input.path : "";
				if (!path.trim() || !withinRoots(expandLocalPath(path, homedir()), options.allowReadPaths)) {
					return {
						block: true,
						terminate: false,
						reason: "只允许读取技能说明文件，不能读取其他本地文件。",
					};
				}
			}
			return undefined;
		});
	};
}

/** Inline extension factories that connect MCP servers and expose codemode in a Shui session. */
export function shuiMcpExtensionFactories(agentDir: string): InlineExtension[] {
	return [
		{ name: "codemode", factory: createCodemodeExtension(), hidden: true },
		{
			name: "mcp",
			factory: createMcpExtension({ loadConfig: () => loadShuiMcpConfig(agentDir) }),
			hidden: true,
		},
	];
}
