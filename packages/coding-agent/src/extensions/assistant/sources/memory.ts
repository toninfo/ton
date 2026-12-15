/**
 * 记忆/任务内置源：把 memory store 里的活跃任务直接变成 assistant 的 tasks stream。
 * 不经过 MCP；用户 ack done/cancel 时回写记忆文件。
 */

import { cutoffDay, dayString } from "../../kb/date.ts";
import { loadJudgeConfig } from "../../kb/wechat/judge-config.ts";
import { loadWechatNames, sessionPeer } from "../../kb/wechat/names.ts";
import { openWechatThreadReader, type WechatThreadLine } from "../../kb/wechat/thread.ts";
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

/** The message text with the group name and sender display name when the cache has them. */
function displayBody(item: MemoryItem, names: Map<string, string>): string {
	const stored = typeof item.meta.wechat_text === "string" ? item.meta.wechat_text.trim() : "";
	const metaPeer = typeof item.meta.wechat_peer === "string" ? item.meta.wechat_peer.trim() : "";
	const storedSession = typeof item.meta.wechat_session_name === "string" ? item.meta.wechat_session_name.trim() : "";
	const storedWho = typeof item.meta.wechat_who_name === "string" ? item.meta.wechat_who_name.trim() : "";
	const sessionName = storedSession || names.get(metaPeer) || names.get(sessionPeer(item.session)) || item.session;
	const body = item.body.trim() || item.title;
	if (stored) {
		return `${sessionName}${storedWho ? ` ${storedWho}` : ""}: ${stored}`;
	}
	// Older judge items store `${rawSession} ${rawWho}: ${text}`; resolve those raw parts.
	let rest = body;
	const rawSession = item.session.trim();
	if (rawSession && rest.startsWith(`${rawSession} `)) rest = rest.slice(rawSession.length + 1);
	const sep = rest.indexOf(": ");
	if (sep > 0 && sep <= 80) {
		const rawWho = rest.slice(0, sep).trim();
		const who = storedWho || names.get(rawWho) || rawWho;
		return `${sessionName} ${who}: ${rest.slice(sep + 2)}`;
	}
	return body;
}

function toCandidate(
	item: MemoryItem,
	now: number,
	names: Map<string, string>,
	threadFor?: (session: string, ts: string) => WechatThreadLine[] | undefined,
): Candidate {
	const remind: Record<string, number> = {};
	if (item.remindBeforeHours !== undefined) remind.before_hours = item.remindBeforeHours;
	if (item.remindEveryHours !== undefined) remind.every_hours = item.remindEveryHours;
	const messageDay = typeof item.meta.wechat_day === "string" ? item.meta.wechat_day.trim() : "";
	// New judge-written tasks carry the message's exact time; older ones only have the day, whose
	// midnight sentinel must not be shown as a clock time.
	const messageTs = typeof item.meta.wechat_ts === "string" ? Date.parse(item.meta.wechat_ts) : Number.NaN;
	const messageMs = Number.isFinite(messageTs)
		? messageTs
		: messageDay
			? new Date(`${messageDay}T00:00:00`).getTime()
			: Number.NaN;
	const observedAt = Number.isFinite(messageMs)
		? new Date(messageMs).toISOString()
		: Number.isFinite(dueMs(item.due))
			? new Date(dueMs(item.due)).toISOString()
			: new Date(item.updatedAt * 1000).toISOString();
	const rawText = typeof item.meta.wechat_text === "string" ? item.meta.wechat_text.trim() : "";
	const rawWho = typeof item.meta.wechat_who_name === "string" ? item.meta.wechat_who_name.trim() : "";
	const rawTs = typeof item.meta.wechat_ts === "string" ? item.meta.wechat_ts : "";
	const archiveThread = rawTs ? threadFor?.(item.session, rawTs) : undefined;
	const storedThread = Array.isArray(item.meta.wechat_context) ? item.meta.wechat_context : undefined;
	const fallbackThread = rawText ? [{ who: rawWho || "微信", text: rawText, ts: rawTs }] : undefined;
	const thread: Array<{ who: string; text: string; ts: string }> = [];
	for (const entry of archiveThread ?? storedThread ?? fallbackThread ?? []) {
		if (!entry || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		const text = typeof record.text === "string" ? record.text : "";
		if (!text) continue;
		const who = typeof record.who === "string" && record.who.trim() ? record.who.trim() : "微信";
		thread.push({
			who: names.get(who) ?? who,
			text,
			ts: typeof record.ts === "string" ? record.ts : "",
		});
	}
	const excerptBody = thread.length
		? thread.map((line) => `${line.ts ? `${line.ts.slice(11, 16)} ` : ""}${line.who}: ${line.text}`).join("\n")
		: displayBody(item, names);
	return {
		id: "",
		server: MEMORY_SERVER,
		stream: "tasks",
		itemKey: `task:${item.id}`,
		title: clip(item.title, 120),
		context: clip(messageDay ? `[消息 ${messageDay}] ${displayBody(item, names)}` : displayBody(item, names), 300),
		urgencyHint: urgencyOf(item, now),
		observedAt,
		suggested: "none",
		// Tasks the user (or ton) created explicitly must not be triaged away as "not worth
		// interrupting"; only judge-extracted WeChat tasks go through triage.
		direct: item.writer !== "judge" && item.writer !== "judge-self",
		payload: {
			due_at: item.due,
			priority: item.priority,
			remind: Object.keys(remind).length ? remind : undefined,
			refs: { memory_id: item.id, direction: item.direction, peer: item.peer, session: item.session },
			needs_action: item.needsAction,
			why: clip(displayBody(item, names), 300),
			writer: item.writer,
			kind: item.meta.wechat_kind,
			after_me: item.meta.wechat_after_me === true,
			thread: thread.length ? thread : undefined,
			attrs: { body: excerptBody },
			path: item.path,
			tags: item.tags,
			allow_publish: item.tags.includes("auto-approved"),
		},
	};
}

/** 活跃任务里只报需要本人动作、且不是「别人欠我」的条目。 */
export async function probeMemory(agentDir: string, now: Date): Promise<SourceSnapshot> {
	const started = Date.now();
	const service = createMemoryService(agentDir);
	const reader = openWechatThreadReader(agentDir);
	const threadFor = reader ? (session: string, ts: string) => reader.threadFor(session, ts) : undefined;
	try {
		const tasks = await service.listTasks({ status: "active", limit: MAX_TASKS });
		const archiveCutoff = cutoffDay(loadJudgeConfig(agentDir).maxAgeDays, now);
		const items = tasks.filter((item) => {
			if (item.needsAction === false || item.direction === "owes_me") return false;
			// 判官从历史会话生成的待办，消息超过 maxAgeDays 就不再进入待办；
			// 没有 wechat_day 的旧任务用创建时间兜底。用户自己建的任务不受影响。
			const messageDay = typeof item.meta.wechat_day === "string" ? item.meta.wechat_day : "";
			if (messageDay) return !archiveCutoff || messageDay >= archiveCutoff;
			if (item.writer === "judge" && archiveCutoff) {
				return dayString(new Date(item.createdAt * 1000)) >= archiveCutoff;
			}
			return true;
		});
		const scope: ScopeEntry[] = [{ stream: "tasks", complete: tasks.length < MAX_TASKS, fresh: true }];
		const names = loadWechatNames(agentDir);
		return {
			server: MEMORY_SERVER,
			kind: "memory",
			ok: true,
			ms: Date.now() - started,
			scope,
			candidates: items.map((item) => toCandidate(item, now.getTime(), names, threadFor)),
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
	} finally {
		reader?.close();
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
