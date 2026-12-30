/** Server-side pending chat queue shared by desktop and mobile clients. */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tonCommand } from "../../utils/ton-command.ts";
import type { ChatAttachment } from "./chat-files.ts";
import { parseChatAttachments } from "./chat-files.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { acquireNamedLock, inspectNamedLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";
import { isRecord } from "./util.ts";

export interface ChatQueueQuote {
	id?: string;
	author: "user" | "shui";
	text: string;
}

export interface ChatQueueItem {
	id: string;
	at: string;
	text: string;
	attachments?: ChatAttachment[];
	quote?: ChatQueueQuote;
	questionId?: string;
}

export const CHAT_QUEUE_RUNNER_ENV = "TON_CHAT_QUEUE_RUNNER";
export const CHAT_QUEUE_RUNNER_LOCK = "chat-queue-runner";
export const CHAT_QUEUE_RUNNER_MAX_AGE_MS = 2 * 60 * 60_000;
const QUEUE_LOCK = "chat-queue";
const QUEUE_LOCK_WAIT_MS = 5_000;
const QUEUE_LOCK_MAX_AGE_MS = 10 * 60_000;
const QUEUE_MAX_ITEMS = 100;
const CHAT_MAX_INPUT = 2000;

function queuePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-queue.json");
}

function clipText(value: string, max: number): string {
	return [...value].slice(0, max).join("");
}

function parseQuote(raw: unknown): ChatQueueQuote | undefined {
	if (!isRecord(raw)) return undefined;
	const text = typeof raw.text === "string" ? clipText(raw.text.trim(), 800) : "";
	if (!text) return undefined;
	const id = typeof raw.id === "string" ? raw.id.trim().slice(0, 120) : "";
	return { ...(id ? { id } : {}), author: raw.author === "shui" ? "shui" : "user", text };
}

function parseItem(raw: unknown): ChatQueueItem | undefined {
	if (!isRecord(raw)) return undefined;
	const id = typeof raw.id === "string" ? raw.id.trim().slice(0, 80) : "";
	const at = typeof raw.at === "string" ? raw.at : "";
	const text = typeof raw.text === "string" ? clipText(raw.text.trim(), CHAT_MAX_INPUT) : "";
	const attachments = parseChatAttachments(raw.attachments);
	const quote = parseQuote(raw.quote);
	const questionId = typeof raw.questionId === "string" ? raw.questionId.trim().slice(0, 120) : "";
	if (!id || (!text && !attachments?.length)) return undefined;
	return {
		id,
		at,
		text,
		...(attachments?.length ? { attachments } : {}),
		...(quote ? { quote } : {}),
		...(questionId ? { questionId } : {}),
	};
}

export function loadChatQueue(agentDir: string): ChatQueueItem[] {
	const path = queuePath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const raw = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.items) ? parsed.items : [];
		return raw
			.map(parseItem)
			.filter((item): item is ChatQueueItem => item !== undefined)
			.slice(0, QUEUE_MAX_ITEMS);
	} catch {
		return [];
	}
}

function saveChatQueue(agentDir: string, items: ChatQueueItem[]): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	if (items.length === 0) {
		atomicWriteFile(queuePath(agentDir), "");
		return;
	}
	atomicWriteFile(queuePath(agentDir), `${JSON.stringify({ schema: 1, items }, null, 2)}\n`);
}

