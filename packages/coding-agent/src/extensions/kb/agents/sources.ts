import { type Dirent, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadArchiveRoot } from "../archive/layout.ts";
import { loadKbConfig } from "../config.ts";
import { claudeDataAvailable, resolveClaudeHome } from "./claude.ts";
import { codexDataAvailable, resolveCodexHome } from "./codex.ts";
import { loadAgentsConfig } from "./config.ts";
import { opencodeDataAvailable, resolveOpencodeDataDir } from "./opencode.ts";
import {
	AGENT_KB_ROOT_ID,
	AGENT_SOURCE_IDS,
	AGENT_SOURCE_LABELS,
	AGENTS_ARCHIVE_SUBDIR,
	type AgentSourceId,
	type AgentSourceInfo,
} from "./types.ts";

function displayHome(path: string): string {
	try {
		const home = homedir();
		if (path === home) return "~";
		if (path.startsWith(`${home}/`)) return `~/${path.slice(home.length + 1)}`;
	} catch {
		// ignore
	}
	return path;
}

function countMarkdown(dir: string, depth = 0): number {
	if (depth > 4 || !existsSync(dir)) return 0;
	let count = 0;
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		const abs = join(dir, entry.name);
		if (entry.isDirectory()) count += countMarkdown(abs, depth + 1);
		else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) count += 1;
	}
	return count;
}

export function agentSourceHome(agentDir: string, id: AgentSourceId): string {
	const options = loadAgentsConfig(agentDir).sources?.[id];
	if (id === "claude-code") return resolveClaudeHome(options);
	if (id === "codex") return resolveCodexHome(options);
	return resolveOpencodeDataDir(options);
}

export function listAgentSources(agentDir: string): AgentSourceInfo[] {
	const cfg = loadAgentsConfig(agentDir);
	const roots = loadKbConfig(agentDir).roots;
	const mounted = roots.some((root) => root.id === AGENT_KB_ROOT_ID);
	const archiveRoot = loadArchiveRoot(agentDir);
	const sources: AgentSourceInfo[] = [];
	for (const id of AGENT_SOURCE_IDS) {
		const options = cfg.sources?.[id];
		const home = agentSourceHome(agentDir, id);
		const ready =
			id === "claude-code"
				? claudeDataAvailable(home)
				: id === "codex"
					? codexDataAvailable(home)
					: opencodeDataAvailable(options);
		const enabled = cfg.enabled?.[id] === true;
		// 不在本机数据里的来源不占页面；曾经启用过但数据消失的保留一行，方便关闭或排查。
		if (!ready && !enabled) continue;
		const docs = enabled && mounted && archiveRoot ? countMarkdown(join(archiveRoot, AGENTS_ARCHIVE_SUBDIR, id)) : 0;
		const label = AGENT_SOURCE_LABELS[id];
		sources.push({
			id,
			label,
			status: ready ? "ready" : "needs-config",
			statusLabel: ready ? "可同步" : "未检测到",
			hint: ready
				? "点「同步」更新长期记忆、会话摘要与最近活跃；摘要会进入知识库供 Shui 检索。"
				: `未检测到 ${label} 本机数据（${displayHome(home)}）。确认已在本机使用过 ${label}，或在 agents.json 配置路径。`,
			enabled,
			mounted,
			docs,
			home: displayHome(home),
		});
	}
	return sources;
}
