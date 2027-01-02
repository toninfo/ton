/**
 * "Chase" (替你追单) for requests we are waiting on: active memory tasks with direction=owes_me.
 *
 * Each entry knows who owes a reply (peer), how long we have waited, whether the peer actually
 * replied in the WeChat archive, and a deterministic follow-up draft. Internal colleagues can be
 * chased by mail (24 h cooldown per task, never when the peer already replied); other channels get
 * a copyable draft. The memory probe surfaces these tasks once their wait window opens so the
 * inbox/bubbles remind the user instead of silently dropping owes_me tasks.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { dayString } from "../kb/date.ts";
import { getKbDir } from "../kb/paths.ts";
import { resolveWechatArchiveRoot, WechatArchiveIndex } from "../kb/wechat/archive-index.ts";
import { loadWechatNames, sessionPeer } from "../kb/wechat/names.ts";
import { loadWechatSelfIds } from "../kb/wechat/self-ids.ts";
import { createMemoryService } from "../memory/service.ts";
import type { MemoryItem } from "../memory/types.ts";
import { loadPeopleAliases, normalizePersonName } from "../people-aliases.ts";
import { DAY, HOUR, MINUTE, parseDue } from "../time.ts";
import { sendAssistantMail } from "./mail.ts";
import { ensureAssistantDir, getAssistantDir } from "./paths.ts";
import type { AssistantStore } from "./store.ts";
import { clip } from "./util.ts";

/** Default wait before reminding when an owes_me task has neither a due nor remind_before_hours. */
export const CHASE_DEFAULT_WAIT_HOURS = 24;
/** Same task is not chased by mail twice within this window. */
export const CHASE_EMAIL_COOLDOWN_HOURS = 24;
const CHASE_JOURNAL_FILENAME = "chase-journal.jsonl";
const WECHAT_LOOKBACK_DAYS = 365;
const INTERNAL_EMAIL_RE = /^[a-z0-9._%+-]+@(?:[a-z0-9-]+\.)*opennews\.com\.cn$/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;

export type ChaseChannel = "email" | "wechat" | "manual";

export interface ChaseReplyInfo {
	state: "replied" | "waiting" | "unknown";
	via?: "wechat";
	at?: string;
	excerpt?: string;
}

export interface ChaseJournalRecord {
	at: string;
	task_id: string;
	ok: boolean;
	channel?: string;
	to?: string;
	subject?: string;
	message_id?: string;
	reason?: string;
}

export interface ChaseEntry {
	id: string;
	title: string;
	peer: string;
	due?: string;
	created_at: string;
	waiting_hours: number;
	waiting_text: string;
	overdue: boolean;
	chase_due_at: string;
	reply: ChaseReplyInfo;
	channel: ChaseChannel;
	email?: string;
	draft: string;
	chases: number;
	last_chased_at?: string;
	last_channel?: string;
}

