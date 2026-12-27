/**
 * Direct conversation with Shui, and the background handoff that backs it.
 *
 * The chat completer is not another agent: it only sees Shui's persona/context and decides whether
 * to answer directly or hand a task to an existing executor (Ton Agent or the configured Work
 * Agent). Tasks run detached through the shared `runAutoTask` runner and append their result
 * back into the same conversation.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tonCommand } from "../../utils/ton-command.ts";
import { type AutoTaskResult, runAutoTask } from "../auto-task.ts";
import { formatRecentAgentContext } from "../kb/agents/recent.ts";
import { formatLocalIso } from "../time.ts";
import { agentInvocation, type CodingAgentChoice, type ResolvedAgent, resolveCodingAgent } from "./agents.ts";
import { type ChatAttachment, chatAttachmentFilePath, parseChatAttachments } from "./chat-files.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { acquireNamedLock } from "./locks.ts";
import { createAssistantCompleter } from "./model.ts";
import { refreshMoment as defaultRefreshMoment, loadMomentState } from "./moment.ts";
import { getAssistantDir } from "./paths.ts";
import { refreshPortrait as defaultRefreshPortrait } from "./portrait.ts";
import { renderShuiCore, shuiCoreFacts } from "./profile/core.ts";
import { readIdentity } from "./profile/identity.ts";
import { readShuiContext } from "./profile/prompt.ts";
import { renderSelfForPrompt } from "./self.ts";
import { loadSettings } from "./settings.ts";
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
	type ShuiAgentTurnResult,
	type ShuiSeedMessage,
	type ToolApprovalRecord,
} from "./shui-agent.ts";
import { type Completer, extractJson, raceAbort } from "./triage.ts";
import { isRecord } from "./util.ts";

const CHAT_LOCK = "chat";
const CHAT_LOCK_WAIT_MS = 5_000;
const CHAT_LOCK_MAX_AGE_MS = 10 * 60_000;
const CHAT_STATE_LIMIT = 500;
const CHAT_ACTIVE_LIMIT = 80;
const CHAT_HISTORY_DEFAULT = 100;
const CHAT_HISTORY_MAX = 200;
const CHAT_RECENT_TURNS = 16;
const CHAT_MAX_INPUT = 2000;
const CHAT_MAX_REPLY = 4000;
const CHAT_MAX_TASK = 6000;
const CHAT_TIMEOUT_MS = 45_000;
const CHAT_TASK_STALE_MS = 30 * 60_000;
const CHAT_TASK_TIMEOUT_SECONDS = 1200;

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
export type ChatQuestionResolution = "approved" | "rejected" | "closed" | "deleted";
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
	/** Tool approval question produced by Shui's own pi AgentSession. */
	tool_approval_id?: string;
	/** Images or files attached to this message. */
	attachments?: ChatAttachment[];
	/** A previously quoted message. */
	quote?: ChatQuote;
}

export interface ChatTask {
	schema: 1;
	id: string;
	at: string;
	kind: "task" | "look";
	status: ChatTaskStatus;
	executor: ChatTaskExecutor;
	cwd: string;
	user_text: string;
	prompt: string;
	context: string[];
	started_at?: string;
}

export interface ChatTaskSummary {
	id: string;
	at: string;
	kind: "task" | "look";
	status: ChatTaskStatus;
	executor: ChatTaskExecutor;
	started_at?: string;
	user_text: string;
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
	triageModel: string;
	timeoutMs?: number;
	complete?: Completer;
	spawnTask?: (taskId: string) => void;
	/** Tests can inject a fake Shui agent turn. */
	agentTurn?: typeof runShuiAgentTurn;
}

export interface ChatSendResult {
	ok: true;
	user: ChatMessage;
	reply: ChatMessage;
	task?: { id: string; kind: "task" | "look"; executor: ChatTaskExecutor; status: ChatTaskStatus };
}

export interface ChatTaskRunOptions {
	agentDir: string;
	id: string;
	now?: Date;
	timeoutSeconds?: number;
	run?: typeof runAutoTask;
	resolveAgent?: (choice: CodingAgentChoice) => ResolvedAgent;
	/** Tests can inject the look-refresh implementations. */
	portraitRefresh?: (
		agentDir: string,
		options?: Parameters<typeof defaultRefreshPortrait>[1],
	) => Promise<{ ok: boolean; error?: string }>;
	momentRefresh?: (
		options: Parameters<typeof defaultRefreshMoment>[0],
	) => Promise<{ ok: boolean; error?: string; state?: { outfit?: string } }>;
}

export interface ChatTaskRunResult {
	ok: boolean;
	id: string;
	status: string;
	text: string;
	executor?: ChatTaskExecutor;
	agent?: string;
	error?: string;
}

