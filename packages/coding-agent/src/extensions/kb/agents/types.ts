/**
 * Agent 记忆与会话摘要：把 Claude Code / Codex / OpenCode 本机数据压成三层内容。
 * 1) 长期记忆：CLAUDE.md / AGENTS.md / memory 文件副本
 * 2) 会话摘要：每个会话一份紧凑 Markdown（不索引原始全文）
 * 3) 最近活跃：recent-*.json，供 Shui 与 MCP 工具读取
 */

export const AGENT_SOURCE_IDS = ["claude-code", "codex", "opencode"] as const;
export type AgentSourceId = (typeof AGENT_SOURCE_IDS)[number];

export const AGENT_SOURCE_LABELS: Record<AgentSourceId, string> = {
	"claude-code": "Claude Code",
	codex: "Codex",
	opencode: "OpenCode",
};

export const AGENT_KB_ROOT_ID = "archive-agents";
export const AGENTS_ARCHIVE_SUBDIR = "agents";

export interface AgentSourceOptions {
	/** Claude/Codex 的配置目录；OpenCode 的数据目录（含 opencode.db） */
	home?: string;
	/** OpenCode 配置目录（AGENTS.md / role.md） */
	configDir?: string;
	/** 最多保留/解析多少最近会话，默认 100 */
	maxSessions?: number;
}

export interface AgentsConfig {
	enabled?: Partial<Record<AgentSourceId, boolean>>;
	sources?: Partial<Record<AgentSourceId, AgentSourceOptions>>;
}

export interface AgentSessionSummary {
	agent: AgentSourceId;
	id: string;
	title: string;
	cwd: string;
	project: string;
	branch: string;
	model: string;
	createdAt: string;
	updatedAt: string;
	requests: string[];
	conclusions: string[];
	files: string[];
	messageCount: number;
	/** 去重哈希（仅内部状态使用，不写入 recent 索引） */
	seen?: string[];
}

export interface AgentRecentEntry extends Omit<AgentSessionSummary, "seen"> {
	/** 会话摘要 Markdown 的绝对路径，可用 knowledge_read / kb_read 读取 */
	path: string;
	/** 一句话最近动态，便于 prompt 里直接展示 */
	excerpt: string;
}

export interface AgentOffset {
	path: string;
	offset: number;
	size: number;
	mtimeMs: number;
}

export interface AgentStateFile {
	schema: 1;
	sessions: Record<string, AgentSessionSummary>;
	offsets: Record<string, AgentOffset>;
	memoryFiles: string[];
}

export interface AgentSourceInfo {
	id: AgentSourceId;
	label: string;
	status: "ready" | "needs-config";
	statusLabel: string;
	hint: string;
	enabled: boolean;
	mounted: boolean;
	docs: number;
	home: string;
}

export interface AgentSyncResult {
	id: AgentSourceId;
	ok: boolean;
	note: string;
	written: number;
	sessions: number;
	memories: number;
	detail?: unknown;
}
