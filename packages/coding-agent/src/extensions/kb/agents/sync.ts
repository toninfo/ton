import { ensureArchiveLayout, reconcileArchiveKbRoots } from "../archive/layout.ts";
import { resolveClaudeHome, syncClaudeAgent } from "./claude.ts";
import { resolveCodexHome, syncCodexAgent } from "./codex.ts";
import { loadAgentsConfig, patchAgentsConfig } from "./config.ts";
import { opencodeDbPath, syncOpencodeAgent } from "./opencode.ts";
import { writeRecentAgentFile } from "./recent.ts";
import { loadAgentState } from "./state.ts";
import type { AgentSourceId, AgentSourceOptions, AgentSyncResult } from "./types.ts";

function optionsFor(agentDir: string, id: AgentSourceId): AgentSourceOptions {
	return loadAgentsConfig(agentDir).sources?.[id] ?? {};
}

/**
 * 同步单个 Agent 来源并启用它：
 * 写归档副本 → 挂载 archive-agents KB 根 → 更新最近活跃索引。
 * 真正的 KB reindex 由调用方（runCollector）完成。
 */
export function syncAgentSource(agentDir: string, id: AgentSourceId, rawRoot?: string): AgentSyncResult {
	const layout = ensureArchiveLayout(agentDir, rawRoot);
	patchAgentsConfig(agentDir, { enabled: { [id]: true } });
	reconcileArchiveKbRoots(agentDir);
	const options = optionsFor(agentDir, id);
	let result: AgentSyncResult;
	if (id === "claude-code") result = syncClaudeAgent(agentDir, layout.agents, options);
	else if (id === "codex") result = syncCodexAgent(agentDir, layout.agents, options);
	else result = syncOpencodeAgent(agentDir, layout.agents, options);
	if (result.ok) {
		const state = loadAgentState(agentDir, id);
		writeRecentAgentFile(agentDir, id, state.sessions, layout.agents);
	}
	return result;
}

/** 诊断用：当前各来源解析到的本机路径。 */
export function agentSourcePaths(agentDir: string): Record<AgentSourceId, string> {
	const options = loadAgentsConfig(agentDir).sources;
	return {
		"claude-code": resolveClaudeHome(options?.["claude-code"]),
		codex: resolveCodexHome(options?.codex),
		opencode: opencodeDbPath(options?.opencode),
	};
}
