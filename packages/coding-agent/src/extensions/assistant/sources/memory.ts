/**
 * 记忆/任务内置源：把 memory store 里的活跃任务直接变成 assistant 的 tasks stream。
 * 不经过 MCP；用户 ack done/cancel 时回写记忆文件。
 */

import { createMemoryService, dueMs } from "../../memory/service.ts";
import type { MemoryItem } from "../../memory/types.ts";
import type { Candidate, ResolveWriter, ScopeEntry, SourceSnapshot, Urgency } from "../types.ts";
import { clip } from "../util.ts";

export const MEMORY_SERVER = "ton-memory";
const MAX_TASKS = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;

function urgencyOf(item: MemoryItem, now: number): Urgency {
	if (item.priority === "P0") return "P0";
	if (item.priority === "P1") return "P1";
	const due = dueMs(item.due);
	if (Number.isFinite(due) && due - now <= DAY_MS) return "P1";
	return "P2";
}

function toCandidate(item: MemoryItem, now: number): Candidate {
	const remind: Record<string, number> = {};
	if (item.remindBeforeHours !== undefined) remind.before_hours = item.remindBeforeHours;
	if (item.remindEveryHours !== undefined) remind.every_hours = item.remindEveryHours;
	const messageDay = typeof item.meta.wechat_day === "string" ? item.meta.wechat_day.trim() : "";
	const messageMs = messageDay ? new Date(`${messageDay}T00:00:00`).getTime() : Number.NaN;
	const observedAt = Number.isFinite(messageMs)
		? new Date(messageMs).toISOString()
		: Number.isFinite(dueMs(item.due))
			? new Date(dueMs(item.due)).toISOString()
			: new Date(item.updatedAt * 1000).toISOString();
	return {
		id: "",
		server: MEMORY_SERVER,
		stream: "tasks",
		itemKey: `task:${item.id}`,
		title: clip(item.title, 120),
		context: clip(
			messageDay ? `[消息 ${messageDay}] ${item.body.trim() || item.title}` : item.body.trim() || item.title,
			300,
		),
		urgencyHint: urgencyOf(item, now),
		observedAt,
		suggested: "none",
		payload: {
			due_at: item.due,
			priority: item.priority,
			remind: Object.keys(remind).length ? remind : undefined,
			refs: { memory_id: item.id, direction: item.direction, peer: item.peer, session: item.session },
			needs_action: item.needsAction,
			why: clip(item.body.trim() || item.title, 300),
			path: item.path,
			tags: item.tags,
			allow_publish: item.tags.includes("auto-publish"),
		},
	};
}

/** 活跃任务里只报需要本人动作、且不是「别人欠我」的条目。 */
export async function probeMemory(agentDir: string, now: Date): Promise<SourceSnapshot> {
	const started = Date.now();
	const service = createMemoryService(agentDir);
	try {
		const tasks = await service.listTasks({ status: "active", limit: MAX_TASKS });
		const items = tasks.filter((item) => item.needsAction !== false && item.direction !== "owes_me");
		const scope: ScopeEntry[] = [{ stream: "tasks", complete: tasks.length < MAX_TASKS, fresh: true }];
		return {
			server: MEMORY_SERVER,
			kind: "memory",
			ok: true,
			ms: Date.now() - started,
			scope,
			candidates: items.map((item) => toCandidate(item, now.getTime())),
			resolve: resolveMemoryWriter(agentDir),
		};
	} catch (error) {
		return {
			server: MEMORY_SERVER,
			kind: "memory",
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			ms: Date.now() - started,
			scope: [],
			candidates: [],
		};
	}
}

/** 构造带 agentDir 的 ResolveWriter，供 tick 快照与用户 ack 回写使用。 */
export function resolveMemoryWriter(agentDir: string): ResolveWriter {
	return {
		async write(stream, itemKey, action) {
			if (stream !== "tasks") return { ok: false, message: `unsupported stream: ${stream}` };
			const id = itemKey.startsWith("task:") ? itemKey.slice("task:".length) : itemKey;
			const service = createMemoryService(agentDir);
			const item = action === "done" ? await service.doneTask(id) : await service.close(id, "cancelled");
			return item ? { ok: true } : { ok: false, message: `unknown task: ${id}` };
		},
	};
}
