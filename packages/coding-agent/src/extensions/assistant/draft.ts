/**
 * Draft eligibility and context assembly.
 *
 * A reply draft is only useful when there is an actual conversation or email to answer. The
 * message payloads are not trusted to carry enough text: WeChat reports a pending *count*, mail
 * items may only carry the sender, and old items may have nothing. This module resolves whatever
 * context is available, enriches it from the local archive when possible, and decides whether a
 * model call is worth making — before any tokens are spent.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadWechatSelfIds } from "../kb/wechat/self-ids.ts";
import type { ItemRow } from "./types.ts";
import { clip, isRecord, str } from "./util.ts";
import { sourcePathOf } from "./view.ts";

export const DRAFT_SYSTEM = `你替用户起草一条回复（微信或邮件）。要求：
- 回复正文不要解释、不要引号、不要称呼「AI」，不要写邮件头。
- 微信口吻自然、简短，像用户本人在手机上打字，一般不超过 60 字；邮件可以稍长但要克制。
- 不确定的事实不要编造；需要用户补充的信息用【】标出，例如【时间】。
- 需要提交时调用一次 shui_draft_submit 提交回复正文；只调用一次。`;

const MAX_MESSAGES = 20;
const MAX_PROMPT_MESSAGES = 12;
const MAX_MESSAGE_CHARS = 300;
const MAX_ARCHIVE_CHARS = 16_000;
const MAX_PROMPT_CHARS = 6_000;
/** Below these there is nothing to reply to that the assistant could infer. */
export const MIN_CHAT_CHARS = 6;
export const MIN_DOC_CHARS = 24;

export type DraftSkipReason = "no_reply_payload" | "no_message_text" | "context_too_short";

export interface DraftMessage {
	ts: string;
	sender: string;
	text: string;
	mine: boolean;
}

export interface DraftContext {
	messages: DraftMessage[];
	docFrom: string;
	docBody: string;
	to: string;
	cc: string;
	sources: string[];
	truncated: boolean;
}

export interface DraftAssessment {
	eligible: boolean;
	reason?: DraftSkipReason;
	message?: string;
	/** Number of counterpart messages that carry usable text. */
	messageCount: number;
	/** Usable text characters considered by the threshold. */
	chars: number;
}

/** Structural test only: is this item about a conversation or an email at all? */
export function isDraftCandidate(payload: Record<string, unknown>): boolean {
	const reply = isRecord(payload.reply) ? payload.reply : undefined;
	if (reply) {
		const pending = Array.isArray(reply.pending) ? reply.pending : [];
		return pending.length > 0 || str(reply.text) !== "";
	}
	return isRecord(payload.doc);
}

function isMine(sender: string, selfIds: readonly string[]): boolean {
	const clean = sender.trim();
	return clean === "我" || clean === "me" || clean === "自己" || selfIds.includes(clean);
}

/** `[07:58:21] who: text` — the WeChat archive line format. */
function parseArchiveMessages(text: string, day: string, selfIds: readonly string[]): DraftMessage[] {
	const messages: DraftMessage[] = [];
	for (const line of text.split("\n")) {
		const match = /^\[(\d{2}:\d{2}:\d{2})\]\s*([^:：]+)[:：]\s*(.*)$/.exec(line.trim());
		if (!match) continue;
		const body = match[3].trim();
		if (!body) continue;
		messages.push({
			ts: day ? `${day}T${match[1]}` : match[1],
			sender: match[2].trim(),
			text: body,
			mine: isMine(match[2], selfIds),
		});
	}
	return messages;
}

/** Strip a YAML front matter block from an archived mail/document file. */
function stripFrontMatter(text: string): string {
	return text.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
}

function newestMarkdown(directory: string): string | undefined {
	let newest: { path: string; mtime: number } | undefined;
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return undefined;
	}
	for (const name of names) {
		if (!name.endsWith(".md")) continue;
		const path = join(directory, name);
		try {
			const stat = statSync(path);
			if (!stat.isFile()) continue;
			if (!newest || stat.mtimeMs > newest.mtime) newest = { path, mtime: stat.mtimeMs };
		} catch {
			// Unreadable entry: keep looking.
		}
	}
	return newest?.path;
}

interface ArchiveContext {
	text: string;
	day: string;
}

/** Read the tail of the archived conversation/document at `path`, if it exists. */
function readArchive(path: string): ArchiveContext | undefined {
	if (!path) return undefined;
	let target = path;
	try {
		const stat = statSync(path);
		if (stat.isDirectory()) {
			const newest = newestMarkdown(path);
			if (!newest) return undefined;
			target = newest;
		}
	} catch {
		return undefined;
	}
	let text: string;
	try {
		text = readFileSync(target, "utf8");
	} catch {
		return undefined;
	}
	if (text.length > MAX_ARCHIVE_CHARS) text = text.slice(-MAX_ARCHIVE_CHARS);
	const day = /(\d{4}-\d{2}-\d{2})/.exec(target)?.[1] ?? "";
	return { text: stripFrontMatter(text), day };
}

function parseReplyText(value: string, sender: string): { sender: string; text: string } {
	if (sender) return { sender, text: value };
	const match = /^([^:：]{1,40})[:：]\s*(.+)$/.exec(value);
	return match ? { sender: match[1].trim(), text: match[2].trim() } : { sender: "对方", text: value };
}