function localDateKey(now: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Local `MM-DD HH:mm` for an ISO timestamp, or an empty string when unparseable. */
export function formatChaseTime(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return "";
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function isEmailLike(value: string): boolean {
	return /^[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/.test(value.trim());
}

/** Human readable elapsed time since the request was recorded. */
export function formatWaited(createdAtSec: number, nowMs: number): string {
	const ms = Math.max(0, nowMs - createdAtSec * 1000);
	const minutes = Math.floor(ms / MINUTE);
	if (minutes < 60) return `${Math.max(1, minutes)} 分钟`;
	const hours = Math.floor(ms / HOUR);
	if (hours < 48) return `${hours} 小时`;
	return `${Math.floor(hours / 24)} 天`;
}

function reminderHoursOf(item: MemoryItem): number {
	return item.remindBeforeHours !== undefined && item.remindBeforeHours > 0 ? item.remindBeforeHours : 0;
}

/** When the reminder window for an owes_me task opens. Due uses remind_before_hours; no due uses it as a wait. */
export function chaseDueMs(item: MemoryItem): number {
	const remind = reminderHoursOf(item);
	if (item.due) {
		const due = parseDue(item.due);
		if (!due) return item.createdAt * 1000;
		return due.getTime() - remind * HOUR;
	}
	const wait = remind > 0 ? remind : CHASE_DEFAULT_WAIT_HOURS;
	return item.createdAt * 1000 + wait * HOUR;
}

/** Whether an active owes_me task should surface as a reminder now. Monotonic in `nowMs`. */
export function chaseWindowOpen(item: MemoryItem, nowMs: number): boolean {
	if (item.direction !== "owes_me") return false;
	return nowMs >= chaseDueMs(item);
}

/** The internal/work email associated with a chase task, if the peer or task text carries one. */
export function chaseEmail(item: MemoryItem): string | undefined {
	const peer = item.peer.trim();
	if (isEmailLike(peer)) return peer.toLowerCase();
	const haystack = [item.title, item.body, ...item.links].join("\n");
	const match = haystack.match(EMAIL_RE);
	return match?.[0]?.toLowerCase();
}

function honorificFor(agentDir: string, peer: string): string {
	const clean = peer.trim();
	if (!clean || isEmailLike(clean)) return "";
	try {
		const entries = loadPeopleAliases(agentDir, agentDir).entries;
		const key = normalizePersonName(clean);
		const entry = entries.find(
			(item) =>
				normalizePersonName(item.canonical) === key ||
				normalizePersonName(item.preferred) === key ||
				item.aliases.some((alias) => normalizePersonName(alias) === key),
		);
		if (entry?.preferred) return entry.preferred;
	} catch {
		// Fall back to the generic honorific rule.
	}
	if (/(?:老师|总|经理|总监|先生|女士|博士|教授|哥|姐)$/.test(clean)) return clean;
	if (/^[一-鿿]{2,4}$/.test(clean)) return `${clean.slice(0, 1)}老师`;
	return clean;
}

/** Deterministic follow-up text; email drafts carry a respectful greeting, chat drafts are one line. */
export function chaseDraftFor(agentDir: string, item: MemoryItem, channel: ChaseChannel): string {
	const title = clip(item.title.trim() || "之前提的事", 80);
	const name = honorificFor(agentDir, item.peer);
	const due = item.due?.trim();
	const dueLabel = due ? `（约定 ${clip(due, 20)}）` : "";
	if (channel === "email") {
		return `${name ? `${name}，您好：` : "您好："}\n\n想跟进一下「${title}」${dueLabel}：我这边还在等您的回复/结果，方便时麻烦同步一下进展，谢谢。`;
	}
	return `${name ? `${name}，` : ""}之前提的「${title}」${dueLabel}现在方便同步下进展吗？我这边还等着这个回复，谢谢。`;
}

function findDmSession(
	index: WechatArchiveIndex,
	names: Map<string, string>,
	peer: string,
	sessionHint: string,
	now: Date,
): string | undefined {
	const hint = sessionHint.trim();
	if (hint && !hint.startsWith("群_") && hint.includes("__")) return hint;
	const peerKey = normalizePersonName(peer);
	if (!peerKey) return undefined;
	const sessions = index
		.sessionDigest(dayString(new Date(now.getTime() - WECHAT_LOOKBACK_DAYS * DAY)), 5000)
		.filter((row) => row.kind === "dm");
	let best: { session: string; ts: number } | undefined;
	for (const row of sessions) {
		const rawPeer = sessionPeer(row.session) || row.peer;
		const name = names.get(rawPeer) ?? names.get(row.peer) ?? "";
		const matched =
			normalizePersonName(row.peer) === peerKey ||
			normalizePersonName(rawPeer) === peerKey ||
			(name !== "" && normalizePersonName(name) === peerKey);
		if (!matched) continue;
		const ts = row.last_msg_ts ? Date.parse(row.last_msg_ts) : 0;
		const stamp = Number.isFinite(ts) ? ts : 0;
		if (!best || stamp > best.ts) best = { session: row.session, ts: stamp };
	}
	return best?.session;
}

export interface ChaseReplyChecker {
	replyFor(item: MemoryItem): ChaseReplyInfo;
	close(): void;
}

/** Lazily opens the WeChat archive index once per batch and checks whether a DM peer replied. */
export function createChaseReplyChecker(agentDir: string, now: Date): ChaseReplyChecker {
	let loaded = false;
	let index: WechatArchiveIndex | undefined;
	let names: Map<string, string> | undefined;
	const load = (): void => {
		if (loaded) return;
		loaded = true;
		const root = resolveWechatArchiveRoot(agentDir);
		if (!root) return;
		try {
			const selfIds = new Set([...loadWechatSelfIds(agentDir), "我"]);
			const next = new WechatArchiveIndex(root, join(getKbDir(agentDir), "wechat-index.sqlite"), { selfIds });
			next.sync();
			names = loadWechatNames(agentDir);
			index = next;
		} catch {
			index = undefined;
			names = undefined;
		}
	};
	return {
		replyFor(item: MemoryItem): ChaseReplyInfo {
			if (!item.createdAt || item.createdAt <= 0) return { state: "unknown" };
			load();
			if (!index || !names) return { state: "unknown" };
			const session = findDmSession(index, names, item.peer, item.session, now);
			if (!session) return { state: "unknown" };
			const reply = index.latestIncomingAfter(session, new Date(item.createdAt * 1000).toISOString());
			if (reply) {
				return {
					state: "replied",
					via: "wechat",
					at: reply.ts,
					excerpt: clip(reply.text.replace(/\s+/g, " ").trim(), 120),
				};
			}
			return { state: "waiting", via: "wechat" };
		},
		close(): void {
			index?.close();
			index = undefined;
			names = undefined;
			loaded = true;
		},
	};
}

export function chaseJournalPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), CHASE_JOURNAL_FILENAME);
}

