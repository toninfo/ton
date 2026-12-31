/**
 * Direct conversation storage and inbox question bridging for Shui.
 *
 * Normal chat turns run through Shui's pi AgentSession (`shui-agent.ts`); this module owns the
 * visible chat transcript, attachments/quotes, questions asked by inbox tasks, and read state.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { killProcessTree } from "../../utils/shell.ts";
import { type ChatAttachment, chatAttachmentFilePath, parseChatAttachments } from "./chat-files.ts";
import { clearChatCancel, consumeChatCancel, createChatProgressReporter, registerChatAbort } from "./chat-progress.ts";
import { type ChatQueueItem, kickChatQueue, loadChatQueue } from "./chat-queue.ts";
import { chatTaskState, listAllChatTasks, listChatTasks, removeChatTask } from "./chat-tasks.ts";
import { latestFeedbackStatuses } from "./feedback-status.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { acquireNamedLock, inspectNamedLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";
import { workAgentName } from "./profile/core.ts";
import {
	appendShuiAgentNote,
	approvalQuestionText,
	approveToolApproval,
	attachApprovalQuestion,
	expireApprovedApprovalIfUnused,
	markShuiChatSeen,
	openToolApprovals,
	rejectToolApproval,
	resetShuiAgentState,
	runShuiAgentTurn,
	type ShuiAgentTurnOptions,
	type ShuiAgentTurnResult,
	type ShuiSeedMessage,
	type ToolApprovalRecord,
} from "./shui-agent.ts";
import { ShuiAgentCancelledError } from "./shui-agent-session.ts";
import {
	detectMeaningfulConversation,
	detectUserFeedback,
	enqueueConversationReview,
	enqueueFeedbackReview,
} from "./shui-feedback.ts";
import { maybeSchedulePromiseFollowup } from "./shui-followup.ts";
import { isRecord } from "./util.ts";

const CHAT_LOCK = "chat";
const CHAT_LOCK_WAIT_MS = 5_000;
const CHAT_LOCK_MAX_AGE_MS = 10 * 60_000;
const CHAT_STATE_LIMIT = 500;
const CHAT_ACTIVE_LIMIT = 80;
const CHAT_HISTORY_DEFAULT = 100;
const CHAT_HISTORY_MAX = 200;
const CHAT_MAX_INPUT = 2000;
const CHAT_MAX_REPLY = 4000;

export type ChatAuthor = "user" | "shui";
export type ChatMessageKind =
	| "reply"
	| "task_ack"
	| "task_result"
	| "question"
	| "question_ack"
	| "look_result"
	| "item_result";
export type ChatItemResultStatus = "done" | "failed" | "blocked";
/** How an open question settled without a typed reply in the chat. */
export type ChatQuestionResolution = "approved" | "rejected" | "handled" | "closed" | "deleted";
export type ChatTaskExecutor = "ton" | "work";
export type ChatTaskStatus = "queued" | "running";

export interface ChatQuote {
	id?: string;
	author: ChatAuthor;
	text: string;
}

export interface ChatMessage {
	id: string;
	at: string;
	author: ChatAuthor;
	text: string;
	kind?: ChatMessageKind;
	task_id?: string;
	task_executor?: ChatTaskExecutor;
	task_agent?: string;
	/** For `question` / `item_result` messages: the inbox item this message belongs to. */
	ref_item_id?: string;
	ref_title?: string;
	answered_at?: string;
	/** For `question` messages settled elsewhere (approval, close, delete). */
	resolved_at?: string;
	resolution?: ChatQuestionResolution;
	/** For `item_result` messages: how the background work on `ref_item_id` ended. */
	result_status?: ChatItemResultStatus;
	/**
	 * For `question` messages spawned by a support-MCP colleague request: the request id. Its
	 * result is returned to the requester through MCP, so it must not be mirrored into this chat.
	 */
	support_request_id?: string;
	/** A yes/no approval question that can be answered with 同意 / 拒绝. */
	approval?: boolean;
	/** A failed verification question offering continue / accept partial / close. */
	verification?: boolean;
	/** Tool approval question produced by Shui's own pi AgentSession. */
	tool_approval_id?: string;
	/** Images or files attached to this message. */
	attachments?: ChatAttachment[];
	/** A previously quoted message. */
	quote?: ChatQuote;
	/** User message saved before the agent turn finished; cleared once the reply is stored. */
	pending?: boolean;
	/** The turn was interrupted (process killed/timed out) before a reply was stored. */
	interrupted?: boolean;
	/** Feedback review state attached when reading history (not stored in chat.json). */
	feedback?: {
		status: "pending" | "done" | "failed";
		summary?: string;
		error?: string;
		attempts?: number;
	};
}

export interface ChatTaskSummary {
	id: string;
	at: string;
	kind: "task" | "look";
	status: ChatTaskStatus;
	executor: ChatTaskExecutor;
	started_at?: string;
	user_text: string;
	agent?: string;
	log_path?: string;
	timeout_seconds?: number;
}

export interface ChatHistory {
	schema: 1;
	messages: ChatMessage[];
	tasks: ChatTaskSummary[];
	pending: boolean;
	unread_count: number;
	/** Messages across the active file and the archive; `messages` is one page of these. */
	total: number;
	has_more: boolean;
	/** Pending messages queued server-side for all clients. */
	queue: ChatQueueItem[];
}

export interface ChatSearchResult {
	schema: 1;
	query: string;
	/** Chronological, capped to the latest `limit` matches; `total` counts every match. */
	messages: ChatMessage[];
	total: number;
}

export interface ChatReadState {
	schema: 1;
	read_id: string;
	updated_at: string;
}

export interface ChatSendOptions {
	agentDir: string;
	cwd?: string;
	text: string;
	attachments?: ChatAttachment[];
	quote?: ChatQuote;
	questionId?: string;
	now?: Date;
	/** Tests can inject a fake Shui agent turn. */
	agentTurn?: typeof runShuiAgentTurn;
}

export interface ChatSendResult {
	ok: true;
	user: ChatMessage;
	reply: ChatMessage;
	/** The turn failed; the user message and failure reason are still stored in the transcript. */
	failed?: boolean;
}