/** Collect every piece of context the payload and the local archive can offer. */
export function resolveDraftContext(item: ItemRow, payload: Record<string, unknown>, agentDir?: string): DraftContext {
	const selfIds = agentDir ? loadWechatSelfIds(agentDir) : [];
	const context: DraftContext = {
		messages: [],
		docFrom: "",
		docBody: "",
		to: "",
		cc: "",
		sources: [],
		truncated: false,
	};
	const reply = isRecord(payload.reply) ? payload.reply : undefined;
	if (reply) {
		const pending = Array.isArray(reply.pending)
			? reply.pending.filter((message): message is Record<string, unknown> => isRecord(message))
			: [];
		for (const message of pending.slice(-MAX_MESSAGES)) {
			const text = clip(str(message.text), MAX_MESSAGE_CHARS);
			if (!text) continue;
			const sender = str(message.sender) || str(message.who) || "对方";
			context.messages.push({
				ts: str(message.ts),
				sender,
				text,
				mine: isMine(sender, selfIds),
			});
		}
		const text = clip(str(reply.text), MAX_MESSAGE_CHARS);
		if (text) {
			const parsed = parseReplyText(text, str(reply.sender));
			context.messages.push({
				ts: str(reply.last_incoming_at),
				sender: parsed.sender,
				text: parsed.text,
				mine: isMine(parsed.sender, selfIds),
			});
		}
		// The anchor itself matters: an empty reply still means "conversation", so the archive
		// may be able to supply the text. Whether there is enough text is decided later.
		context.sources.push("reply");
	}
	const doc = isRecord(payload.doc) ? payload.doc : undefined;
	if (doc) {
		context.docFrom = str(doc.from);
		const attrs = isRecord(payload.attrs) ? payload.attrs : undefined;
		context.to = attrs ? str(attrs.to) : "";
		context.cc = attrs ? str(attrs.cc) : "";
		const parts = [attrs ? str(attrs.body) : "", item.context ?? ""].filter(Boolean);
		context.docBody = clip(parts.join("\n\n"), MAX_ARCHIVE_CHARS);
		context.sources.push("doc");
	}

	// The payload carries only the newest message; the archive holds the thread. Enriching here
	// is what makes a one-line notification answerable.
	const archive = readArchive(sourcePathOf(payload));
	if (archive) {
		const parsed = parseArchiveMessages(archive.text, archive.day, selfIds);
		if (parsed.length > 0) {
			context.messages.push(...parsed.slice(-MAX_MESSAGES));
			context.sources.push("archive");
		} else if (!context.docBody) {
			context.docBody = clip(archive.text, MAX_ARCHIVE_CHARS);
			context.sources.push("archive");
		}
		if (archive.text.length >= MAX_ARCHIVE_CHARS) context.truncated = true;
	}

	context.messages.sort((left, right) => left.ts.localeCompare(right.ts));
	return context;
}

/** Decide whether a model call has enough to work with. */
export function assessDraftContext(context: DraftContext): DraftAssessment {
	const incoming = context.messages.filter((message) => !message.mine && message.text.trim());
	const chatChars = incoming.reduce((sum, message) => sum + message.text.trim().length, 0);
	const docChars = context.docBody.trim().length;
	const hasReply = context.sources.includes("reply");
	const hasDoc = context.sources.includes("doc");

	if (!hasReply && !hasDoc) {
		return {
			eligible: false,
			reason: "no_reply_payload",
			message: "没有可起草的会话或邮件",
			messageCount: 0,
			chars: 0,
		};
	}
	if (hasReply && incoming.length === 0) {
		return {
			eligible: false,
			reason: "no_message_text",
			message: "会话里没有对方的消息内容，未生成草稿",
			messageCount: 0,
			chars: docChars,
		};
	}
	const chars = Math.max(chatChars, docChars);
	const threshold = hasDoc && docChars >= chatChars ? MIN_DOC_CHARS : MIN_CHAT_CHARS;
	if (chars < threshold) {
		return {
			eligible: false,
			reason: "context_too_short",
			message: "上下文太短，未生成草稿",
			messageCount: incoming.length,
			chars,
		};
	}
	return { eligible: true, messageCount: incoming.length, chars };
}

/** Build the user prompt from the resolved context. */
export function buildDraftPrompt(item: ItemRow, hint: string | undefined, context: DraftContext): string {
	const lines: string[] = [`事项：${item.title}`, `说明：${item.why}`];
	const messages = context.messages.slice(-MAX_PROMPT_MESSAGES);
	if (messages.length > 0) {
		lines.push("最近消息（时间正序，「我」= 用户）：");
		for (const message of messages) {
			const who = message.mine ? "我" : message.sender || "对方";
			lines.push(`${message.ts.slice(11, 16)} ${who}: ${clip(message.text, MAX_MESSAGE_CHARS)}`);
		}
	}
	if (context.docFrom || context.docBody) {
		if (context.docFrom) lines.push(`发件人：${context.docFrom}`);
		if (context.to) lines.push(`收件人：${context.to}`);
		if (context.cc) lines.push(`抄送：${context.cc}`);
		if (context.docBody) lines.push(`内容：\n${clip(context.docBody, 2_000)}`);
	}
	if (context.truncated) lines.push("（更早的内容已省略）");
	if (hint) lines.push(`用户要求：${hint}`);
	const text = lines.filter(Boolean).join("\n");
	return text.length > MAX_PROMPT_CHARS ? `${text.slice(0, MAX_PROMPT_CHARS)}\n（已截断）` : text;
}
