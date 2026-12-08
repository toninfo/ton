/**
 * 记忆与任务的服务门面：CLI、agent 工具、assistant 源都走这里。
 * 写入前按配置 pull，写入后只提交本次触及的路径；git 失败按 failOpen 处理。
 */

import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { loadMemoryConfig, resolveMemoryRoot, resolveMemoryToken } from "./config.ts";
import { commitAndPush, describeGitError, ensureRepo, pullRepo } from "./git-sync.ts";
import { getMemoryRepoDir } from "./paths.ts";
import { MemoryStore } from "./store.ts";
import type { MemoryConfig, MemoryItem, MemoryKind, MemoryStatus, TaskDirection, TaskPriority } from "./types.ts";

export interface MemoryServiceOptions {
	agentDir: string;
	host?: string;
	now?: () => number;
}

export interface WriteMemoryInput {
	title: string;
	body?: string;
	kind?: MemoryKind;
	due?: string;
	needsAction?: boolean | null;
	peer?: string;
	session?: string;
	tags?: string[];
	links?: string[];
	idempotencyKey?: string;
	writer?: string;
	meta?: Record<string, unknown>;
}

export interface ListMemoryFilter {
	status?: MemoryStatus | "all" | "active";
	kind?: MemoryKind;
	updatedAfter?: number;
	limit?: number;
	offset?: number;
	order?: "asc" | "desc";
}

export interface AddTaskInput {
	title: string;
	body?: string;
	due?: string;
	priority?: TaskPriority;
	direction?: TaskDirection;
	peer?: string;
	session?: string;
	tags?: string[];
	links?: string[];
	idempotencyKey?: string;
	remindBeforeHours?: number;
	remindEveryHours?: number;
}

export interface UpdateTaskInput {
	title?: string;
	due?: string;
	priority?: TaskPriority | "";
	direction?: TaskDirection | "";
	peer?: string;
	needsAction?: boolean;
	tags?: string[];
	links?: string[];
	remindBeforeHours?: number;
	remindEveryHours?: number;
	appendNote?: string;
	status?: MemoryStatus;
}

export interface ListTaskFilter {
	status?: "active" | MemoryStatus | "all";
	dueBefore?: string;
	dueAfter?: string;
	tag?: string;
	peer?: string;
	direction?: TaskDirection;
	sort?: "due" | "updated" | "priority";
	limit?: number;
	offset?: number;
}

export interface TaskResult {
	item: MemoryItem;
	deduped?: boolean;
}