async function withQueueLock<T>(agentDir: string, task: () => T): Promise<T> {
	const lock = await acquireNamedLock(
		agentDir,
		QUEUE_LOCK,
		{ kind: "assistant" },
		QUEUE_LOCK_WAIT_MS,
		QUEUE_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话队列正在更新，请稍后再试");
	try {
		return task();
	} finally {
		lock.release();
	}
}

function newQueueId(now: Date): string {
	return `cq-${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
}

export async function enqueueChatQueue(
	agentDir: string,
	input: { text: string; attachments?: ChatAttachment[]; quote?: ChatQueueQuote; questionId?: string; now?: Date },
): Promise<{ item: ChatQueueItem; queue: ChatQueueItem[] }> {
	const now = input.now ?? new Date();
	const text = clipText(input.text.trim(), CHAT_MAX_INPUT);
	const attachments = input.attachments?.length ? input.attachments : undefined;
	const quote = parseQuote(input.quote);
	if (!text && !attachments?.length) throw new Error("消息不能为空");
	const item: ChatQueueItem = {
		id: newQueueId(now),
		at: now.toISOString(),
		text,
		...(attachments ? { attachments } : {}),
		...(quote ? { quote } : {}),
		...(input.questionId?.trim() ? { questionId: input.questionId.trim().slice(0, 120) } : {}),
	};
	return withQueueLock(agentDir, () => {
		const queue = [...loadChatQueue(agentDir), item].slice(-QUEUE_MAX_ITEMS);
		saveChatQueue(agentDir, queue);
		return { item, queue };
	});
}

export async function editChatQueueItem(
	agentDir: string,
	id: string,
	text: string,
): Promise<{ ok: boolean; queue: ChatQueueItem[] }> {
	const clean = clipText(text.trim(), CHAT_MAX_INPUT);
	return withQueueLock(agentDir, () => {
		const queue = loadChatQueue(agentDir);
		const target = queue.find((item) => item.id === id);
		if (!target || (!clean && !target.attachments?.length)) return { ok: false, queue };
		target.text = clean;
		saveChatQueue(agentDir, queue);
		return { ok: true, queue };
	});
}

export async function removeChatQueueItem(
	agentDir: string,
	id: string,
): Promise<{ removed: boolean; queue: ChatQueueItem[] }> {
	return withQueueLock(agentDir, () => {
		const queue = loadChatQueue(agentDir);
		const next = queue.filter((item) => item.id !== id);
		const removed = next.length !== queue.length;
		if (removed) saveChatQueue(agentDir, next);
		return { removed, queue: next };
	});
}

export async function clearChatQueue(agentDir: string): Promise<{ cleared: number; queue: ChatQueueItem[] }> {
	return withQueueLock(agentDir, () => {
		const queue = loadChatQueue(agentDir);
		if (queue.length > 0) saveChatQueue(agentDir, []);
		return { cleared: queue.length, queue: [] };
	});
}

export async function takeNextChatQueueItem(agentDir: string): Promise<ChatQueueItem | undefined> {
	return withQueueLock(agentDir, () => {
		const queue = loadChatQueue(agentDir);
		if (queue.length === 0) return undefined;
		const [first, ...rest] = queue;
		saveChatQueue(agentDir, rest);
		return first;
	});
}

export async function requeueChatQueueFront(agentDir: string, item: ChatQueueItem): Promise<ChatQueueItem[]> {
	return withQueueLock(agentDir, () => {
		const queue = [item, ...loadChatQueue(agentDir).filter((entry) => entry.id !== item.id)].slice(
			0,
			QUEUE_MAX_ITEMS,
		);
		saveChatQueue(agentDir, queue);
		return queue;
	});
}

/** Start a detached queue runner when there is queued work (one runner at a time via its lock). */
export function kickChatQueue(agentDir: string): void {
	if (process.env[CHAT_QUEUE_RUNNER_ENV] === "1") return;
	if (loadChatQueue(agentDir).length === 0) return;
	if (inspectNamedLock(agentDir, CHAT_QUEUE_RUNNER_LOCK, CHAT_QUEUE_RUNNER_MAX_AGE_MS)) return;
	try {
		const [file, ...prefix] = tonCommand();
		const child = spawn(file, [...prefix, "assistant", "chat", "queue-run"], {
			cwd: agentDir,
			stdio: "ignore",
			detached: process.platform !== "win32",
			windowsHide: true,
			env: { ...process.env, TON_CODING_AGENT_DIR: agentDir, [CHAT_QUEUE_RUNNER_ENV]: "1" },
		});
		child.on("error", () => {});
		child.unref();
	} catch {
		// The next enqueue/send retries starting the runner.
	}
}