export function readChaseJournal(agentDir: string, limit = 2000): ChaseJournalRecord[] {
	const path = chaseJournalPath(agentDir);
	if (!existsSync(path)) return [];
	const out: ChaseJournalRecord[] = [];
	try {
		for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				const record = parsed as Partial<ChaseJournalRecord>;
				if (typeof record.task_id === "string" && typeof record.at === "string") {
					out.push(record as ChaseJournalRecord);
				}
			} catch {
				// Skip a damaged line instead of losing the rest of the journal.
			}
		}
	} catch {
		return [];
	}
	return out.slice(-limit);
}

export function appendChaseJournal(agentDir: string, record: ChaseJournalRecord): void {
	try {
		ensureAssistantDir(agentDir);
		appendFileSync(chaseJournalPath(agentDir), `${JSON.stringify({ schema: 1, ...record })}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
	} catch {
		// Observation log failure must not break chase handling.
	}
}

/** All active owes_me tasks with wait time, WeChat reply state, channel and follow-up draft. */
export async function collectChaseEntries(agentDir: string, now: Date): Promise<ChaseEntry[]> {
	const service = createMemoryService(agentDir);
	const tasks = await service.listTasks({ status: "active", limit: 100_000 });
	const chaseTasks = tasks
		.filter((item) => item.direction === "owes_me")
		.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	if (chaseTasks.length === 0) return [];
	const sentByTask = new Map<string, ChaseJournalRecord[]>();
	for (const record of readChaseJournal(agentDir)) {
		if (!record.ok) continue;
		const list = sentByTask.get(record.task_id) ?? [];
		list.push(record);
		sentByTask.set(record.task_id, list);
	}
	const checker = createChaseReplyChecker(agentDir, now);
	const nowMs = now.getTime();
	try {
		return chaseTasks.map((item) => {
			const reply = checker.replyFor(item);
			const email = chaseEmail(item);
			const channel: ChaseChannel = email ? "email" : reply.via === "wechat" ? "wechat" : "manual";
			const sent = sentByTask.get(item.id) ?? [];
			const last = sent.at(-1);
			const dueAt = item.due ? parseDue(item.due)?.getTime() : undefined;
			return {
				id: item.id,
				title: item.title,
				peer: item.peer,
				...(item.due ? { due: item.due } : {}),
				created_at: new Date(item.createdAt * 1000).toISOString(),
				waiting_hours: Math.max(0, Math.round(((nowMs - item.createdAt * 1000) / HOUR) * 10) / 10),
				waiting_text: formatWaited(item.createdAt, nowMs),
				overdue: dueAt !== undefined && dueAt < nowMs,
				chase_due_at: new Date(chaseDueMs(item)).toISOString(),
				reply,
				channel,
				...(email ? { email } : {}),
				draft: chaseDraftFor(agentDir, item, channel),
				chases: sent.length,
				...(last ? { last_chased_at: last.at, ...(last.channel ? { last_channel: last.channel } : {}) } : {}),
			};
		});
	} finally {
		checker.close();
	}
}

export interface SendChaseInput {
	agentDir: string;
	store: AssistantStore;
	id: string;
	now: Date;
	to?: string;
	account?: string;
	reason?: string;
}

export interface SendChaseResult {
	ok: boolean;
	reason?: string;
	task_id?: string;
	title?: string;
	peer?: string;
	channel?: ChaseChannel;
	to?: string;
	subject?: string;
	message_id?: string;
	draft?: string;
	reply?: ChaseReplyInfo;
	last_at?: string;
	chases?: number;
	existing?: { id: number; ts: string; subject: string; to: string[] };
}

/**
 * Send one internal follow-up mail for an owes_me task. Refuses when the peer already replied in
 * WeChat, when the target is not an internal colleague mailbox, or when the task was chased in
 * the last 24 hours. Never sends WeChat messages.
 */
export async function sendChase(input: SendChaseInput): Promise<SendChaseResult> {
	const service = createMemoryService(input.agentDir);
	const tasks = await service.listTasks({ status: "active", limit: 100_000 });
	const ref = input.id.trim();
	const matching = tasks.filter(
		(item) => item.direction === "owes_me" && (item.id === ref || item.id.startsWith(ref)),
	);
	const item = matching.find((entry) => entry.id === ref) ?? (matching.length === 1 ? matching[0] : undefined);
	if (!item) return { ok: false, reason: matching.length > 1 ? "ambiguous" : "not-found" };
	const checker = createChaseReplyChecker(input.agentDir, input.now);
	let reply: ChaseReplyInfo;
	try {
		reply = checker.replyFor(item);
	} finally {
		checker.close();
	}
	const email = (input.to?.trim() || chaseEmail(item) || "").toLowerCase();
	const channel: ChaseChannel = email ? "email" : reply.via === "wechat" ? "wechat" : "manual";
	const draft = chaseDraftFor(input.agentDir, item, email ? "email" : channel);
	const journal = readChaseJournal(input.agentDir);
	const sentRecords = journal.filter((entry) => entry.task_id === item.id && entry.ok);
	const lastSent = sentRecords.at(-1);
	const reject = (reason: string, extra: Partial<SendChaseResult> = {}): SendChaseResult => {
		appendChaseJournal(input.agentDir, {
			at: input.now.toISOString(),
			task_id: item.id,
			ok: false,
			channel,
			...(email ? { to: email } : {}),
			reason,
		});
		return {
			ok: false,
			reason,
			task_id: item.id,
			title: item.title,
			peer: item.peer,
			channel,
			...(email ? { to: email } : {}),
			draft,
			reply,
			...extra,
		};
	};
	if (reply.state === "replied") return reject("already-replied", reply.at ? { last_at: reply.at } : {});
	if (!email) return reject("no-email");
	if (!INTERNAL_EMAIL_RE.test(email)) return reject("external-recipient");
	if (lastSent && input.now.getTime() - Date.parse(lastSent.at) < CHASE_EMAIL_COOLDOWN_HOURS * HOUR) {
		return reject("cooldown", { last_at: lastSent.at });
	}
	const subject = `跟进：${clip(item.title.trim() || "之前提的事", 60)}`;
	const result = await sendAssistantMail(
		input.agentDir,
		input.store,
		{
			to: email,
			subject,
			body: draft,
			dedupeKey: `chase:${item.id}:${localDateKey(input.now)}`,
			reason: input.reason?.trim() || "替你追单：内部同事催办，低风险",
			...(input.account ? { account: input.account } : {}),
		},
		input.now,
	);
	if (result.duplicate) {
		appendChaseJournal(input.agentDir, {
			at: input.now.toISOString(),
			task_id: item.id,
			ok: false,
			channel: "email",
			to: email,
			subject,
			reason: "duplicate",
		});
		return {
			ok: false,
			reason: "duplicate",
			task_id: item.id,
			title: item.title,
			peer: item.peer,
			channel: "email",
			to: email,
			subject,
			draft,
			reply,
			...(result.existing ? { existing: result.existing } : {}),
		};
	}
	appendChaseJournal(input.agentDir, {
		at: input.now.toISOString(),
		task_id: item.id,
		ok: true,
		channel: "email",
		to: email,
		subject,
		...(result.messageId ? { message_id: result.messageId } : {}),
	});
	try {
		await service.updateTask(item.id, {
			appendNote: `已催办（邮件 ${email}，${localDateKey(input.now)}）`,
		});
	} catch {
		// The mail is already sent; a failed note sync must not report the chase as failed.
	}
	return {
		ok: true,
		task_id: item.id,
		title: item.title,
		peer: item.peer,
		channel: "email",
		to: email,
		subject,
		draft,
		reply,
		...(result.messageId ? { message_id: result.messageId } : {}),
		chases: sentRecords.length + 1,
	};
}

function formatReplyLine(reply: ChaseReplyInfo): string {
	if (reply.state === "replied") {
		const when = reply.at ? ` ${formatChaseTime(reply.at)}` : "";
		const excerpt = reply.excerpt ? `：「${clip(reply.excerpt, 60)}」` : "";
		return `对方可能已回复（${reply.via === "wechat" ? "微信" : "归档"}${when}）${excerpt}`;
	}
	if (reply.state === "waiting") return "对方还没回复（微信里暂无回复）";
	return "无法自动核对回复";
}

/** Read-only Shui tool: list pending chases with reply state and a copyable draft. */
export function createShuiChaseListTool(agentDir: string, options: { now?: Date } = {}): ToolDefinition {
	return defineTool({
		name: "shui_chase_list",
		label: "待回执",
		description:
			"只读列出正在等对方回复/交付的事（任务库 direction=owes_me）：等谁、等了多久、对方是否已回复，并附可直接复制的催办文案。对方问「谁还没回我 / 等谁回复 / 帮我追一下」时使用。",
		parameters: Type.Object({}),
		execute: async () => {
			const now = options.now ?? new Date();
			const entries = await collectChaseEntries(agentDir, now);
			if (entries.length === 0) {
				return { content: [{ type: "text" as const, text: "没有待回执的事。" }], details: {} };
			}
			const lines = [`待回执（${entries.length}）：`];
			for (const entry of entries.slice(0, 10)) {
				const due = entry.due ? ` · 约定 ${entry.due}` : "";
				const chased = entry.chases > 0 ? ` · 已催办 ${entry.chases} 次` : "";
				lines.push(
					`- ${entry.id} 等 ${entry.peer || "对方"}：${entry.title}（已等 ${entry.waiting_text}${due}${chased}）`,
					`  回复：${formatReplyLine(entry.reply)}`,
					`  催办文案：${entry.draft.replace(/\n+/g, " ")}`,
				);
			}
			if (entries.length > 10) lines.push(`- ……还有 ${entries.length - 10} 条`);
			return { content: [{ type: "text" as const, text: lines.join("\n") }], details: {} };
		},
	});
}