/** 解析 due：只有日期视为当天 23:59；失败返回 Infinity（排序时靠后）。 */
export function dueMs(due: string | undefined): number {
	if (!due) return Number.POSITIVE_INFINITY;
	const trimmed = due.trim();
	const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
	const value = dateOnly ? `${trimmed} 23:59` : trimmed;
	const ms = new Date(value.replace(" ", "T")).getTime();
	return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

function priorityRank(priority: TaskPriority | undefined): number {
	switch (priority) {
		case "P0":
			return 0;
		case "P1":
			return 1;
		case "P2":
			return 2;
		case "P3":
			return 3;
		default:
			return 4;
	}
}

function sha1Short(value: string): string {
	return createHash("sha1").update(value).digest("hex").slice(0, 16);
}

function isTask(item: MemoryItem): boolean {
	return item.entity === "task" || item.kind === "todo" || item.kind === "commitment";
}

export class MemoryService {
	private readonly agentDir: string;
	private config: MemoryConfig;
	private store: MemoryStore;
	private host: string;
	private nowFn: () => number;
	private lastSyncError: string | undefined;

	constructor(options: MemoryServiceOptions) {
		this.agentDir = options.agentDir;
		this.config = loadMemoryConfig(options.agentDir);
		this.store = new MemoryStore(resolveMemoryRoot(options.agentDir, this.config));
		this.host = (options.host ?? hostname()).trim() || "host";
		this.nowFn = options.now ?? (() => Math.floor(Date.now() / 1000));
	}

	get mode(): "local" | "git" {
		return this.config.repo ? "git" : "local";
	}

	get root(): string {
		return this.store.root;
	}

	get syncError(): string | undefined {
		return this.lastSyncError;
	}

	async prepare(): Promise<void> {
		this.store.ensureLayout();
		if (!this.config.repo) return;
		try {
			await ensureRepo(getMemoryRepoDir(this.agentDir), this.config.repo);
		} catch (error) {
			this.lastSyncError = describeGitError(error);
			if (!this.config.sync.failOpen) throw error;
		}
	}

	private async beforeWrite(): Promise<void> {
		if (!this.config.repo || !this.config.sync.pullBeforeWrite) return;
		const token = resolveMemoryToken(this.config.repo);
		if (!token && this.config.repo.tokenEnv) {
			this.lastSyncError = `缺少 token（${this.config.repo.tokenEnv}）`;
			if (!this.config.sync.failOpen) throw new Error(this.lastSyncError);
			return;
		}
		try {
			await ensureRepo(getMemoryRepoDir(this.agentDir), this.config.repo);
			await pullRepo(getMemoryRepoDir(this.agentDir), this.config.repo);
			this.lastSyncError = undefined;
		} catch (error) {
			this.lastSyncError = describeGitError(error);
			if (!this.config.sync.failOpen) throw error;
		}
	}

	private async afterWrite(paths: string[], message: string): Promise<void> {
		if (!this.config.repo || !this.config.sync.autoCommit) return;
		try {
			const committed = await commitAndPush(getMemoryRepoDir(this.agentDir), this.config.repo, paths, message);
			if (committed && this.config.sync.push) this.lastSyncError = undefined;
		} catch (error) {
			this.lastSyncError = describeGitError(error);
			if (!this.config.sync.failOpen) throw error;
		}
	}

	async write(input: WriteMemoryInput): Promise<MemoryItem> {
		const idem = input.idempotencyKey ? sha1Short(input.idempotencyKey) : undefined;
		if (idem) {
			const existing = this.store.list(["open", "doing", "done", "cancelled"]).find((item) => item.idem === idem);
			if (existing) return existing;
		}
		await this.beforeWrite();
		const now = this.nowFn();
		const kind = input.kind ?? "note";
		const item: MemoryItem = {
			id: randomBytes(6).toString("hex"),
			kind,
			status: "open",
			title: input.title.trim(),
			body: input.body ?? "",
			host: this.host,
			writer: input.writer ?? "ton-memory",
			session: input.session ?? "",
			peer: input.peer ?? "",
			createdAt: now,
			updatedAt: now,
			due: input.due?.trim() || undefined,
			needsAction: input.needsAction ?? null,
			entity: kind === "todo" || kind === "commitment" ? "task" : undefined,
			tags: input.tags ?? [],
			links: input.links ?? [],
			path: "",
			meta: { ...(input.meta ?? {}) },
		};
		if (idem) item.idem = idem;
		const path = this.store.save(item);
		await this.afterWrite([path], `memory: add ${item.id} ${item.title.slice(0, 40)}`);
		return item;
	}

	async list(filter: ListMemoryFilter = {}): Promise<MemoryItem[]> {
		const status = filter.status ?? "all";
		const statuses = status === "all" ? undefined : status === "active" ? (["open", "doing"] as const) : [status];
		let items = this.store.list(statuses ? [...statuses] : undefined);
		if (filter.kind) items = items.filter((item) => item.kind === filter.kind);
		if (filter.updatedAfter !== undefined) items = items.filter((item) => item.updatedAt >= filter.updatedAfter!);
		items.sort((a, b) => (filter.order === "asc" ? a.updatedAt - b.updatedAt : b.updatedAt - a.updatedAt));
		const offset = filter.offset ?? 0;
		const limit = filter.limit ?? 50;
		return items.slice(offset, offset + limit);
	}

	async get(id: string): Promise<MemoryItem | undefined> {
		return this.store.findById(id);
	}

	async close(id: string, status: "done" | "cancelled" = "done", outcome?: string): Promise<MemoryItem | undefined> {
		return this.transition(id, status, outcome);
	}

	private async transition(id: string, status: MemoryStatus, outcome?: string): Promise<MemoryItem | undefined> {
		const item = this.store.findById(id);
		if (!item) return undefined;
		await this.beforeWrite();
		item.status = status;
		item.updatedAt = this.nowFn();
		if (outcome !== undefined) item.outcome = outcome;
		if (status === "done" || status === "cancelled") item.closedAt = item.updatedAt;
		const oldPath = item.path;
		const path = this.store.save(item);
		await this.afterWrite([...new Set([oldPath, path].filter(Boolean))], `memory: ${status} ${item.id}`);
		return item;
	}

	async addTask(input: AddTaskInput): Promise<TaskResult> {
		const idem = input.idempotencyKey ? sha1Short(input.idempotencyKey) : undefined;
		if (idem) {
			const existing = this.store.list(["open", "doing"]).find((item) => isTask(item) && item.idem === idem);
			if (existing) return { item: existing, deduped: true };
		}
		await this.beforeWrite();
		const now = this.nowFn();
		const direction = input.direction ?? "i_owe";
		const item: MemoryItem = {
			id: randomBytes(6).toString("hex"),
			kind: "todo",
			status: "open",
			title: input.title.trim(),
			body: input.body ?? "",
			host: this.host,
			writer: "ton-task",
			session: input.session ?? "",
			peer: input.peer ?? "",
			createdAt: now,
			updatedAt: now,
			due: input.due?.trim() || undefined,
			needsAction: direction !== "owes_me",
			entity: "task",
			priority: input.priority,
			direction,
			remindBeforeHours: input.remindBeforeHours,
			remindEveryHours: input.remindEveryHours,
			tags: input.tags ?? [],
			links: input.links ?? [],
			idem,
			path: "",
			meta: {},
		};
		const path = this.store.save(item);
		await this.afterWrite([path], `task: add ${item.id} ${item.title.slice(0, 40)}`);
		return { item };
	}

	async updateTask(id: string, patch: UpdateTaskInput): Promise<MemoryItem | undefined> {
		const item = this.store.findById(id);
		if (!item) return undefined;
		await this.beforeWrite();
		if (patch.title !== undefined) item.title = patch.title.trim();
		if (patch.due !== undefined) item.due = patch.due.trim() || undefined;
		if (patch.priority !== undefined) item.priority = patch.priority === "" ? undefined : patch.priority;
		if (patch.direction !== undefined) {
			item.direction = patch.direction === "" ? undefined : patch.direction;
			if (item.direction === "owes_me") item.needsAction = false;
			else if (item.direction === "i_owe") item.needsAction = true;
		}
		if (patch.peer !== undefined) item.peer = patch.peer;
		if (patch.needsAction !== undefined) item.needsAction = patch.needsAction;
		if (patch.tags !== undefined) item.tags = patch.tags;
		if (patch.links !== undefined) item.links = patch.links;
		if (patch.remindBeforeHours !== undefined) {
			item.remindBeforeHours = patch.remindBeforeHours > 0 ? patch.remindBeforeHours : undefined;
		}
		if (patch.remindEveryHours !== undefined) {
			item.remindEveryHours = patch.remindEveryHours > 0 ? patch.remindEveryHours : undefined;
		}
		if (patch.status !== undefined) {
			item.status = patch.status;
			if (patch.status === "done" || patch.status === "cancelled") item.closedAt = this.nowFn();
			else item.closedAt = undefined;
		}
		if (patch.appendNote) {
			const stamp = new Date(this.nowFn() * 1000);
			const line = `- ${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, "0")}-${String(stamp.getDate()).padStart(2, "0")} ${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")} ${patch.appendNote.trim()}`;
			item.body = item.body.trim() ? `${item.body.trimEnd()}\n${line}` : line;
		}
		item.updatedAt = this.nowFn();
		const oldPath = item.path;
		const path = this.store.save(item);
		await this.afterWrite([...new Set([oldPath, path].filter(Boolean))], `task: update ${item.id}`);
		return item;
	}

	async doneTask(id: string, outcome?: string): Promise<MemoryItem | undefined> {
		const item = this.store.findById(id);
		if (!item) return undefined;
		await this.beforeWrite();
		item.status = "done";
		item.updatedAt = this.nowFn();
		item.closedAt = item.updatedAt;
		if (outcome !== undefined) item.outcome = outcome;
		const oldPath = item.path;
		const path = this.store.save(item);
		await this.afterWrite([...new Set([oldPath, path].filter(Boolean))], `task: done ${item.id}`);
		return item;
	}

	async listTasks(filter: ListTaskFilter = {}): Promise<MemoryItem[]> {
		const status = filter.status ?? "active";
		const statuses = status === "all" ? undefined : status === "active" ? (["open", "doing"] as const) : [status];
		let items = this.store.list(statuses ? [...statuses] : undefined).filter(isTask);
		if (filter.tag) items = items.filter((item) => item.tags.includes(filter.tag!));
		if (filter.peer) items = items.filter((item) => item.peer === filter.peer);
		if (filter.direction) items = items.filter((item) => item.direction === filter.direction);
		const before = filter.dueBefore ? dueMs(filter.dueBefore) : Number.POSITIVE_INFINITY;
		const after = filter.dueAfter ? dueMs(filter.dueAfter) : Number.NEGATIVE_INFINITY;
		items = items.filter((item) => {
			const due = dueMs(item.due);
			return due <= before && due >= after;
		});
		const sort = filter.sort ?? "due";
		items.sort((a, b) => {
			if (sort === "updated") return b.updatedAt - a.updatedAt;
			if (sort === "priority")
				return priorityRank(a.priority) - priorityRank(b.priority) || dueMs(a.due) - dueMs(b.due);
			return dueMs(a.due) - dueMs(b.due) || b.updatedAt - a.updatedAt;
		});
		const offset = filter.offset ?? 0;
		const limit = filter.limit ?? 50;
		return items.slice(offset, offset + limit);
	}
}

export function createMemoryService(agentDir: string): MemoryService {
	return new MemoryService({ agentDir });
}
