/**
 * Daily brief: a deterministic summary of what is due, waiting for the user, awaiting a receipt,
 * and (in the evening) what closed today. Sources are the memory task store, the assistant inbox,
 * pending chat questions and today's promise follow-ups. The tick leader delivers it into the
 * Shui chat at the configured morning/evening times, and Shui can build it on demand.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { createMemoryService, dueMs } from "../memory/service.ts";
import type { MemoryItem } from "../memory/types.ts";
import { getScheduleDbPath } from "../schedule/paths.ts";
import { ScheduleStore } from "../schedule/store.ts";
import { DAY, hhmmMinutes, MINUTE, parseDue, startOfLocalDay, toStored } from "../time.ts";
import { createChaseReplyChecker, formatWaited } from "./chase.ts";
import { getAssistantDir, getStateDbPath } from "./paths.ts";
import { AssistantStore } from "./store.ts";
import type { BriefSettings, ItemRow } from "./types.ts";
import { clip, isRecord, str } from "./util.ts";

export type BriefPeriod = "morning" | "evening";
export const BRIEF_PERIODS: readonly BriefPeriod[] = ["morning", "evening"];
/** A period becomes due at its configured time and stays due for this many minutes, capped at midnight. */
export const BRIEF_WINDOW_MINUTES = 4 * 60;
export const BRIEF_CURSOR_PREFIX = "brief_sent_";

const MAX_DUE_LINES = 8;
const MAX_ATTENTION_LINES = 6;
const MAX_AWAITING_LINES = 5;
const MAX_DONE_LINES = 8;
const MAX_BRIEF_CHARS = 3800;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export interface BriefTaskEntry {
	id: string;
	title: string;
	due?: string;
	overdue: boolean;
	priority?: string;
}

export interface BriefAttentionEntry {
	id: string;
	title: string;
	kind: "approval" | "answer";
	urgency: string;
	question?: string;
}

export interface BriefAwaitingEntry {
	kind: "task" | "followup";
	id: string;
	title: string;
	detail?: string;
	at?: string;
}

export interface BriefDoneEntry {
	kind: "task" | "item";
	id: string;
	title: string;
	detail?: string;
}

export interface BriefCounts {
	due: number;
	overdue: number;
	attention: number;
	awaiting: number;
	done: number;
}

export interface DailyBrief {
	schema: 1;
	period: BriefPeriod;
	/** Local date key `YYYY-MM-DD`; used to send at most one schedulable brief per period per day. */
	date: string;
	generated_at: string;
	counts: BriefCounts;
	text: string;
}

interface BriefEntries {
	due: BriefTaskEntry[];
	attention: BriefAttentionEntry[];
	awaiting: BriefAwaitingEntry[];
	done: BriefDoneEntry[];
}