function newChatId(prefix: string, now: Date): string {
	return `${prefix}-${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function clipText(value: string, max: number): string {
	return [...value].slice(0, max).join("");
}

export function chatStatePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat.json");
}

export function chatReadPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-read.json");
}

export function chatUnreadPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-unread.json");
}

export function chatArchiveDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-archive");
}

function parseChatQuote(raw: unknown): ChatQuote | undefined {
	if (!isRecord(raw)) return undefined;
	const text = typeof raw.text === "string" ? clipText(raw.text.trim(), 800) : "";
	if (!text) return undefined;
	const author: ChatAuthor = raw.author === "shui" ? "shui" : "user";
	const id = typeof raw.id === "string" ? raw.id.trim().slice(0, 120) : "";
	return { ...(id ? { id } : {}), author, text };
}

function parseChatMessage(raw: unknown): ChatMessage | undefined {
	if (!isRecord(raw)) return undefined;
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	const at = typeof raw.at === "string" ? raw.at : "";
	const author: ChatAuthor | undefined = raw.author === "user" ? "user" : raw.author === "shui" ? "shui" : undefined;
	const text = typeof raw.text === "string" ? raw.text.slice(0, 8000) : "";
	const attachments = parseChatAttachments(raw.attachments);
	const quote = parseChatQuote(raw.quote);
	if (!id || !author || (!text && !attachments?.length && !quote && raw.kind !== "question_ack")) return undefined;
	const kind: ChatMessageKind =
		raw.kind === "task_ack" ||
		raw.kind === "task_result" ||
		raw.kind === "question" ||
		raw.kind === "question_ack" ||
		raw.kind === "look_result" ||
		raw.kind === "item_result"
			? raw.kind
			: "reply";
	const executor: ChatTaskExecutor | undefined =
		raw.task_executor === "work" ? "work" : raw.task_executor === "ton" ? "ton" : undefined;
	const taskId = typeof raw.task_id === "string" ? raw.task_id : undefined;
	const taskAgent = typeof raw.task_agent === "string" ? raw.task_agent.slice(0, 80) : undefined;
	const refItemId = typeof raw.ref_item_id === "string" ? raw.ref_item_id : undefined;
	const refTitle = typeof raw.ref_title === "string" ? raw.ref_title.slice(0, 120) : undefined;
	const answeredAt = typeof raw.answered_at === "string" ? raw.answered_at : undefined;
	const resolvedAt = typeof raw.resolved_at === "string" ? raw.resolved_at : undefined;
	const resolution: ChatQuestionResolution | undefined =
		raw.resolution === "approved" ||
		raw.resolution === "rejected" ||
		raw.resolution === "handled" ||
		raw.resolution === "closed" ||
		raw.resolution === "deleted"
			? raw.resolution
			: undefined;
	const resultStatus: ChatItemResultStatus | undefined =
		raw.result_status === "done" || raw.result_status === "failed" || raw.result_status === "blocked"
			? raw.result_status
			: undefined;
	const supportRequestId =
		typeof raw.support_request_id === "string" ? raw.support_request_id.slice(0, 80) : undefined;
	const approval = raw.approval === true ? true : undefined;
	const verification = raw.verification === true ? true : undefined;
	const toolApprovalId = typeof raw.tool_approval_id === "string" ? raw.tool_approval_id.slice(0, 120) : undefined;
	const pending = raw.pending === true ? true : undefined;
	const interrupted = raw.interrupted === true ? true : undefined;
	return {
		id,
		at,
		author,
		text,
		...(kind !== "reply" ? { kind } : {}),
		...(taskId ? { task_id: taskId } : {}),
		...(executor ? { task_executor: executor } : {}),
		...(taskAgent ? { task_agent: taskAgent } : {}),
		...(refItemId ? { ref_item_id: refItemId } : {}),
		...(refTitle ? { ref_title: refTitle } : {}),
		...(answeredAt ? { answered_at: answeredAt } : {}),
		...(resolvedAt && resolution ? { resolved_at: resolvedAt, resolution } : {}),
		...(resultStatus ? { result_status: resultStatus } : {}),
		...(supportRequestId ? { support_request_id: supportRequestId } : {}),
		...(approval ? { approval: true } : {}),
		...(verification ? { verification: true } : {}),
		...(toolApprovalId ? { tool_approval_id: toolApprovalId } : {}),
		...(attachments ? { attachments } : {}),
		...(quote ? { quote } : {}),
		...(pending ? { pending: true } : {}),
		...(interrupted ? { interrupted: true } : {}),
	};
}

export function loadChatMessages(agentDir: string): ChatMessage[] {
	const path = chatStatePath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || !Array.isArray(raw.messages)) return [];
		return raw.messages
			.map(parseChatMessage)
			.filter((message): message is ChatMessage => message !== undefined)
			.slice(-CHAT_STATE_LIMIT);
	} catch {
		return [];
	}
}

function archiveMessages(agentDir: string, messages: ChatMessage[]): void {
	if (messages.length === 0) return;
	const dir = chatArchiveDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const byMonth = new Map<string, ChatMessage[]>();
	for (const message of messages) {
		const month = /^\d{4}-\d{2}/.exec(message.at ?? "")?.[0] ?? new Date().toISOString().slice(0, 7);
		const list = byMonth.get(month) ?? [];
		list.push(message);
		byMonth.set(month, list);
	}
	for (const [month, list] of byMonth) {
		const path = join(dir, `${month}.jsonl`);
		const text = list.map((message) => `${JSON.stringify(message)}\n`).join("");
		appendFileSync(path, text, { mode: 0o600 });
	}
}

function saveChatMessages(agentDir: string, messages: ChatMessage[]): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	let active = messages.slice(-CHAT_STATE_LIMIT);
	if (messages.length > CHAT_ACTIVE_LIMIT) {
		const overflow = messages.slice(0, messages.length - CHAT_ACTIVE_LIMIT);
		archiveMessages(agentDir, overflow);
		active = messages.slice(-CHAT_ACTIVE_LIMIT);
	}
	atomicWriteFile(chatStatePath(agentDir), `${JSON.stringify({ schema: 1, messages: active }, null, 2)}\n`);
}

function loadChatRead(agentDir: string): ChatReadState | undefined {
	const path = chatReadPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || typeof raw.read_id !== "string") return undefined;
		return {
			schema: 1,
			read_id: raw.read_id,
			updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
		};
	} catch {
		return undefined;
	}
}

function saveChatRead(agentDir: string, readId: string): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	const state: ChatReadState = { schema: 1, read_id: readId, updated_at: new Date().toISOString() };
	atomicWriteFile(chatReadPath(agentDir), `${JSON.stringify(state, null, 2)}\n`);
}

function unreadMessages(messages: ChatMessage[], readState: ChatReadState | undefined): ChatMessage[] {
	if (!readState) return [];
	const index = readState.read_id ? messages.findIndex((message) => message.id === readState.read_id) : -1;
	const after = readState.read_id && index >= 0 ? messages.slice(index + 1) : messages;
	// A question answered or settled from another surface (inbox/TUI, approval card, item closed)
	// is handled even if the chat page was never opened, so it must not keep the dot/tray blinking.
	return after.filter(
		(message) => message.author === "shui" && !(message.kind === "question" && questionSettled(message)),
	);
}

function questionSettled(message: ChatMessage): boolean {
	return Boolean(message.answered_at || message.resolved_at);
}

function syncChatUnread(agentDir: string, messages: ChatMessage[]): number {
	const count = unreadMessages(messages, loadChatRead(agentDir)).length;
	try {
		mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
		atomicWriteFile(
			chatUnreadPath(agentDir),
			`${JSON.stringify({ schema: 1, count, unread: count > 0, updated_at: new Date().toISOString() }, null, 2)}\n`,
		);
	} catch {
		// Unread summary is best-effort; chat.json remains the source of truth.
	}
	return count;
}

export function chatUnread(agentDir: string): { schema: 1; count: number; unread: boolean } {
	const count = unreadMessages(loadChatMessages(agentDir), loadChatRead(agentDir)).length;
	return { schema: 1, count, unread: count > 0 };
}

export async function markChatRead(agentDir: string): Promise<{ schema: 1; ok: true; count: 0; read_id: string }> {
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		const readId = messages.at(-1)?.id ?? "";
		saveChatRead(agentDir, readId);
		syncChatUnread(agentDir, messages);
		return { schema: 1, ok: true, count: 0, read_id: readId };
	} finally {
		lock.release();
	}
}

function readAllArchivedChatMessages(agentDir: string): ChatMessage[] {
	const dir = chatArchiveDir(agentDir);
	if (!existsSync(dir)) return [];
	let names: string[] = [];
	try {
		names = readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
	} catch {
		return [];
	}
	const messages: ChatMessage[] = [];
	for (const name of names) {
		try {
			const lines = readFileSync(join(dir, name), "utf8").split("\n");
			for (const line of lines) {
				if (!line.trim()) continue;
				const message = parseChatMessage(JSON.parse(line));
				if (message) messages.push(message);
			}
		} catch {
			// Skip a malformed archive line/file; newer files remain readable.
		}
	}
	return messages;
}

export function readArchivedChatMessages(agentDir: string, limit = 100): ChatMessage[] {
	const messages = readAllArchivedChatMessages(agentDir);
	const max = Math.max(1, Math.min(500, Math.floor(limit)));
	return messages.slice(-max);
}

/**
 * Full conversation in chronological order: archived months first, then the active file. A message
 * that exists in both keeps the active copy (it may carry a later answer/resolution) without
 * duplicating its position.
 */
export function allChatMessages(agentDir: string): ChatMessage[] {
	const archived = readAllArchivedChatMessages(agentDir);
	const active = loadChatMessages(agentDir);
	if (archived.length === 0) return active;
	const activeById = new Map(active.map((message) => [message.id, message]));
	const seen = new Set<string>();
	const merged: ChatMessage[] = [];
	for (const message of archived) {
		if (seen.has(message.id)) continue;
		seen.add(message.id);
		merged.push(activeById.get(message.id) ?? message);
	}
	for (const message of active) {
		if (seen.has(message.id)) continue;
		seen.add(message.id);
		merged.push(message);
	}
	return merged;
}

/** Case-insensitive substring search across the active conversation and the archive. */
export function searchChatMessages(agentDir: string, options: { query: string; limit?: number }): ChatSearchResult {
	const query = options.query.trim();
	if (!query) return { schema: 1, query: "", messages: [], total: 0 };
	const needle = query.toLowerCase();
	const requested = Math.floor(options.limit ?? 50);
	const limit = Math.max(1, Math.min(500, Number.isFinite(requested) ? requested : 50));
	const matches = allChatMessages(agentDir).filter((message) => {
		if (message.text.toLowerCase().includes(needle)) return true;
		return Boolean(message.ref_title?.toLowerCase().includes(needle));
	});
	return { schema: 1, query, messages: matches.slice(-limit), total: matches.length };
}

async function appendMessages(agentDir: string, entries: ChatMessage[]): Promise<void> {
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		if (!loadChatRead(agentDir)) saveChatRead(agentDir, messages.at(-1)?.id ?? "");
		messages.push(...entries);
		saveChatMessages(agentDir, messages);
		syncChatUnread(agentDir, loadChatMessages(agentDir));
	} finally {
		lock.release();
	}
}

/** Rewrite archived question lines to mark one (and any other open question for the item) answered. */
function markArchivedQuestionAnswered(
	agentDir: string,
	questionMessageId: string,
	itemId: string,
	stamp: string,
): ChatMessage | undefined {
	const dir = chatArchiveDir(agentDir);
	if (!existsSync(dir)) return undefined;
	let names: string[] = [];
	try {
		names = readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
	} catch {
		return undefined;
	}
	let answered: ChatMessage | undefined;
	for (const name of names) {
		const path = join(dir, name);
		let lines: string[];
		try {
			lines = readFileSync(path, "utf8").split("\n");
		} catch {
			continue;
		}
		let changed = false;
		const output: string[] = [];
		for (const line of lines) {
			if (!line.trim()) continue;
			let raw: unknown;
			try {
				raw = JSON.parse(line);
			} catch {
				output.push(line);
				continue;
			}
			if (isRecord(raw)) {
				const id = typeof raw.id === "string" ? raw.id : "";
				const ref = typeof raw.ref_item_id === "string" ? raw.ref_item_id : "";
				const open = typeof raw.answered_at !== "string" || !raw.answered_at;
				if (raw.kind === "question" && (id === questionMessageId || (ref === itemId && open))) {
					raw.answered_at = stamp;
					changed = true;
					if (id === questionMessageId) answered = parseChatMessage(raw) ?? answered;
				}
			}
			output.push(JSON.stringify(raw));
		}
		if (changed) atomicWriteFile(path, output.length > 0 ? `${output.join("\n")}\n` : "");
	}
	return answered;
}

/** Remove a message from the archive files; returns true when a copy was deleted. */
function deleteArchivedChatMessage(agentDir: string, messageId: string): boolean {
	const dir = chatArchiveDir(agentDir);
	if (!existsSync(dir)) return false;
	let names: string[] = [];
	try {
		names = readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
	} catch {
		return false;
	}
	let deleted = false;
	for (const name of names) {
		const path = join(dir, name);
		let lines: string[];
		try {
			lines = readFileSync(path, "utf8").split("\n");
		} catch {
			continue;
		}
		let changed = false;
		const output: string[] = [];
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const raw = JSON.parse(line) as unknown;
				if (isRecord(raw) && raw.id === messageId) {
					changed = true;
					deleted = true;
					continue;
				}
			} catch {
				// Keep malformed lines untouched.
			}
			output.push(line);
		}
		if (changed) atomicWriteFile(path, output.length > 0 ? `${output.join("\n")}\n` : "");
	}
	return deleted;
}

export async function deleteChatMessage(agentDir: string, messageId: string): Promise<{ deleted: boolean }> {
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		const index = messages.findIndex((message) => message.id === messageId);
		if (index >= 0) {
			const [removed] = messages.splice(index, 1);
			if (removed?.kind === "question" && removed.tool_approval_id) {
				rejectToolApproval(agentDir, removed.tool_approval_id, new Date());
			}
			const read = loadChatRead(agentDir);
			if (read?.read_id === messageId) saveChatRead(agentDir, messages[index - 1]?.id ?? "");
			saveChatMessages(agentDir, messages);
			deleteArchivedChatMessage(agentDir, messageId);
			syncChatUnread(agentDir, loadChatMessages(agentDir));
			return { deleted: true };
		}
		if (!deleteArchivedChatMessage(agentDir, messageId)) return { deleted: false };
		syncChatUnread(agentDir, loadChatMessages(agentDir));
		return { deleted: true };
	} finally {
		lock.release();
	}
}

export function clearChat(agentDir: string): { ok: true } {
	try {
		unlinkSync(chatStatePath(agentDir));
	} catch {
		// Nothing to clear.
	}
	try {
		saveChatRead(agentDir, "");
		syncChatUnread(agentDir, []);
	} catch {
		// Clearing the conversation itself already succeeded.
	}
	try {
		resetShuiAgentState(agentDir);
	} catch {
		// Clearing chat.json already succeeded.
	}
	return { ok: true };
}

/** Post a yes/no or open question from an inbox auto-task into Shui's direct chat. */
export async function postChatQuestion(
	agentDir: string,
	options: {
		text: string;
		itemId: string;
		itemTitle: string;
		now: Date;
		supportRequestId?: string;
		approval?: boolean;
		verification?: boolean;
	},
): Promise<ChatMessage> {
	const text = clipText(options.text.trim(), CHAT_MAX_REPLY);
	if (!text) throw new Error("问题不能为空");
	const message: ChatMessage = {
		id: newChatId("cm", options.now),
		at: options.now.toISOString(),
		author: "shui",
		text,
		kind: "question",
		ref_item_id: options.itemId,
		ref_title: clipText(options.itemTitle.trim(), 120),
		...(options.supportRequestId ? { support_request_id: options.supportRequestId } : {}),
		...(options.approval ? { approval: true } : {}),
		...(options.verification ? { verification: true } : {}),
	};
	await appendMessages(agentDir, [message]);
	return message;
}

/** Append a one-way message authored by Shui (e.g. an away-hours reminder batch). */
export async function postShuiNotice(agentDir: string, options: { text: string; now?: Date }): Promise<ChatMessage> {
	const text = clipText(options.text.trim(), CHAT_MAX_REPLY);
	if (!text) throw new Error("消息不能为空");
	const now = options.now ?? new Date();
	const message: ChatMessage = {
		id: newChatId("cm", now),
		at: now.toISOString(),
		author: "shui",
		text,
	};
	await appendMessages(agentDir, [message]);
	return message;
}

/**
 * The question a user's next chat message should answer (the latest unanswered one still waiting).
 * Answered questions are skipped so older pending questions stay reachable after a newer reply.
 */
export function pendingChatQuestion(agentDir: string, isPending: (itemId: string) => boolean): ChatMessage | undefined {
	const messages = loadChatMessages(agentDir);
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!message || message.kind !== "question" || !message.ref_item_id || questionSettled(message)) continue;
		if (isPending(message.ref_item_id)) return message;
	}
	return undefined;
}

/**
 * Route a chat reply into a waiting inbox item and record both the user's answer and Shui's
 * acknowledgement in the conversation (no extra coding-agent session is started here).
 */
/** Interpret a short chat reply to a pending approval question. */
export function approvalVerdict(message: string): "approve" | "reject" | null {
	const text = message.trim().toLowerCase();
	if (!text) return null;
	const explicitReject =
		/(不同意|拒绝|不行|不可以|不要|先不|暂不|别执行|别改|取消|reject)/i.test(text) ||
		/^\s*no(?:\s+thanks)?[\s.!]*$/i.test(text);
	if (explicitReject) return "reject";
	// Any negation or hesitation makes the reply ambiguous; require a clear explicit decision.
	const negativeNearDecision =
		/(不|别|勿|没|未)[^，。,.!！?？\n]{0,10}(同意|批准|确认|可以|执行|好的?|行|approve)/i.test(text);
	if (negativeNearDecision) return null;
	if (/(先等|等等|先看|再看看|再考虑|考虑|再说|暂缓|缓缓|\bnot\b|don't|do not)/i.test(text)) return null;
	if (/^(同意|批准|确认|可以|执行|好的?|行|ok|okay|yes|approve)[\s。.!！]*$/i.test(text)) return "approve";
	if (/(同意|批准|approve|go ahead)/i.test(text)) return "approve";
	return null;
}

export async function answerChatQuestion(options: {
	agentDir: string;
	questionMessageId: string;
	itemId: string;
	itemTitle?: string;
	text: string;
	now: Date;
	ackText?: string;
}): Promise<{ question: ChatMessage; user: ChatMessage; ack: ChatMessage }> {
	const text = clipText(options.text.trim(), CHAT_MAX_INPUT);
	if (!text) throw new Error("消息不能为空");
	const lock = await acquireNamedLock(
		options.agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(options.agentDir);
		let question = messages.find(
			(message) => message.id === options.questionMessageId && message.kind === "question",
		);
		const stamp = options.now.toISOString();
		if (!question) {
			question = markArchivedQuestionAnswered(options.agentDir, options.questionMessageId, options.itemId, stamp);
			if (!question) throw new Error("找不到要回答的问题");
		} else {
			question.answered_at = stamp;
			for (const message of messages) {
				if (message.kind === "question" && message.ref_item_id === options.itemId && !message.answered_at) {
					message.answered_at = stamp;
				}
			}
		}
		if (!loadChatRead(options.agentDir)) saveChatRead(options.agentDir, messages.at(-1)?.id ?? "");
		const user: ChatMessage = {
			id: newChatId("cm", options.now),
			at: stamp,
			author: "user",
			text,
		};
		const title = options.itemTitle?.trim().slice(0, 120) || question.ref_title || "";
		const ack: ChatMessage = {
			id: newChatId("cm", options.now),
			at: stamp,
			author: "shui",
			text: options.ackText?.trim() || "",
			kind: "question_ack",
			ref_item_id: options.itemId,
			...(title ? { ref_title: title } : {}),
		};
		messages.push(user, ack);
		saveChatMessages(options.agentDir, messages);
		syncChatUnread(options.agentDir, loadChatMessages(options.agentDir));
		return { question, user, ack };
	} finally {
		lock.release();
	}
}

/**
 * Mark an inbox item's open chat question answered from another surface (inbox, TUI, bubble) and
 * record the user's answer in the conversation so the transcript stays complete.
 */
export async function markItemQuestionAnswered(
	agentDir: string,
	options: { itemId: string; text: string; now: Date },
): Promise<{ updated: boolean }> {
	const text = clipText(options.text.trim(), CHAT_MAX_INPUT);
	if (!text) return { updated: false };
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		const stamp = options.now.toISOString();
		let updated = false;
		let question: ChatMessage | undefined;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.kind !== "question" || message.ref_item_id !== options.itemId || message.answered_at) continue;
			message.answered_at = stamp;
			question ??= message;
			updated = true;
		}
		if (!updated) return { updated: false };
		if (!loadChatRead(agentDir)) saveChatRead(agentDir, messages.at(-1)?.id ?? "");
		const alreadyMirrored = Boolean(
			question?.id &&
				messages.some(
					(message) =>
						message.author === "user" &&
						message.text.trim() === text &&
						message.quote?.id === question.id &&
						!message.ref_item_id,
				),
		);
		if (!alreadyMirrored) {
			const quoteText = question?.text.trim().slice(0, 800) || "";
			const quoteAuthor = question?.author === "user" ? "user" : "shui";
			messages.push({
				id: newChatId("cm", options.now),
				at: stamp,
				author: "user",
				text,
				...(quoteText
					? { quote: { ...(question?.id ? { id: question.id } : {}), author: quoteAuthor, text: quoteText } }
					: {}),
				ref_item_id: options.itemId,
				...(question?.ref_title ? { ref_title: question.ref_title } : {}),
			});
		}
		saveChatMessages(agentDir, messages);
		syncChatUnread(agentDir, loadChatMessages(agentDir));
		return { updated: true };
	} finally {
		lock.release();
	}
}

/**
 * Settle an item's open chat questions without adding a reply message: the user acted on the item
 * elsewhere (approved/rejected a request, closed or deleted it), so the question is no longer
 * awaiting an answer and must not keep the unread dot and tray blinking.
 */
export async function resolveItemQuestions(
	agentDir: string,
	options: { itemId: string; resolution: ChatQuestionResolution; now: Date; reply?: { text: string } },
): Promise<{ updated: number }> {
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		const stamp = options.now.toISOString();
		let updated = 0;
		let question: ChatMessage | undefined;
		for (const message of messages) {
			if (message.kind !== "question" || message.ref_item_id !== options.itemId) continue;
			if (questionSettled(message)) continue;
			message.resolved_at = stamp;
			message.resolution = options.resolution;
			question ??= message;
			updated += 1;
		}
		if (updated === 0) return { updated: 0 };
		if (!loadChatRead(agentDir)) saveChatRead(agentDir, messages.at(-1)?.id ?? "");
		const replyText = options.reply?.text.trim();
		if (replyText && question) {
			const alreadyMirrored = messages.some(
				(message) =>
					message.author === "user" && message.text.trim() === replyText && message.quote?.id === question?.id,
			);
			if (!alreadyMirrored) {
				const quoteText = question.text.trim().slice(0, 800);
				messages.push({
					id: newChatId("cm", options.now),
					at: stamp,
					author: "user",
					text: replyText,
					...(quoteText
						? {
								quote: {
									...(question.id ? { id: question.id } : {}),
									author: question.author === "user" ? "user" : "shui",
									text: quoteText,
								},
							}
						: {}),
					ref_item_id: options.itemId,
					...(question.ref_title ? { ref_title: question.ref_title } : {}),
				});
			}
		}
		saveChatMessages(agentDir, messages);
		syncChatUnread(agentDir, loadChatMessages(agentDir));
		return { updated };
	} finally {
		lock.release();
	}
}

/**
 * Settle any open question whose item no longer waits for it, using a caller-provided resolver
 * (it owns the inbox state). Returns how many questions were settled.
 */
export async function reconcileOpenQuestions(
	agentDir: string,
	resolve: (itemId: string, question: ChatMessage) => ChatQuestionResolution | undefined,
	now: Date,
): Promise<{ updated: number }> {
	const open = loadChatMessages(agentDir).filter(
		(message) => message.kind === "question" && message.ref_item_id && !questionSettled(message),
	);
	if (open.length === 0) return { updated: 0 };
	const planned = new Map<string, ChatQuestionResolution>();
	for (const question of open) {
		const resolution = resolve(question.ref_item_id!, question);
		if (resolution) planned.set(question.id, resolution);
	}
	if (planned.size === 0) return { updated: 0 };
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		const stamp = now.toISOString();
		let updated = 0;
		for (const message of messages) {
			if (message.kind !== "question" || !message.ref_item_id || questionSettled(message)) continue;
			const resolution = planned.get(message.id);
			if (!resolution) continue;
			message.resolved_at = stamp;
			message.resolution = resolution;
			updated += 1;
		}
		if (updated === 0) return { updated: 0 };
		if (!loadChatRead(agentDir)) saveChatRead(agentDir, messages.at(-1)?.id ?? "");
		saveChatMessages(agentDir, messages);
		syncChatUnread(agentDir, loadChatMessages(agentDir));
		return { updated };
	} finally {
		lock.release();
	}
}

/**
 * Append an inbox item's terminal result to the conversation where Shui asked about it. Only an
 * item with an answered (or approved) chat question gets a result message; repeated calls for the
 * same result are ignored so the CLI note and the wrapper cannot post it twice.
 */
export async function postItemResult(
	agentDir: string,
	options: {
		itemId: string;
		itemTitle?: string;
		status: ChatItemResultStatus;
		message: string;
		evidence?: string;
		now: Date;
	},
): Promise<{ posted: boolean }> {
	const message = clipText(options.message.trim(), 3000);
	if (!message) return { posted: false };
	const evidence = options.evidence ? clipText(options.evidence.trim(), 900) : "";
	const text = clipText(evidence ? `${message}\n\n证据：${evidence}` : message, CHAT_MAX_REPLY);
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		let questionIndex = -1;
		let title = options.itemTitle?.trim().slice(0, 120) ?? "";
		for (let i = messages.length - 1; i >= 0; i--) {
			const entry = messages[i];
			if (entry?.kind !== "question" || entry.ref_item_id !== options.itemId) continue;
			if (!entry.answered_at && entry.resolution !== "approved") continue;
			questionIndex = i;
			if (!title) title = entry.ref_title ?? "";
			break;
		}
		if (questionIndex === -1) return { posted: false };
		// A support-MCP request is answered to the requesting colleague via shui_check/shui_wait;
		// the owner only needed the approval question above, not a copy of the execution result.
		if (messages[questionIndex]?.support_request_id) return { posted: false };
		let resultIndex = -1;
		for (let i = messages.length - 1; i >= 0; i--) {
			const entry = messages[i];
			if (entry?.kind !== "item_result" || entry.ref_item_id !== options.itemId) continue;
			resultIndex = i;
			break;
		}
		if (resultIndex > questionIndex) {
			const previous = messages[resultIndex];
			if (previous?.result_status === options.status && previous.text === text) return { posted: false };
		}
		if (!loadChatRead(agentDir)) saveChatRead(agentDir, messages.at(-1)?.id ?? "");
		messages.push({
			id: newChatId("cm", options.now),
			at: options.now.toISOString(),
			author: "shui",
			text,
			kind: "item_result",
			ref_item_id: options.itemId,
			...(title ? { ref_title: title } : {}),
			result_status: options.status,
		});
		saveChatMessages(agentDir, messages);
		syncChatUnread(agentDir, loadChatMessages(agentDir));
		return { posted: true };
	} finally {
		lock.release();
	}
}

/** Append a background work-Agent result to the conversation (idempotent per task id). */
export async function postChatTaskResult(
	agentDir: string,
	options: {
		taskId: string;
		executor: ChatTaskExecutor;
		agentLabel: string;
		text: string;
		ok: boolean;
		now: Date;
	},
): Promise<{ posted: boolean; message?: ChatMessage }> {
	const text = clipText(options.text.trim() || (options.ok ? "后台任务已完成。" : "后台任务失败。"), 6000);
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		const existing = messages.find((message) => message.kind === "task_result" && message.task_id === options.taskId);
		if (existing) return { posted: false, message: existing };
		if (!loadChatRead(agentDir)) saveChatRead(agentDir, messages.at(-1)?.id ?? "");
		const message: ChatMessage = {
			id: newChatId("cm", options.now),
			at: options.now.toISOString(),
			author: "shui",
			text,
			kind: "task_result",
			task_id: options.taskId,
			task_executor: options.executor,
			task_agent: options.agentLabel.slice(0, 80),
		};
		messages.push(message);
		saveChatMessages(agentDir, messages);
		syncChatUnread(agentDir, loadChatMessages(agentDir));
		return { posted: true, message };
	} finally {
		lock.release();
	}
}

/** Turn dead/expired background tasks into visible failure results and remove their records. */
export async function reconcileStaleChatTasks(agentDir: string, now = new Date()): Promise<{ failed: number }> {
	let failed = 0;
	for (const task of listAllChatTasks(agentDir)) {
		const state = chatTaskState(task, now.getTime());
		if (state === "alive") continue;
		if (state === "expired" && task.pid) {
			try {
				killProcessTree(task.pid);
			} catch {
				// Best effort; the worker may already be gone.
			}
		}
		const messages = loadChatMessages(agentDir);
		const hasResult = messages.some((message) => message.kind === "task_result" && message.task_id === task.id);
		if (!hasResult) {
			const reason = state === "expired" ? "超过等待时限" : "执行进程已退出";
			await postChatTaskResult(agentDir, {
				taskId: task.id,
				executor: task.executor,
				agentLabel: task.agent ?? workAgentName(agentDir),
				text: `后台任务 ${task.id} 没有正常回写结果（${reason}），任务内容：${task.user_text}`,
				ok: false,
				now,
			});
			failed += 1;
		}
		await removeChatTask(agentDir, task.id);
	}
	return { failed };
}

/** Stop one running background task and post its cancelled result. */
export async function cancelChatTask(
	agentDir: string,
	taskId: string,
	now = new Date(),
): Promise<{ cancelled: boolean; message?: ChatMessage }> {
	const task = listAllChatTasks(agentDir).find((entry) => entry.id === taskId);
	if (!task) return { cancelled: false };
	if (task.pid) {
		try {
			killProcessTree(task.pid);
		} catch {
			// Already gone.
		}
	}
	const result = await postChatTaskResult(agentDir, {
		taskId: task.id,
		executor: task.executor,
		agentLabel: task.agent ?? workAgentName(agentDir),
		text: `已停止后台任务 ${task.id}：${task.user_text}`,
		ok: false,
		now,
	});
	await removeChatTask(agentDir, task.id);
	return { cancelled: true, message: result.message };
}

/** Nearby conversation lines before a reply, used as context for feedback review. */
export function feedbackContextForMessage(agentDir: string, messageId: string, maxChars = 1200): string {
	const messages = loadChatMessages(agentDir);
	const index = messages.findIndex((message) => message.id === messageId);
	if (index <= 0) return "";
	const prior = messages
		.slice(Math.max(0, index - 4), index)
		.filter((message) => message.author === "user" || message.author === "shui")
		.map(
			(message) =>
				`${message.author === "user" ? "用户" : "你"}：${message.text.replace(/\s+/g, " ").trim().slice(0, 300)}`,
		);
	return prior.join("\n").slice(-maxChars);
}

export function chatHistory(
	agentDir: string,
	options: { limit?: number; before?: string; around?: string; now?: Date } = {},
): ChatHistory {
	const requested = Math.floor(options.limit ?? CHAT_HISTORY_DEFAULT);
	const limit = Math.max(1, Math.min(CHAT_HISTORY_MAX, Number.isFinite(requested) ? requested : CHAT_HISTORY_DEFAULT));
	const all = allChatMessages(agentDir);
	let end = all.length;
	let start = Math.max(0, end - limit);
	if (options.around) {
		const index = all.findIndex((message) => message.id === options.around);
		if (index >= 0) {
			start = Math.max(0, index - Math.floor(limit / 2));
			end = Math.min(all.length, start + limit);
			start = Math.max(0, end - limit);
		}
	} else if (options.before) {
		const index = all.findIndex((message) => message.id === options.before);
		end = index >= 0 ? index : 0;
		start = Math.max(0, end - limit);
	}
	const feedback = latestFeedbackStatuses(agentDir);
	const messages = all.slice(start, end).map((message): ChatMessage => {
		const record = feedback.get(message.id);
		if (!record) return message;
		return {
			...message,
			feedback: {
				status: record.status,
				...(record.summary ? { summary: record.summary } : {}),
				...(record.error ? { error: record.error } : {}),
				...(record.attempts > 0 ? { attempts: record.attempts } : {}),
			},
		};
	});
	const unreadCount = unreadMessages(loadChatMessages(agentDir), loadChatRead(agentDir)).length;
	return {
		schema: 1,
		messages,
		tasks: listChatTasks(agentDir).map((task) => ({
			id: task.id,
			at: task.at,
			kind: task.kind,
			status: task.status,
			executor: task.executor,
			...(task.started_at ? { started_at: task.started_at } : {}),
			user_text: task.user_text,
			...(task.agent ? { agent: task.agent } : {}),
			...(task.log_path ? { log_path: task.log_path } : {}),
			...(task.timeout_seconds ? { timeout_seconds: task.timeout_seconds } : {}),
		})),
		pending: false,
		unread_count: unreadCount,
		total: all.length,
		has_more: start > 0,
		queue: loadChatQueue(agentDir),
	};
}

const SHUI_TURN_LOCK = "shui-chat-turn";
const SHUI_TURN_LOCK_WAIT_MS = 20_000;
const SHUI_TURN_LOCK_MAX_AGE_MS = 15 * 60_000;

/** True while a chat turn (normal or queue runner) holds the turn lock. */
export function chatTurnActive(agentDir: string): boolean {
	return inspectNamedLock(agentDir, SHUI_TURN_LOCK, SHUI_TURN_LOCK_MAX_AGE_MS) !== undefined;
}

async function resolveToolApprovalQuestion(
	agentDir: string,
	questionId: string | undefined,
	resolution: "approved" | "rejected" | "closed",
	now: Date,
): Promise<boolean> {
	if (!questionId) return false;
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		const question = messages.find((message) => message.id === questionId && message.kind === "question");
		if (!question || question.answered_at || question.resolved_at) return false;
		const stamp = now.toISOString();
		question.answered_at = stamp;
		question.resolved_at = stamp;
		question.resolution = resolution;
		saveChatMessages(agentDir, messages);
		syncChatUnread(agentDir, loadChatMessages(agentDir));
		return true;
	} finally {
		lock.release();
	}
}

function compressTaskResultForSeed(text: string): string {
	const clean = text
		.split(/\r?\n/)
		.filter((line) => !line.includes("unrecognized_model"))
		.join("\n")
		.trim();
	if (clean.length <= 1200) return clean;
	return `${clean.slice(0, 750)}\n…\n${clean.slice(-400)}`;
}

export function seedMessagesForAgent(history: readonly ChatMessage[]): ShuiSeedMessage[] {
	return history
		.filter((message) => message.author === "user" || message.author === "shui")
		.slice(-60)
		.flatMap((message) => {
			const text =
				message.kind === "task_result" ? compressTaskResultForSeed(message.text) : message.text.slice(0, 900);
			if (message.kind === "task_result" && !text) return [];
			return [
				{
					id: message.id,
					author: message.author,
					text,
					...(message.at ? { at: message.at } : {}),
					...(message.kind ? { kind: message.kind } : {}),
				},
			];
		});
}

function approvalQuestionMessage(approval: ToolApprovalRecord, now: Date): ChatMessage {
	return {
		id: newChatId("cm", now),
		at: now.toISOString(),
		author: "shui",
		text: approvalQuestionText(approval),
		kind: "question",
		approval: true,
		tool_approval_id: approval.id,
	};
}

function approvalOrdinalIndex(text: string, count: number): number {
	const match = /^(?:同意|确认|批准|拒绝|执行)?\s*(?:第)?\s*([1-9一二三四五六七八九])\s*(?:个|条)?$/.exec(text.trim());
	if (!match) return -1;
	const raw = match[1] ?? "";
	const map: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
	const index = /^[1-9]$/.test(raw) ? Number(raw) - 1 : (map[raw] ?? 0) - 1;
	return index >= 0 && index < count ? index : -1;
}

async function appendAgentTurnReply(options: {
	agentDir: string;
	userMessage: ChatMessage;
	reply: ChatMessage;
	failed?: boolean;
}): Promise<ChatSendResult> {
	const cleanUser: ChatMessage = { ...options.userMessage };
	delete cleanUser.pending;
	delete cleanUser.interrupted;
	const lock = await acquireNamedLock(
		options.agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(options.agentDir);
		if (!loadChatRead(options.agentDir)) saveChatRead(options.agentDir, messages.at(-1)?.id ?? "");
		const index = messages.findIndex((message) => message.id === cleanUser.id);
		if (index >= 0) messages[index] = cleanUser;
		else messages.push(cleanUser);
		messages.push(options.reply);
		saveChatMessages(options.agentDir, messages);
		syncChatUnread(options.agentDir, loadChatMessages(options.agentDir));
	} finally {
		lock.release();
	}
	markShuiChatSeen(options.agentDir, [cleanUser.id, options.reply.id]);
	return {
		ok: true,
		user: cleanUser,
		reply: options.reply,
		...(options.failed ? { failed: true } : {}),
	};
}

async function schedulePromiseFollowupAfterTurn(
	agentDir: string,
	input: {
		now: Date;
		cwd: string;
		userText: string;
		replyText: string;
		toolsUsed?: readonly string[];
	},
): Promise<void> {
	try {
		maybeSchedulePromiseFollowup(agentDir, {
			...input,
			recent: loadChatMessages(agentDir).slice(-8),
		});
	} catch {
		// 回访安排失败不影响已经发出的回复
	}
}

function chatFailureReplyText(error: unknown): string {
	const message = (error instanceof Error ? error.message : String(error)).trim() || "未知错误";
	if (/超时|timed?\s*out/i.test(message)) {
		return `这次没处理完：${message}。你的消息已经保留，可以稍后重试，或把事情拆小一点再发我。`;
	}
	return `这次没处理完：${message}。你的消息已经保留，可以稍后重试。`;
}

/**
 * Mark user messages whose turn died before writing a reply as interrupted. A live turn lock means
 * another process is still working, so recovery is skipped unless the caller owns that lock.
 */
export async function recoverInterruptedChatTurns(
	agentDir: string,
	options: { force?: boolean } = {},
): Promise<{ recovered: number }> {
	if (!loadChatMessages(agentDir).some((message) => message.pending)) return { recovered: 0 };
	if (!options.force && inspectNamedLock(agentDir, SHUI_TURN_LOCK, SHUI_TURN_LOCK_MAX_AGE_MS)) {
		return { recovered: 0 };
	}
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) return { recovered: 0 };
	try {
		const messages = loadChatMessages(agentDir);
		let recovered = 0;
		for (const message of messages) {
			if (!message.pending) continue;
			delete message.pending;
			message.interrupted = true;
			recovered += 1;
		}
		if (recovered > 0) {
			saveChatMessages(agentDir, messages);
			syncChatUnread(agentDir, loadChatMessages(agentDir));
		}
		return { recovered };
	} finally {
		lock.release();
	}
}

async function sendShuiAgentChatMessage(
	options: ChatSendOptions,
	input: {
		text: string;
		attachments: ChatAttachment[];
		quote: ChatQuote | undefined;
		now: Date;
	},
): Promise<ChatSendResult> {
	const { text, attachments, quote, now } = input;
	const agentDir = options.agentDir;
	const cwd = options.cwd?.trim() || homedir();
	const lock = await acquireNamedLock(
		agentDir,
		SHUI_TURN_LOCK,
		{ kind: "assistant-chat" },
		SHUI_TURN_LOCK_WAIT_MS,
		SHUI_TURN_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("上一条消息还在处理中，请稍后再试");
	clearChatCancel(agentDir);
	const turnStartedAt = new Date().toISOString();
	const abortController = new AbortController();
	const unregisterAbort = registerChatAbort(agentDir, abortController);
	const cancelTimer = setInterval(() => {
		if (consumeChatCancel(agentDir, turnStartedAt)) abortController.abort();
	}, 250);
	const isCancelled = (error: unknown): boolean =>
		error instanceof ShuiAgentCancelledError || abortController.signal.aborted;
	try {
		await recoverInterruptedChatTurns(agentDir, { force: true });
		const allMessages = allChatMessages(agentDir);
		const stamp = now.toISOString();
		const attachmentLines = attachments
			.map((attachment) => {
				const path = chatAttachmentFilePath(agentDir, attachment.id);
				return `- ${attachment.kind === "image" ? "图片" : "文件"}「${attachment.name}」（${attachment.mime}，${attachment.size} 字节）${path ? `：${path}` : ""}`;
			})
			.filter(Boolean);
		const promptContext = [
			text || "（对方发来了附件）",
			...(quote ? [`对方引用的消息：\n「${quote.text}」`] : []),
			...(attachmentLines.length > 0 ? [`对方发来的附件：\n${attachmentLines.join("\n")}`] : []),
		].join("\n\n");
		const userMessage: ChatMessage = {
			id: newChatId("cm", now),
			at: stamp,
			author: "user",
			text,
			...(attachments.length > 0 ? { attachments } : {}),
			...(quote ? { quote } : {}),
			pending: true,
		};
		await appendMessages(agentDir, [userMessage]);
		const makeSimpleReply = (replyText: string): ChatMessage => ({
			id: newChatId("cm", now),
			at: stamp,
			author: "shui",
			text: replyText,
		});
		const approvals = openToolApprovals(agentDir, now);
		const openApprovalIds = new Set(approvals.map((entry) => entry.id));
		for (const message of allMessages) {
			if (
				message.kind === "question" &&
				message.tool_approval_id &&
				!message.answered_at &&
				!message.resolved_at &&
				!openApprovalIds.has(message.tool_approval_id)
			) {
				await resolveToolApprovalQuestion(agentDir, message.id, "closed", now);
			}
		}
		const verdict = approvalVerdict(text);
		let target: ToolApprovalRecord | undefined;
		let targeted = false;
		const questionId = options.questionId?.trim();
		if (questionId) {
			const question = allMessages.find((message) => message.id === questionId && message.kind === "question");
			if (question?.tool_approval_id) {
				targeted = true;
				target = approvals.find((entry) => entry.id === question.tool_approval_id);
				if (!target && question.answered_at) {
					return appendAgentTurnReply({
						agentDir,
						userMessage,
						reply: makeSimpleReply("这条待确认操作已经处理过了。"),
					});
				}
				if (!target && question) {
					await resolveToolApprovalQuestion(agentDir, question.id, "closed", now);
					return appendAgentTurnReply({
						agentDir,
						userMessage,
						reply: makeSimpleReply("这条待确认操作已经失效了。"),
					});
				}
			}
		}
		if (!targeted && quote?.id) {
			const quoted = allMessages.find((message) => message.id === quote.id && message.kind === "question");
			if (quoted?.tool_approval_id) {
				targeted = true;
				target = approvals.find((entry) => entry.id === quoted.tool_approval_id);
			}
		}
		if (!targeted) {
			const explicit = /\b(pa-[a-z0-9-]+)\b/i.exec(text)?.[1];
			if (explicit) {
				const match = approvals.find((entry) => entry.id === explicit);
				if (match) {
					targeted = true;
					target = match;
				}
			}
		}
		if (!targeted && verdict && approvals.length > 0) {
			if (approvals.length > 1) {
				const ordinal = approvalOrdinalIndex(text, approvals.length);
				if (ordinal >= 0) {
					target = approvals[ordinal];
				} else {
					const listing = approvals
						.map((entry, index) => `${index + 1}. ${entry.summary}（${entry.id}）`)
						.join("\n");
					return appendAgentTurnReply({
						agentDir,
						userMessage,
						reply: makeSimpleReply(
							`现在有 ${approvals.length} 个待确认操作，你要确认的是哪一个？\n${listing}\n请回复「同意 编号」或引用对应消息，我不会默认绑定。`,
						),
					});
				}
			} else {
				target = approvals[0];
			}
		}
		if (targeted && !target) {
			return appendAgentTurnReply({
				agentDir,
				userMessage,
				reply: makeSimpleReply("这条待确认操作已经失效或处理过了。"),
			});
		}
		const agentTurn = options.agentTurn ?? runShuiAgentTurn;
		const progress = createChatProgressReporter(agentDir);
		const runAgentWithProgress = async (turnOptions: ShuiAgentTurnOptions): Promise<ShuiAgentTurnResult> => {
			progress.start();
			try {
				const result = await agentTurn({
					...turnOptions,
					signal: abortController.signal,
					onProgress: (event) => {
						if (event.type === "text" && event.text) progress.text(event.text);
						else if (event.type === "status" && event.text) progress.status(event.text);
						else if (event.type === "tool_start" && event.toolName) progress.toolStart(event.toolName);
						else if (event.type === "tool_end" && event.toolName) progress.toolEnd(event.toolName, event.ok);
					},
				});
				progress.finish();
				return result;
			} catch (error) {
				progress.finish();
				throw error;
			}
		};
		const cancelledReply = (userMessage: ChatMessage): Promise<ChatSendResult> =>
			appendAgentTurnReply({
				agentDir,
				userMessage,
				reply: makeSimpleReply("已停止。"),
			});
		if (target) {
			if (!verdict) {
				return appendAgentTurnReply({
					agentDir,
					userMessage,
					reply: makeSimpleReply("请直接回复「同意」或「拒绝」"),
					failed: true,
				});
			}
			if (verdict === "reject") {
				rejectToolApproval(agentDir, target.id, now);
				await resolveToolApprovalQuestion(agentDir, target.questionMessageId, "rejected", now);
				try {
					appendShuiAgentNote(agentDir, cwd, `用户拒绝了操作 ${target.id}（${target.summary}），不要执行该操作。`);
				} catch {
					// The rejection still stands if the session note cannot be written.
				}
				return appendAgentTurnReply({
					agentDir,
					userMessage,
					reply: makeSimpleReply("已拒绝。"),
				});
			}
			approveToolApproval(agentDir, target.id, now);
			await resolveToolApprovalQuestion(agentDir, target.questionMessageId, "approved", now);
			let turn: ShuiAgentTurnResult;
			try {
				turn = await runAgentWithProgress({
					agentDir,
					cwd,
					now,
					prompt: `${text || "（同意）"}\n\n[系统] 用户已同意操作 ${target.id}（${target.summary}）。请立即继续执行刚才被拦截的同一操作，参数不要改；这只是一次性授权。`,
					seedMessages: seedMessagesForAgent(allMessages),
					approvedTool: target,
				});
			} catch (error) {
				expireApprovedApprovalIfUnused(agentDir, target.id, new Date());
				if (isCancelled(error)) return cancelledReply(userMessage);
				return appendAgentTurnReply({
					agentDir,
					userMessage,
					reply: makeSimpleReply(`执行失败：${error instanceof Error ? error.message : String(error)}`),
				});
			}
			expireApprovedApprovalIfUnused(agentDir, target.id, new Date());
			if (turn.pendingApproval) {
				const approval = turn.pendingApproval;
				const existingQuestion = approval.questionMessageId
					? allMessages.find(
							(message) =>
								message.id === approval.questionMessageId &&
								message.kind === "question" &&
								!message.answered_at &&
								!message.resolved_at,
						)
					: undefined;
				if (existingQuestion) {
					return appendAgentTurnReply({
						agentDir,
						userMessage,
						reply: makeSimpleReply(approvalQuestionText(approval)),
					});
				}
				const question = approvalQuestionMessage(approval, now);
				attachApprovalQuestion(agentDir, approval.id, question.id, now);
				return appendAgentTurnReply({ agentDir, userMessage, reply: question });
			}
			const approvedResult = await appendAgentTurnReply({
				agentDir,
				userMessage,
				reply: makeSimpleReply(turn.reply),
			});
			await schedulePromiseFollowupAfterTurn(agentDir, {
				now,
				cwd,
				userText: text,
				replyText: turn.reply,
				toolsUsed: turn.tools,
			});
			return approvedResult;
		}
		let turn: ShuiAgentTurnResult;
		try {
			turn = await runAgentWithProgress({
				agentDir,
				cwd,
				now,
				prompt: promptContext,
				seedMessages: seedMessagesForAgent(allMessages),
			});
		} catch (error) {
			if (isCancelled(error)) return cancelledReply(userMessage);
			return appendAgentTurnReply({
				agentDir,
				userMessage,
				reply: makeSimpleReply(chatFailureReplyText(error)),
				failed: true,
			});
		}
		if (turn.pendingApproval) {
			const approval = turn.pendingApproval;
			const existingQuestion = approval.questionMessageId
				? allMessages.find(
						(message) =>
							message.id === approval.questionMessageId &&
							message.kind === "question" &&
							!message.answered_at &&
							!message.resolved_at,
					)
				: undefined;
			if (existingQuestion) {
				return appendAgentTurnReply({
					agentDir,
					userMessage,
					reply: makeSimpleReply(`还有一步等你确认：${approval.summary}\n回复「同意」执行，回复「拒绝」取消。`),
				});
			}
			const question = approvalQuestionMessage(approval, now);
			attachApprovalQuestion(agentDir, approval.id, question.id, now);
			return appendAgentTurnReply({ agentDir, userMessage, reply: question });
		}
		const result = await appendAgentTurnReply({
			agentDir,
			userMessage,
			reply: makeSimpleReply(turn.reply),
		});
		await schedulePromiseFollowupAfterTurn(agentDir, {
			now,
			cwd,
			userText: text,
			replyText: turn.reply,
			toolsUsed: turn.tools,
		});
		return result;
	} finally {
		clearInterval(cancelTimer);
		unregisterAbort();
		clearChatCancel(agentDir);
		lock.release();
	}
}

/** Send one user message through Shui's pi AgentSession and store the visible turn. */
export async function sendChatMessage(options: ChatSendOptions): Promise<ChatSendResult> {
	const text = clipText(options.text.trim(), CHAT_MAX_INPUT);
	const attachments = parseChatAttachments(options.attachments) ?? [];
	const quote = parseChatQuote(options.quote);
	if (!text && attachments.length === 0) throw new Error("消息不能为空");
	const now = options.now ?? new Date();
	try {
		const result = await sendShuiAgentChatMessage(options, { text, attachments, quote, now });
		if (!result.failed) {
			if (detectUserFeedback(result.user.text)) {
				await enqueueFeedbackReview(options.agentDir, result.user.text, result.reply.text, now, result.reply.id, {
					context: feedbackContextForMessage(options.agentDir, result.reply.id),
				});
			} else if (detectMeaningfulConversation(result.user.text, result.reply.text)) {
				await enqueueConversationReview(options.agentDir, result.user.text, result.reply.text, now);
			}
		}
		return result;
	} finally {
		kickChatQueue(options.agentDir);
	}
}
