import { getAgentRecentPath } from "./config.ts";
import { readJsonFile, writeJsonAtomic } from "./io.ts";
import { safeSegment, summaryArchiveDir } from "./memory.ts";
import { clip } from "./redact.ts";
import { toRecentEntry } from "./summary.ts";
import {
	AGENT_SOURCE_IDS,
	AGENT_SOURCE_LABELS,
	type AgentRecentEntry,
	type AgentSessionSummary,
	type AgentSourceId,
} from "./types.ts";

export interface RecentAgentOptions {
	agent?: string;
	since?: string | number | Date;
	limit?: number;
}

function isAgentId(value: string): value is AgentSourceId {
	return (AGENT_SOURCE_IDS as readonly string[]).includes(value);
}

function sinceMs(value: string | number | Date | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (value instanceof Date) {
		const ms = value.getTime();
		return Number.isFinite(ms) ? ms : undefined;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return value > 1e12 ? value : value * 1000;
	}
	if (typeof value === "string" && value.trim()) {
		const ms = new Date(value.trim()).getTime();
		return Number.isFinite(ms) ? ms : undefined;
	}
	return undefined;
}

export function readRecentAgentSessions(agentDir: string, options: RecentAgentOptions = {}): AgentRecentEntry[] {
	const ids = options.agent && isAgentId(options.agent) ? [options.agent] : [...AGENT_SOURCE_IDS];
	const cutoff = sinceMs(options.since);
	const items: AgentRecentEntry[] = [];
	for (const id of ids) {
		const file = readJsonFile<{ schema?: number; sessions?: AgentRecentEntry[] }>(getAgentRecentPath(agentDir, id));
		if (!file || !Array.isArray(file.sessions)) continue;
		for (const entry of file.sessions) {
			if (!entry || typeof entry !== "object" || typeof entry.updatedAt !== "string") continue;
			if (entry.agent !== id) continue;
			if (cutoff !== undefined) {
				const updated = new Date(entry.updatedAt).getTime();
				if (!Number.isFinite(updated) || updated < cutoff) continue;
			}
			items.push(entry);
		}
	}
	items.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
	const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 10), 100));
	return items.slice(0, limit);
}

/** 同步一个来源后重写它的 recent 索引（保留最近 50 个会话）。 */
export function writeRecentAgentFile(
	agentDir: string,
	agent: AgentSourceId,
	sessions: Record<string, AgentSessionSummary>,
	archiveRoot: string,
): AgentRecentEntry[] {
	const entries = Object.values(sessions)
		.filter((session) => session.requests.length > 0 || session.conclusions.length > 0)
		.map((session) =>
			toRecentEntry(session, `${summaryArchiveDir(archiveRoot, agent)}/${safeSegment(session.id, "session")}.md`),
		)
		.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
		.slice(0, 50);
	writeJsonAtomic(getAgentRecentPath(agentDir, agent), {
		schema: 1,
		agent,
		updatedAt: new Date().toISOString(),
		sessions: entries,
	});
	return entries;
}

function formatLocalStamp(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return iso;
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export interface RecentContextOptions {
	limit?: number;
	/** 只包含最近 N 天内更新过的会话；0 表示不按时间过滤 */
	sinceDays?: number;
	now?: Date;
}

/** Shui 和后台任务共用的“最近活跃”文本块；无数据时返回空字符串。 */
export function formatRecentAgentContext(agentDir: string, options: RecentContextOptions = {}): string {
	const now = options.now ?? new Date();
	const sinceDays = options.sinceDays ?? 14;
	const since = sinceDays > 0 ? new Date(now.getTime() - sinceDays * 24 * 3600 * 1000) : undefined;
	const entries = readRecentAgentSessions(agentDir, { since, limit: options.limit ?? 6 });
	if (entries.length === 0) return "";
	const lines = [
		"最近在其它编程 Agent（Claude Code / Codex / OpenCode）里的活动（只读线索，可能不完整；需要细节时可在知识库搜索会话摘要）：",
	];
	for (const entry of entries) {
		const label = AGENT_SOURCE_LABELS[entry.agent] ?? entry.agent;
		const project = entry.project || entry.cwd || "未知项目";
		lines.push(`- [${label}] ${formatLocalStamp(entry.updatedAt)} · ${project} · ${entry.title}`);
		const lastRequest = entry.requests.at(-1);
		const lastConclusion = entry.conclusions.at(-1);
		if (lastRequest) lines.push(`  用户：${clip(lastRequest, 180)}`);
		if (lastConclusion) lines.push(`  结论：${clip(lastConclusion, 240)}`);
	}
	return lines.join("\n");
}