export function localDateKey(now: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function briefCursorKey(period: BriefPeriod): string {
	return `${BRIEF_CURSOR_PREFIX}${period}`;
}

/** `morning` before 18:00 local time, `evening` after that (used when no period is given). */
export function defaultBriefPeriod(now: Date): BriefPeriod {
	return now.getHours() < 18 ? "morning" : "evening";
}

/** The period whose scheduled window contains `now`, or undefined when briefing is off / outside windows. */
export function scheduledBriefPeriod(briefing: BriefSettings, now: Date): BriefPeriod | undefined {
	if (!briefing.enabled) return undefined;
	const dayStart = startOfLocalDay(now).getTime();
	const dayEnd = dayStart + DAY;
	const nowMs = now.getTime();
	for (const period of BRIEF_PERIODS) {
		const startMinutes = hhmmMinutes(briefing[period]);
		if (startMinutes === undefined) continue;
		const start = dayStart + startMinutes * MINUTE;
		const end = Math.min(start + BRIEF_WINDOW_MINUTES * MINUTE, dayEnd);
		if (nowMs >= start && nowMs < end) return period;
	}
	return undefined;
}

function priorityLabel(priority: string | undefined): string {
	const raw = (priority ?? "").trim();
	if (!raw) return "";
	const upper = raw.toUpperCase();
	if (/^P[0-3]$/.test(upper)) return upper;
	const lower = raw.toLowerCase();
	if (lower === "high") return "P1";
	if (lower === "normal") return "P2";
	if (lower === "low") return "P3";
	return "";
}

/** Judge-extracted WeChat items stay in the inbox flow; the brief lists explicit tasks only. */
function isBriefTask(item: MemoryItem): boolean {
	if (item.writer.trim().toLowerCase() === "judge" && !item.priority && !item.direction) return false;
	if (item.direction === "owes_me") return true;
	return item.needsAction !== false;
}

function formatDue(due: string | undefined, now: Date): string {
	const date = parseDue(due);
	if (!date) return clip(due ?? "", 20);
	const pad = (value: number) => String(value).padStart(2, "0");
	const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	const dayMs = startOfLocalDay(date).getTime();
	const todayMs = startOfLocalDay(now).getTime();
	if (dayMs === todayMs) return `今天 ${clock}`;
	if (dayMs === todayMs - DAY) return `昨天 ${clock}`;
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

function formatClock(iso: string | undefined): string {
	if (!iso) return "";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

interface PendingQuestion {
	id: string;
	text: string;
	refItemId?: string;
	refTitle?: string;
	approval: boolean;
}

/** Questions posted to the chat that are still unanswered and tied to an open item. */
function pendingChatQuestions(agentDir: string, pendingItemIds: ReadonlySet<string>): PendingQuestion[] {
	const path = join(getAssistantDir(agentDir), "chat.json");
	if (!existsSync(path)) return [];
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
	if (!isRecord(raw) || !Array.isArray(raw.messages)) return [];
	const out: PendingQuestion[] = [];
	for (const entry of raw.messages) {
		if (!isRecord(entry) || entry.kind !== "question") continue;
		if (entry.answered_at || entry.resolved_at) continue;
		if (str(entry.support_request_id)) continue;
		const refItemId = str(entry.ref_item_id) || undefined;
		if (refItemId && !pendingItemIds.has(refItemId)) continue;
		const text = str(entry.text).trim();
		if (!text) continue;
		out.push({
			id: str(entry.id),
			text,
			...(refItemId ? { refItemId } : {}),
			...(str(entry.ref_title) ? { refTitle: str(entry.ref_title) } : {}),
			approval: entry.approval === true,
		});
	}
	return out;
}

function collectAttention(agentDir: string, store: AssistantStore): BriefAttentionEntry[] {
	const openItems: ItemRow[] = store.listByStates(["new", "reported", "working", "later"]);
	const pendingIds = new Set(openItems.map((item) => item.id));
	const questions = pendingChatQuestions(agentDir, pendingIds);
	const askedItems = new Set<string>();
	const attention: BriefAttentionEntry[] = [];
	for (const question of questions) {
		if (question.refItemId) askedItems.add(question.refItemId);
		attention.push({
			id: question.refItemId ?? question.id,
			title: question.refTitle ?? "待回答问题",
			kind: question.approval ? "approval" : "answer",
			urgency: "",
			question: question.text,
		});
	}
	for (const item of openItems) {
		if (!item.needs_approval && !item.needs_answer) continue;
		if (askedItems.has(item.id)) continue;
		attention.push({
			id: item.id,
			title: item.title,
			kind: item.needs_approval ? "approval" : "answer",
			urgency: item.urgency,
		});
	}
	return attention;
}

function collectAssistantDone(store: AssistantStore, start: Date, now: Date): BriefDoneEntry[] {
	// `ton-kb` auto-resolve churn and review cleanup are not user-facing accomplishments.
	const rows = store.db
		.prepare(
			`SELECT id, title FROM items
			 WHERE state = 'done' AND closed_at IS NOT NULL AND closed_at >= ? AND closed_at <= ?
			   AND server <> 'ton-kb'
			   AND close_reason IN ('agent_done', 'resolved')
			 ORDER BY closed_at DESC LIMIT 12`,
		)
		.all(toStored(start), toStored(now)) as Array<{ id: string; title: string }>;
	return rows.map((row) => ({ kind: "item" as const, id: row.id, title: row.title }));
}

function collectFollowups(agentDir: string, dayEndMs: number): BriefAwaitingEntry[] {
	const dbPath = getScheduleDbPath(agentDir);
	if (!existsSync(dbPath)) return [];
	const schedule = ScheduleStore.open(agentDir);
	try {
		return schedule
			.listJobs()
			.filter((job) => job.enabled && job.name.startsWith("回访-"))
			.filter((job) => {
				const at = new Date(job.nextRunAt).getTime();
				return Number.isFinite(at) && at < dayEndMs;
			})
			.map((job) => ({
				kind: "followup" as const,
				id: job.id,
				title: job.name,
				at: job.nextRunAt,
			}));
	} finally {
		schedule.close();
	}
}

async function collectBriefEntries(
	agentDir: string,
	now: Date,
): Promise<{ entries: BriefEntries; counts: BriefCounts }> {
	const dayStart = startOfLocalDay(now);
	const dayEndMs = dayStart.getTime() + DAY;
	const nowMs = now.getTime();
	const memory = createMemoryService(agentDir);
	const activeTasks = await memory.listTasks({ status: "active", limit: 100_000 });
	const doneTasks = await memory.listTasks({ status: "done", limit: 100_000 });

	const due: BriefTaskEntry[] = [];
	const awaiting: BriefAwaitingEntry[] = [];
	const replyChecker = createChaseReplyChecker(agentDir, now);
	try {
		for (const item of activeTasks) {
			if (!isBriefTask(item)) continue;
			const dueAt = dueMs(item.due);
			if (item.direction === "owes_me") {
				const reply = replyChecker.replyFor(item);
				const detail = [
					item.peer.trim(),
					`已等 ${formatWaited(item.createdAt, nowMs)}`,
					reply.state === "replied" ? "对方可能已回复" : "",
				]
					.filter(Boolean)
					.join(" · ");
				awaiting.push({
					kind: "task",
					id: item.id,
					title: item.title,
					...(detail ? { detail } : {}),
				});
				continue;
			}
			if (!Number.isFinite(dueAt) || dueAt > dayEndMs) continue;
			due.push({
				id: item.id,
				title: item.title,
				due: item.due,
				overdue: dueAt < nowMs,
				...(item.priority ? { priority: item.priority } : {}),
			});
		}
	} finally {
		replyChecker.close();
	}
	const priorityRank = (entry: BriefTaskEntry): number => {
		const label = priorityLabel(entry.priority);
		return label ? Number(label.slice(1)) : 4;
	};
	due.sort(
		(a, b) =>
			(dueMs(a.due) ?? Number.POSITIVE_INFINITY) - (dueMs(b.due) ?? Number.POSITIVE_INFINITY) ||
			priorityRank(a) - priorityRank(b),
	);
	awaiting.push(...collectFollowups(agentDir, dayEndMs));

	const done: BriefDoneEntry[] = [];
	const dayStartSec = Math.floor(dayStart.getTime() / 1000);
	const nowSec = Math.floor(nowMs / 1000);
	const closedToday = doneTasks
		.filter((item) => isBriefTask(item))
		.filter((item) => item.closedAt !== undefined && item.closedAt >= dayStartSec && item.closedAt <= nowSec)
		.sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
	for (const item of closedToday) {
		const outcome = item.outcome?.trim();
		done.push({
			kind: "task",
			id: item.id,
			title: item.title,
			...(outcome ? { detail: outcome } : {}),
		});
	}

	let attention: BriefAttentionEntry[] = [];
	if (existsSync(getStateDbPath(agentDir))) {
		const store = AssistantStore.open(agentDir);
		try {
			attention = collectAttention(agentDir, store);
			done.push(...collectAssistantDone(store, dayStart, now));
		} finally {
			store.close();
		}
	}

	const counts: BriefCounts = {
		due: due.length,
		overdue: due.filter((entry) => entry.overdue).length,
		attention: attention.length,
		awaiting: awaiting.length,
		done: done.length,
	};
	return { entries: { due, attention, awaiting, done }, counts };
}

function sectionHeader(label: string, count: number): string {
	return `**${label}（${count}）**`;
}

function renderDue(lines: string[], entries: readonly BriefTaskEntry[], now: Date): void {
	for (const entry of entries.slice(0, MAX_DUE_LINES)) {
		const tags = [entry.overdue ? "已逾期" : "今天到期"];
		const priority = priorityLabel(entry.priority);
		if (priority) tags.push(priority);
		const when = formatDue(entry.due, now);
		if (when) tags.push(when);
		lines.push(`- ${clip(entry.title, 90)}（${tags.join(" · ")}）`);
	}
	if (entries.length > MAX_DUE_LINES) lines.push(`- ……还有 ${entries.length - MAX_DUE_LINES} 条`);
}

function renderAttention(lines: string[], entries: readonly BriefAttentionEntry[]): void {
	for (const entry of entries.slice(0, MAX_ATTENTION_LINES)) {
		const verb = entry.kind === "approval" ? "需确认" : "待回答";
		if (entry.question) {
			const ref = entry.title && entry.title !== "待回答问题" ? `（${clip(entry.title, 40)}）` : "";
			lines.push(`- ${verb}：${clip(entry.question, 90)}${ref}`);
			continue;
		}
		const urgency = entry.urgency ? `（${entry.urgency}）` : "";
		lines.push(`- ${verb}：${clip(entry.title, 90)}${urgency}`);
	}
	if (entries.length > MAX_ATTENTION_LINES) lines.push(`- ……还有 ${entries.length - MAX_ATTENTION_LINES} 条`);
}

function renderAwaiting(lines: string[], entries: readonly BriefAwaitingEntry[]): void {
	for (const entry of entries.slice(0, MAX_AWAITING_LINES)) {
		if (entry.kind === "task") {
			const peer = entry.detail ? `（${clip(entry.detail, 30)}）` : "";
			lines.push(`- 等对方：${clip(entry.title, 90)}${peer}`);
			continue;
		}
		const clock = formatClock(entry.at);
		lines.push(`- 回访：${clip(entry.title, 90)}${clock ? ` · ${clock}` : ""}`);
	}
	if (entries.length > MAX_AWAITING_LINES) lines.push(`- ……还有 ${entries.length - MAX_AWAITING_LINES} 条`);
}

function renderDone(lines: string[], entries: readonly BriefDoneEntry[]): void {
	for (const entry of entries.slice(0, MAX_DONE_LINES)) {
		const detail = entry.detail ? `：${clip(entry.detail, 60)}` : "";
		lines.push(`- ${clip(entry.title, 80)}${detail}`);
	}
	if (entries.length > MAX_DONE_LINES) lines.push(`- ……还有 ${entries.length - MAX_DONE_LINES} 条`);
}

function clipBrief(text: string): string {
	const chars = [...text];
	return chars.length <= MAX_BRIEF_CHARS ? text : `${chars.slice(0, MAX_BRIEF_CHARS - 1).join("")}…`;
}

function renderBrief(period: BriefPeriod, now: Date, entries: BriefEntries): string {
	const label = `${now.getMonth() + 1} 月 ${now.getDate()} 日 ${WEEKDAYS[now.getDay()]}`;
	const lines: string[] = [];
	if (period === "morning") {
		if (entries.due.length === 0 && entries.attention.length === 0 && entries.awaiting.length === 0) {
			return `早上好。今天（${label}）没有到期的任务，也没有等你拍板、回答或待回执的事。`;
		}
		lines.push(`早上好，这是今天的简报（${label}）。`);
		if (entries.due.length > 0) {
			lines.push("", sectionHeader("今天到期 / 已逾期", entries.due.length));
			renderDue(lines, entries.due, now);
		}
		if (entries.attention.length > 0) {
			lines.push("", sectionHeader("等你拍板 / 回答", entries.attention.length));
			renderAttention(lines, entries.attention);
		}
		if (entries.awaiting.length > 0) {
			lines.push("", sectionHeader("待回执 / 今天回访", entries.awaiting.length));
			renderAwaiting(lines, entries.awaiting);
		}
		return clipBrief(lines.join("\n"));
	}
	const unfinished = entries.due.length + entries.attention.length + entries.awaiting.length;
	if (entries.done.length === 0 && unfinished === 0) {
		return `今天的收尾（${label}）：今天没有记录到新完成的事，也没有到期的未收尾事项。`;
	}
	lines.push(`今天的收尾（${label}）：`);
	if (entries.done.length > 0) {
		lines.push("", sectionHeader("今天完成", entries.done.length));
		renderDone(lines, entries.done);
	}
	if (entries.due.length > 0) {
		lines.push("", sectionHeader("到期还没收尾", entries.due.length));
		renderDue(lines, entries.due, now);
	}
	if (entries.attention.length > 0) {
		lines.push("", sectionHeader("等你拍板 / 回答", entries.attention.length));
		renderAttention(lines, entries.attention);
	}
	if (entries.awaiting.length > 0) {
		lines.push("", sectionHeader("待回执 / 回访", entries.awaiting.length));
		renderAwaiting(lines, entries.awaiting);
	}
	return clipBrief(lines.join("\n"));
}

export async function buildDailyBrief(
	agentDir: string,
	options: { period: BriefPeriod; now: Date },
): Promise<DailyBrief> {
	const { entries, counts } = await collectBriefEntries(agentDir, options.now);
	return {
		schema: 1,
		period: options.period,
		date: localDateKey(options.now),
		generated_at: options.now.toISOString(),
		counts,
		text: renderBrief(options.period, options.now, entries),
	};
}

/** Read-only Shui tool: build today's brief for the current or requested period. */
export function createShuiDailyBriefTool(agentDir: string, options: { now?: Date } = {}): ToolDefinition {
	return defineTool({
		name: "shui_daily_brief",
		label: "今日简报",
		description:
			"只读生成当前每日简报：morning 列出今天到期/已逾期的任务、等你拍板或回答的事项、待回执和今天回访；evening 列出今天完成的事和还没收尾的事。对方问「今天有什么要看的 / 今天完成什么 / 今天收尾没」时使用，再把关键内容简短回给对方。",
		parameters: Type.Object({
			period: Type.Optional(Type.String({ description: "morning | evening；省略按当前本地时间自动选择" })),
		}),
		execute: async (_toolCallId, params) => {
			const now = options.now ?? new Date();
			const requested = typeof params.period === "string" ? params.period.trim().toLowerCase() : "";
			const period: BriefPeriod =
				requested === "morning" || requested === "evening" ? requested : defaultBriefPeriod(now);
			const brief = await buildDailyBrief(agentDir, { period, now });
			return { content: [{ type: "text" as const, text: brief.text }], details: {} };
		},
	});
}