function newChatId(prefix: string, now: Date): string {
	return `${prefix}-${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function oneLine(value: string): string {
	return value.replace(/\s+/g, " ").trim();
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

export function chatTasksDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-tasks");
}

function chatTaskPath(agentDir: string, id: string): string {
	if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error("invalid chat task id");
	return join(chatTasksDir(agentDir), `${id}.json`);
}

function chatRunsDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-runs");
}

function chatTaskLogPath(agentDir: string, id: string): string {
	return join(chatRunsDir(agentDir), `${id}.log`);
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
	if (!id || !author || (!text && !attachments?.length && !quote)) return undefined;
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
	const toolApprovalId = typeof raw.tool_approval_id === "string" ? raw.tool_approval_id.slice(0, 120) : undefined;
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
		...(toolApprovalId ? { tool_approval_id: toolApprovalId } : {}),
		...(attachments ? { attachments } : {}),
		...(quote ? { quote } : {}),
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
			text:
				options.ackText?.trim() ||
				(title
					? `收到，已经把回答转给处理「${title}」的 Agent 了，它会接着往下做。`
					: "收到，已经把回答转给处理这件事的 Agent 了，它会接着往下做。"),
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
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.kind !== "question" || message.ref_item_id !== options.itemId || message.answered_at) continue;
			message.answered_at = stamp;
			updated = true;
		}
		if (!updated) return { updated: false };
		if (!loadChatRead(agentDir)) saveChatRead(agentDir, messages.at(-1)?.id ?? "");
		messages.push({
			id: newChatId("cm", options.now),
			at: stamp,
			author: "user",
			text,
		});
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
	options: { itemId: string; resolution: ChatQuestionResolution; now: Date },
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
		for (const message of messages) {
			if (message.kind !== "question" || message.ref_item_id !== options.itemId) continue;
			if (questionSettled(message)) continue;
			message.resolved_at = stamp;
			message.resolution = options.resolution;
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

function parseChatTask(raw: unknown): ChatTask | undefined {
	if (!isRecord(raw)) return undefined;
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	const at = typeof raw.at === "string" ? raw.at : "";
	const executor: ChatTaskExecutor = raw.executor === "work" ? "work" : "ton";
	const status: ChatTaskStatus = raw.status === "running" ? "running" : "queued";
	const kind: "task" | "look" = raw.kind === "look" ? "look" : "task";
	const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : homedir();
	const userText = typeof raw.user_text === "string" ? raw.user_text.slice(0, CHAT_MAX_INPUT) : "";
	const prompt = typeof raw.prompt === "string" ? raw.prompt.slice(0, CHAT_MAX_TASK) : "";
	if (!id || !prompt) return undefined;
	const context = Array.isArray(raw.context)
		? raw.context
				.filter((line): line is string => typeof line === "string")
				.map((line) => line.slice(0, 600))
				.slice(-10)
		: [];
	return {
		schema: 1,
		id,
		at,
		kind,
		status,
		executor,
		cwd,
		user_text: userText,
		prompt,
		context,
		...(typeof raw.started_at === "string" ? { started_at: raw.started_at } : {}),
	};
}

function saveChatTask(agentDir: string, task: ChatTask): void {
	const dir = chatTasksDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	atomicWriteFile(chatTaskPath(agentDir, task.id), `${JSON.stringify(task, null, 2)}\n`);
}

function loadChatTask(agentDir: string, id: string): ChatTask | undefined {
	let path: string;
	try {
		path = chatTaskPath(agentDir, id);
	} catch {
		return undefined;
	}
	if (!existsSync(path)) return undefined;
	try {
		return parseChatTask(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return undefined;
	}
}

function deleteChatTask(agentDir: string, id: string): void {
	try {
		unlinkSync(chatTaskPath(agentDir, id));
	} catch {
		// Already gone.
	}
}

export function activeChatTasks(agentDir: string, now = new Date()): ChatTask[] {
	const dir = chatTasksDir(agentDir);
	if (!existsSync(dir)) return [];
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const tasks: ChatTask[] = [];
	for (const name of names) {
		try {
			const task = parseChatTask(JSON.parse(readFileSync(join(dir, name), "utf8")));
			if (!task || (task.status !== "queued" && task.status !== "running")) continue;
			const stamp = Date.parse(task.started_at ?? task.at);
			if (!Number.isFinite(stamp) || now.getTime() - stamp > CHAT_TASK_STALE_MS) continue;
			tasks.push(task);
		} catch {
			// A half-written task is ignored.
		}
	}
	tasks.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	return tasks;
}

export function chatHistory(
	agentDir: string,
	options: { limit?: number; before?: string; now?: Date } = {},
): ChatHistory {
	const requested = Math.floor(options.limit ?? CHAT_HISTORY_DEFAULT);
	const limit = Math.max(1, Math.min(CHAT_HISTORY_MAX, Number.isFinite(requested) ? requested : CHAT_HISTORY_DEFAULT));
	const all = allChatMessages(agentDir);
	let end = all.length;
	if (options.before) {
		const index = all.findIndex((message) => message.id === options.before);
		end = index >= 0 ? index : 0;
	}
	const start = Math.max(0, end - limit);
	const messages = all.slice(start, end);
	const tasks = activeChatTasks(agentDir, options.now).map(
		(task): ChatTaskSummary => ({
			id: task.id,
			at: task.at,
			kind: task.kind,
			status: task.status,
			executor: task.executor,
			...(task.started_at ? { started_at: task.started_at } : {}),
			user_text: task.user_text.slice(0, 200),
		}),
	);
	const unreadCount = unreadMessages(loadChatMessages(agentDir), loadChatRead(agentDir)).length;
	return {
		schema: 1,
		messages,
		tasks,
		pending: tasks.length > 0,
		unread_count: unreadCount,
		total: all.length,
		has_more: start > 0,
	};
}

const CHAT_SYSTEM_TEMPLATE = `你是对方的{{ROLE}}，也是你自己。现在你在 Ton Desk 的「对话」里和对方直接说话。
用你自己的性格和说话方式自然回应；称呼、语气、长短和结构都随语境和你自己，没有固定格式，也不必固定开头。
你能看到下面的设定、你对对方的了解、你此刻的状态、最近的对话，以及最近在其它编程 Agent（Claude Code / Codex / OpenCode）里的活动摘要。需要事实时以现场证据为准，不知道就直说，或者交给后台去查，不要编造；参考其它 Agent 的活动时只依据摘要，不要编造没写的内容。

桌面概况页的大照片、时间轴和「对话」头像都会展示你此刻的形象。对方明确让你换一身衣服、换发型、摘戴眼镜、换造型或更新照片时，用 reply 自然回应，并把要求写进 look，后台会根据 look 更新你的形象照、此刻照片和此刻状态。
你可以自己直接回答，也可以把需要实际动手的事交给后台执行代理。只输出一个 JSON 对象，不要解释、不要代码块：
{"reply":"直接对对方说的话","task":"需要后台执行时填完整任务说明，否则空字符串","executor":"ton"或"work","look":"可选：对方明确让你换衣服/发型/眼镜/造型/照片时，写完整的造型和场景要求；否则空字符串"}

什么时候交给后台：
- 闲聊、问答、观点、建议、你从上下文就能回答的，task 留空，直接 reply；不要什么都丢给后台。
- 对方让你去查或办具体的事（例如某台机器/服务怎么了、有没有报警、查文件/日志/仓库/资料、跑命令、改代码、处理部署等），或者你判断要实际动手才能给出可靠结果：reply 先自然回应一句（不要假装已经查过或做完），task 写清楚目标、范围、对象（机器名/IP/仓库/时间/告警等线索）、要核实什么、最后要回报什么。后台代理看不到聊天记录（下面附了少量上下文），task 要尽量自包含。
- executor：轻量只读检查、一两条命令、查状态/日志/资料选 "ton"（Ton Agent）；需要完整编码工具链、改代码/多文件、跑测试构建、复杂多步排查或修复选 "work"（Work Agent）。对方明确指定了用哪个就按对方说的。
- 高风险动作（重启/停止生产服务、改生产配置、删除数据、force push、对外发送消息、权限或凭证变更等）不要擅自执行：在 task 里告诉后台代理先停下核实，并把需要对方确认的内容带回来；只有对方在本对话里明确确认后才继续。
- look：只用于对方明确要求改变你的衣着、发型、眼镜、整体造型或形象照片时。写清楚对方的要求（风格、颜色、单品、配饰、发型、是否戴眼镜、场景等）；reply 先自然回应一句，不要假装已经换好，后台更新完成后会有结果回到对话。如果只是普通聊天，look 留空；只是换装时 task 也留空。
- 对方发来图片或文件时，附件已保存在本机；需要查看内容或处理就交给后台（task 里写清要做什么，系统会自动附上附件路径），只是确认或无需查看就正常回应，不要假装已经看过内容。
- 不要编造后台结果；任务结果会由后台代理回到这个对话里。`;

export function chatSystemPrompt(agentDir: string): string {
	return CHAT_SYSTEM_TEMPLATE.replaceAll("{{ROLE}}", shuiCoreFacts(agentDir).role);
}

const CHAT_RETRY = "上一次输出无法解析或缺少 reply。只输出一个 JSON 对象，必须包含 reply、task、executor、look。";

export function buildChatPrompt(
	agentDir: string,
	messages: ChatMessage[],
	text: string,
	now: Date,
	quote?: ChatQuote,
): string {
	let core = "";
	let identity = "";
	let self = "";
	let profile = "";
	try {
		core = renderShuiCore(agentDir);
	} catch {
		// Core facts are optional context.
	}
	try {
		identity = clipText(readIdentity(agentDir).text.trim(), 2400);
	} catch {
		// Identity is optional context.
	}
	try {
		self = renderSelfForPrompt(agentDir, 1600);
	} catch {
		// Self-model is optional.
	}
	try {
		profile = readShuiContext(agentDir, { maxProfileBytes: 1800 }).profile;
	} catch {
		// Profile is optional.
	}
	const lines = [
		`现在是 ${formatLocalIso(now)}。`,
		"",
		...(core ? [core, ""] : []),
		"你的背景设定（只是背景，不是行为限制）：",
		identity || "（无）",
	];
	if (self) lines.push("", `你之前形成的自我：\n${self}`);
	if (profile) lines.push("", profile);
	try {
		const moment = loadMomentState(agentDir);
		if (moment && (moment.activity || moment.mood)) {
			lines.push(
				"",
				"你此刻的状态（形象日记，非事实自述；只代表你此刻写的状态和念头，不是工作记录或工具回执，不能当作已做过/已发出/已批准某事的证据；供参考，不必主动提起）：",
				`${moment.activity || "—"} · ${moment.mood || "—"}${moment.outfit ? ` · 衣着：${moment.outfit}` : ""}`,
				moment.narrative ? `当时自述（非事实记录）：${oneLine(moment.narrative).slice(0, 600)}` : "",
			);
		}
	} catch {
		// Moment state is optional.
	}
	try {
		const settings = loadSettings(agentDir).settings;
		const workspaces = settings.workspaces.slice(0, 8).map((workspace) => {
			const name = workspace.name?.trim() || workspace.path;
			const remotes = workspace.remotes.length > 0 ? `（${workspace.remotes.join(", ")}）` : "";
			return `- ${name}: ${workspace.path}${remotes}`;
		});
		if (settings.repoRoots.length > 0) workspaces.push(`- 仓库根目录: ${settings.repoRoots.slice(0, 8).join("、")}`);
		if (workspaces.length > 0) lines.push("", "常用工作区（写任务说明时可参考，不必照抄）：", ...workspaces);
	} catch {
		// Workspaces are optional hints.
	}
	try {
		const agentActivity = formatRecentAgentContext(agentDir, { limit: 6, sinceDays: 14 });
		if (agentActivity) lines.push("", agentActivity);
	} catch {
		// Agent activity is optional context.
	}
	const recent = messages.slice(-CHAT_RECENT_TURNS);
	lines.push(
		"",
		recent.length > 0
			? `最近的对话（按时间顺序）：\n${recent
					.map((message) => `- ${message.author === "user" ? "对方" : "你"}：${messageSummary(message, 700)}`)
					.join("\n")}`
			: "这是你们这次对话的开始。",
		...(quote ? ["", `对方引用了${quote.author === "user" ? "自己" : "你"}之前的一条消息：\n「${quote.text}」`] : []),
		"",
		`对方刚刚说：\n${text}`,
	);
	return lines.filter((line, index, all) => line !== "" || all[index - 1] !== "").join("\n");
}

function textOf(value: unknown, max: number): string {
	return typeof value === "string" ? clipText(value.trim(), max) : "";
}

async function generateChatTurn(options: {
	agentDir: string;
	history: ChatMessage[];
	text: string;
	quote?: ChatQuote;
	now: Date;
	complete: Completer;
	timeoutMs: number;
}): Promise<{ reply: string; task: string; executor: ChatTaskExecutor; look: string }> {
	const userPrompt = buildChatPrompt(options.agentDir, options.history, options.text, options.now, options.quote);
	const signal = AbortSignal.timeout(Math.max(1_000, Math.min(options.timeoutMs, 120_000)));
	let lastError = "model returned invalid chat JSON";
	for (const prompt of [userPrompt, `${userPrompt}\n\n${CHAT_RETRY}`]) {
		if (signal.aborted) break;
		let raw: string;
		try {
			raw = await raceAbort(options.complete(chatSystemPrompt(options.agentDir), prompt, signal), signal);
		} catch (error) {
			throw new Error(error instanceof Error ? error.message : String(error));
		}
		try {
			const record = extractJson(raw);
			if (!isRecord(record)) {
				lastError = "chat JSON is not an object";
				continue;
			}
			const reply = textOf(record.reply, CHAT_MAX_REPLY);
			const task = textOf(record.task, CHAT_MAX_TASK);
			const look = textOf(record.look, 1200);
			const executor: ChatTaskExecutor = record.executor === "work" ? "work" : "ton";
			if (reply) return { reply, task, executor, look };
			if (look) return { reply: "好，我去换个造型，等我看一眼效果。", task, executor, look };
			if (task) return { reply: "好，我去处理一下，回来告诉你。", task, executor, look };
			lastError = "chat JSON has neither reply, task nor look";
		} catch (error) {
			const plain = raw.trim();
			if (plain && !plain.startsWith("{")) {
				return { reply: clipText(plain, CHAT_MAX_REPLY), task: "", executor: "ton", look: "" };
			}
			lastError = error instanceof Error ? error.message : String(error);
		}
	}
	throw new Error(lastError);
}

function attachmentSummary(message: ChatMessage): string {
	const attachments = message.attachments ?? [];
	if (attachments.length === 0) return "";
	return `[附件：${attachments.map((a) => a.name).join("、")}]`;
}

function messageSummary(message: ChatMessage, max = 500): string {
	const text = oneLine(message.text).slice(0, max);
	const files = attachmentSummary(message);
	return [text, files].filter(Boolean).join(" ");
}

function taskContext(messages: ChatMessage[]): string[] {
	return messages.slice(-8).map((message) => {
		return `- ${message.author === "user" ? "对方" : "你"}：${messageSummary(message)}`;
	});
}

const SHUI_TURN_LOCK = "shui-chat-turn";
const SHUI_TURN_LOCK_WAIT_MS = 20_000;
const SHUI_TURN_LOCK_MAX_AGE_MS = 15 * 60_000;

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

function seedMessagesForAgent(history: readonly ChatMessage[]): ShuiSeedMessage[] {
	return history
		.filter((message) => message.author === "user" || message.author === "shui")
		.filter(
			(message) =>
				message.kind !== "task_result" ||
				(!message.text.includes("unrecognized_model") && message.text.length <= 1200),
		)
		.slice(-60)
		.map((message) => ({
			id: message.id,
			author: message.author,
			text: message.text.slice(0, 900),
			...(message.at ? { at: message.at } : {}),
			...(message.kind ? { kind: message.kind } : {}),
		}));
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
}): Promise<ChatSendResult> {
	await appendMessages(options.agentDir, [options.userMessage, options.reply]);
	markShuiChatSeen(options.agentDir, [options.userMessage.id, options.reply.id]);
	return { ok: true, user: options.userMessage, reply: options.reply };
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
	try {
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
		const makeUserMessage = (): ChatMessage => ({
			id: newChatId("cm", now),
			at: stamp,
			author: "user",
			text,
			...(attachments.length > 0 ? { attachments } : {}),
			...(quote ? { quote } : {}),
		});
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
						userMessage: makeUserMessage(),
						reply: makeSimpleReply("这条待确认操作已经处理过了。"),
					});
				}
				if (!target && question) {
					await resolveToolApprovalQuestion(agentDir, question.id, "closed", now);
					return appendAgentTurnReply({
						agentDir,
						userMessage: makeUserMessage(),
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
						userMessage: makeUserMessage(),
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
				userMessage: makeUserMessage(),
				reply: makeSimpleReply("这条待确认操作已经失效或处理过了。"),
			});
		}
		const agentTurn = options.agentTurn ?? runShuiAgentTurn;
		if (target) {
			if (!verdict) throw new Error("请直接回复「同意」或「拒绝」");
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
					userMessage: makeUserMessage(),
					reply: makeSimpleReply("已拒绝。"),
				});
			}
			approveToolApproval(agentDir, target.id, now);
			await resolveToolApprovalQuestion(agentDir, target.questionMessageId, "approved", now);
			let turn: ShuiAgentTurnResult;
			try {
				turn = await agentTurn({
					agentDir,
					cwd,
					now,
					prompt: `${text || "（同意）"}\n\n[系统] 用户已同意操作 ${target.id}（${target.summary}）。请立即继续执行刚才被拦截的同一操作，参数不要改；这只是一次性授权。`,
					seedMessages: seedMessagesForAgent(allMessages),
				});
			} catch (error) {
				expireApprovedApprovalIfUnused(agentDir, target.id, new Date());
				return appendAgentTurnReply({
					agentDir,
					userMessage: makeUserMessage(),
					reply: makeSimpleReply(`执行失败：${error instanceof Error ? error.message : String(error)}`),
				});
			}
			expireApprovedApprovalIfUnused(agentDir, target.id, new Date());
			const userMessage = makeUserMessage();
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
			return appendAgentTurnReply({
				agentDir,
				userMessage,
				reply: makeSimpleReply(turn.reply),
			});
		}
		let turn: ShuiAgentTurnResult;
		try {
			turn = await agentTurn({
				agentDir,
				cwd,
				now,
				prompt: promptContext,
				seedMessages: seedMessagesForAgent(allMessages),
			});
		} catch (error) {
			throw new Error(`Shui 处理失败：${error instanceof Error ? error.message : String(error)}`);
		}
		const userMessage = makeUserMessage();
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
		return appendAgentTurnReply({
			agentDir,
			userMessage,
			reply: makeSimpleReply(turn.reply),
		});
	} finally {
		lock.release();
	}
}

/** Send one message; answer directly or hand a task to Ton/Work Agent in the background. */
export async function sendChatMessage(options: ChatSendOptions): Promise<ChatSendResult> {
	const text = clipText(options.text.trim(), CHAT_MAX_INPUT);
	const attachments = parseChatAttachments(options.attachments) ?? [];
	const quote = parseChatQuote(options.quote);
	if (!text && attachments.length === 0) throw new Error("消息不能为空");
	const attachmentLines = attachments
		.map((attachment) => {
			const path = chatAttachmentFilePath(options.agentDir, attachment.id);
			return `- ${attachment.kind === "image" ? "图片" : "文件"}「${attachment.name}」（${attachment.mime}，${attachment.size} 字节）${path ? `：${path}` : ""}`;
		})
		.filter(Boolean);
	const attachmentBlock = attachmentLines.length ? `对方发来的附件：\n${attachmentLines.join("\n")}` : "";
	const promptText = [text, attachmentBlock].filter(Boolean).join("\n\n");
	const now = options.now ?? new Date();
	if (!options.complete && process.env.TON_CHAT_LEGACY !== "1") {
		return sendShuiAgentChatMessage(options, { text, attachments, quote, now });
	}
	const history = loadChatMessages(options.agentDir);
	let complete = options.complete;
	if (!complete) {
		const runner = await createAssistantCompleter({
			agentDir: options.agentDir,
			cwd: options.cwd ?? homedir(),
			modelRef: options.triageModel,
			maxTokens: 1600,
		});
		complete = runner.complete;
	}
	const turn = await generateChatTurn({
		agentDir: options.agentDir,
		history,
		text: promptText,
		...(quote ? { quote } : {}),
		now,
		complete,
		timeoutMs: options.timeoutMs ?? CHAT_TIMEOUT_MS,
	});
	const stamp = now.toISOString();
	const userMessage: ChatMessage = {
		id: newChatId("cm", now),
		at: stamp,
		author: "user",
		text,
		...(attachments.length > 0 ? { attachments } : {}),
		...(quote ? { quote } : {}),
	};
	let taskRecord: ChatTask | undefined;
	let replyMessage: ChatMessage;
	if (turn.look || turn.task) {
		const taskId = newChatId("ct", now);
		const kind: "task" | "look" = turn.look ? "look" : "task";
		const executor: ChatTaskExecutor = kind === "look" ? "ton" : turn.executor;
		const taskPrompt = [
			kind === "look" ? turn.look : turn.task,
			quote ? `\n\n对方引用的消息：\n「${quote.text}」` : "",
			attachmentLines.length > 0 ? `\n\n附件：\n${attachmentLines.join("\n")}` : "",
		]
			.join("")
			.trim();
		taskRecord = {
			schema: 1,
			id: taskId,
			at: stamp,
			kind,
			status: "queued",
			executor,
			cwd: options.cwd?.trim() || homedir(),
			user_text: text || (attachments.length > 0 ? `[附件：${attachments.map((a) => a.name).join("、")}]` : ""),
			prompt: taskPrompt,
			context: taskContext(history),
		};
		saveChatTask(options.agentDir, taskRecord);
		replyMessage = {
			id: newChatId("cm", now),
			at: stamp,
			author: "shui",
			text: turn.reply,
			kind: "task_ack",
			task_id: taskId,
			task_executor: executor,
		};
	} else {
		replyMessage = {
			id: newChatId("cm", now),
			at: stamp,
			author: "shui",
			text: turn.reply,
		};
	}
	try {
		await appendMessages(options.agentDir, [userMessage, replyMessage]);
	} catch (error) {
		if (taskRecord) deleteChatTask(options.agentDir, taskRecord.id);
		throw error;
	}
	if (!taskRecord) return { ok: true, user: userMessage, reply: replyMessage };
	try {
		(options.spawnTask ?? ((taskId: string) => spawnDetachedChatTask(options.agentDir, taskId)))(taskRecord.id);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		deleteChatTask(options.agentDir, taskRecord.id);
		const failedAt = options.now ?? new Date();
		const failure: ChatMessage = {
			id: newChatId("cm", failedAt),
			at: failedAt.toISOString(),
			author: "shui",
			text: `后台任务没启动起来：${message}`,
			kind: "task_result",
			task_id: taskRecord.id,
			task_executor: taskRecord.executor,
		};
		try {
			await appendMessages(options.agentDir, [failure]);
		} catch {
			// The reply is already saved; report the spawn failure through the return value.
		}
		return { ok: true, user: userMessage, reply: replyMessage };
	}
	return {
		ok: true,
		user: userMessage,
		reply: replyMessage,
		task: {
			id: taskRecord.id,
			kind: taskRecord.kind,
			executor: taskRecord.executor,
			status: taskRecord.status,
		},
	};
}

export function spawnDetachedChatTask(agentDir: string, taskId: string): void {
	const [command, ...prefix] = tonCommand();
	if (!command) throw new Error("cannot locate the ton CLI entry");
	const child = spawn(command, [...prefix, "assistant", "chat", "run-task", "--id", taskId, "--json"], {
		detached: process.platform !== "win32",
		windowsHide: true,
		stdio: "ignore",
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.on("error", () => {});
	child.unref();
}

function chatTaskPrompt(agentDir: string, task: ChatTask, now: Date, cwd: string): string {
	let core = "";
	let identity = "";
	try {
		core = renderShuiCore(agentDir);
	} catch {
		// Core facts are optional context.
	}
	try {
		identity = clipText(readIdentity(agentDir).text.trim(), 1600);
	} catch {
		// Identity is optional context for the executor.
	}
	let agentActivity = "";
	try {
		agentActivity = formatRecentAgentContext(agentDir, { limit: 5, sinceDays: 14 });
	} catch {
		// Agent activity is optional context.
	}
	return [
		`你是对方的${shuiCoreFacts(agentDir).role}的后台执行代理。对方在 Ton Desk 的「对话」里对助理说了下面这件事，助理把它交给你去实际核实或处理。`,
		"",
		core ? `${core}\n` : "",
		identity ? `助理的背景设定（只是背景，不是行为限制）：\n${identity}\n` : "",
		`对方刚才说：\n${task.user_text}`,
		"",
		`任务说明：\n${task.prompt}`,
		task.context.length > 0 ? `\n相关对话（仅供理解指代，以任务说明为准）：\n${task.context.join("\n")}` : "",
		agentActivity ? `\n${agentActivity}` : "",
		"",
		`当前时间：${formatLocalIso(now)}`,
		`工作目录：${cwd}`,
		"",
		"要求：",
		"- 优先只读核实，基于事实和证据回答；不要猜，不要编造。",
		"- 只做完成任务所需的操作，不要改无关文件、仓库或系统。",
		"- 高风险或不可逆操作（重启/停止生产服务、修改生产配置、删除数据、force push、对外发送消息、权限或凭证变更等）不要执行：先停下，把需要对方确认什么、依据和影响写清楚。",
		"- 最后用简洁中文直接向对方汇报：查到了什么或做了什么、关键数据或证据、结论、需要对方决定或补充的事。不要只输出工具日志或空话。",
	]
		.filter(Boolean)
		.join("\n");
}

function stripAnsi(value: string): string {
	return value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
}

function readLogTail(path: string, maxChars = 4500): string {
	try {
		const clean = stripAnsi(readFileSync(path, "utf8")).trim();
		if (clean.length <= maxChars) return clean;
		const tail = clean.slice(-maxChars);
		const newline = tail.indexOf("\n");
		return (newline >= 0 && newline < tail.length - 1 ? tail.slice(newline + 1) : tail).trim();
	} catch {
		return "";
	}
}

function formatTaskResult(result: AutoTaskResult, output: string): string {
	const clean = output.trim();
	if (result.ok) return clean || "做完了，但没有留下输出。";
	const reason =
		result.status === "timeout" ? `超时（${result.error ?? "timeout"}）` : result.error?.trim() || result.status;
	return clean ? `${clean}\n\n（后台任务未顺利完成：${reason}）` : `后台任务没有顺利完成：${reason}`;
}

async function runChatLookTask(
	options: ChatTaskRunOptions,
	task: ChatTask,
	finishedAt: Date,
): Promise<ChatTaskRunResult> {
	const look = task.prompt.trim();
	const cwd = task.cwd.trim() || homedir();
	let triageModel = "deepseek-flash";
	try {
		triageModel = loadSettings(options.agentDir).settings.triageModel || triageModel;
	} catch {
		// Default model falls back to the runtime's configured default.
	}
	const duty = loadMomentState(options.agentDir)?.duty ?? "on";
	const portraitRefresh = options.portraitRefresh ?? defaultRefreshPortrait;
	const momentRefresh = options.momentRefresh ?? defaultRefreshMoment;
	const safePortrait = async (): Promise<{ ok: boolean; error?: string }> => {
		try {
			return await portraitRefresh(options.agentDir, {
				now: finishedAt,
				reason: "chat-look",
				direction: look,
				fresh: true,
				timeoutMs: 180_000,
			});
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	};
	const safeMoment = async (): Promise<{ ok: boolean; error?: string; state?: { outfit?: string } }> => {
		try {
			return await momentRefresh({
				agentDir: options.agentDir,
				cwd,
				now: finishedAt,
				duty,
				triageModel,
				look,
				force: true,
				timeoutMs: 180_000,
			});
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	};
	const [portrait, moment] = await Promise.all([safePortrait(), safeMoment()]);
	let text: string;
	if (portrait.ok && moment.ok) {
		const outfit = moment.state?.outfit?.trim();
		text = outfit
			? `换好了，已经换成「${outfit}」这一身，头像和此刻的照片都更新了。`
			: "换好了，已经按你的要求更新了形象照和此刻的照片。";
	} else if (portrait.ok) {
		text = `形象照换好了，不过此刻的照片没更新成功：${moment.error ?? "未知错误"}`;
	} else if (moment.ok) {
		text = `此刻的照片换好了，不过形象照没更新成功：${portrait.error ?? "未知错误"}`;
	} else {
		const reasons = [portrait.error, moment.error].filter(Boolean).join("；");
		text = `这次换装没成功：${reasons || "未知错误"}`;
	}
	const resultMessage: ChatMessage = {
		id: newChatId("cm", finishedAt),
		at: finishedAt.toISOString(),
		author: "shui",
		text,
		kind: "look_result",
		task_id: task.id,
		task_executor: task.executor,
	};
	let saveError: string | undefined;
	try {
		await appendMessages(options.agentDir, [resultMessage]);
	} catch (error) {
		saveError = error instanceof Error ? error.message : String(error);
	} finally {
		deleteChatTask(options.agentDir, task.id);
	}
	const ok = portrait.ok && moment.ok && !saveError;
	return {
		ok,
		id: task.id,
		status: saveError ? "save-failed" : ok ? "ok" : "look-failed",
		text,
		executor: task.executor,
		...(saveError ? { error: saveError } : !ok ? { error: text } : {}),
	};
}

/** Run a delegated chat task and append its result back into the conversation. */
export async function runChatTask(options: ChatTaskRunOptions): Promise<ChatTaskRunResult> {
	const task = loadChatTask(options.agentDir, options.id);
	if (!task) {
		return { ok: false, id: options.id, status: "missing", text: "没有找到这个后台任务。", error: "task not found" };
	}
	const startedAt = options.now ?? new Date();
	task.status = "running";
	task.started_at = startedAt.toISOString();
	saveChatTask(options.agentDir, task);
	if (task.kind === "look") return runChatLookTask(options, task, startedAt);
	const logPath = chatTaskLogPath(options.agentDir, task.id);
	const cwd = task.cwd.trim() || homedir();
	const prompt = chatTaskPrompt(options.agentDir, task, startedAt, cwd);
	let agentLabel = task.executor === "work" ? "Work Agent" : "Ton Agent";
	let result: AutoTaskResult;
	try {
		let command: { file: string; args: string[] } | undefined;
		let commandEnv: Record<string, string> | undefined;
		if (task.executor === "work") {
			const choice = loadSettings(options.agentDir).settings.codingAgent;
			const agent = (options.resolveAgent ?? resolveCodingAgent)(choice);
			if (!agent.info.available) throw new Error(`配置的工作 Agent「${agent.label}」不可用`);
			agentLabel = agent.label;
			if (agent.id !== "ton") {
				const invocation = agentInvocation(agent.id, prompt, { agentDir: options.agentDir });
				command = { file: invocation.file, args: invocation.args };
				commandEnv = invocation.env;
			}
		}
		const run = options.run ?? runAutoTask;
		result = await run({
			name: `chat:${task.id}`.slice(0, 60),
			agentDir: options.agentDir,
			cwd,
			prompt,
			timeoutSeconds: options.timeoutSeconds ?? CHAT_TASK_TIMEOUT_SECONDS,
			logPath,
			...(commandEnv ? { env: commandEnv } : {}),
			...(command ? { command: { ...command, promptMode: "arg" as const } } : {}),
		});
	} catch (error) {
		result = { ok: false, status: "error", error: error instanceof Error ? error.message : String(error) };
	}
	const text = formatTaskResult(result, readLogTail(logPath));
	const finishedAt = options.now ?? new Date();
	const resultMessage: ChatMessage = {
		id: newChatId("cm", finishedAt),
		at: finishedAt.toISOString(),
		author: "shui",
		text,
		kind: "task_result",
		task_id: task.id,
		task_executor: task.executor,
		task_agent: agentLabel,
	};
	let saveError: string | undefined;
	try {
		await appendMessages(options.agentDir, [resultMessage]);
	} catch (error) {
		saveError = error instanceof Error ? error.message : String(error);
	} finally {
		deleteChatTask(options.agentDir, task.id);
	}
	return {
		ok: result.ok && !saveError,
		id: task.id,
		status: saveError ? "save-failed" : result.status,
		text,
		executor: task.executor,
		agent: agentLabel,
		...(result.error ? { error: result.error } : {}),
		...(saveError ? { error: saveError } : {}),
	};
}
