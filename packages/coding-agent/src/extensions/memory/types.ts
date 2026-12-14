/**
 * 记忆与任务的共享类型。
 * 真源是用户磁盘（或可配置的 GitHub 仓库）里的 markdown；任务只是记忆的一种视图。
 */

export type MemoryKind = "commitment" | "todo" | "decision" | "status" | "note";
export type MemoryStatus = "open" | "doing" | "done" | "cancelled";
export type TaskDirection = "i_owe" | "owes_me";
export type TaskPriority = "P0" | "P1" | "P2" | "P3";

/** 一条记忆（含任务视图）。path 是当前文件位置，便于读写与关闭。 */
export interface MemoryItem {
	id: string;
	kind: MemoryKind;
	status: MemoryStatus;
	title: string;
	body: string;
	host: string;
	writer: string;
	session: string;
	peer: string;
	createdAt: number;
	updatedAt: number;
	due?: string;
	needsAction: boolean | null;
	entity?: "task";
	priority?: TaskPriority;
	direction?: TaskDirection;
	remindBeforeHours?: number;
	remindEveryHours?: number;
	tags: string[];
	links: string[];
	idem?: string;
	outcome?: string;
	closedAt?: number;
	path: string;
	meta: Record<string, unknown>;
}

/** ~/.ton/agent/memory/config.json 里的仓库配置。只支持 GitHub HTTPS。 */
export interface MemoryRepoConfig {
	provider: "github";
	url: string;
	branch: string;
	subdir: string;
	/** Reference: env:NAME, file:/path, auth:provider, ${ENV} or a literal. */
	token?: string;
	/** Resolved at load time; never persisted. */
	tokenValue?: string;
	tokenEnv?: string;
	tokenFile?: string;
}

export interface MemorySyncConfig {
	pullBeforeWrite: boolean;
	autoCommit: boolean;
	push: boolean;
	failOpen: boolean;
}

export interface MemoryConfig {
	/** 未配置 repo 时的本地根目录；默认 agentDir/memory/local */
	root?: string;
	repo: MemoryRepoConfig | null;
	sync: MemorySyncConfig;
}

export const MEMORY_STATUS_DIRS: readonly MemoryStatus[] = ["open", "doing", "done", "cancelled"];
export const MEMORY_KINDS: readonly MemoryKind[] = ["commitment", "todo", "decision", "status", "note"];
export const TASK_PRIORITIES: readonly TaskPriority[] = ["P0", "P1", "P2", "P3"];
