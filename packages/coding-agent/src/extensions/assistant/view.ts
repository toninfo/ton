import { formatLocalIso, parseTime, toOutput } from "../time.ts";
import { MEMORY_SERVER } from "./sources/memory.ts";
import type { ItemRow, ItemView, Suggested } from "./types.ts";
import { isRecord, str } from "./util.ts";

/** Servers ton ships itself; every other server is shown under its own name. */
const SERVER_LABELS: Record<string, string> = { ton: "系统", "ton-kb": "知识源" };
/** Notification senders; the card says who asked for the user's attention. */
const NOTIFY_LABELS: Record<string, string> = {
	auto: "ton助理",
	schedule: "定时任务",
	collector: "采集器",
	"shui-support": "同事请求",
	"desktop-test": "测试",
	notify: "通知",
};
/** Streams with a human name; an unknown stream falls back to the server name. */
const STREAM_LABELS: Record<string, string> = {
	system: "系统",
	wechat: "微信",
	tasks: "承诺",
	mail: "邮件",
	bug: "Bug",
	task: "任务",
	todo: "待办",
	notes: "笔记",
};

export function parsePayload(item: ItemRow): Record<string, unknown> {
	try {
		const value = JSON.parse(item.payload) as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

export function streamLabel(stream: string): string {
	return STREAM_LABELS[stream] ?? stream;
}

/** `ton assistant notify` rows are one-shot notifications, not recurring inbox findings. */
export function isNotifyItem(item: Pick<ItemRow, "server" | "stream">): boolean {
	return item.server === "ton" && item.stream === "notify";
}

/** Notify rows carrying a `ref` are updates for a task flow card, not standalone inbox rows. */
export function isFlowUpdateItem(item: ItemRow): boolean {
	return isNotifyItem(item) && Boolean(str(parsePayload(item).ref));
}

/** Card label for the item's origin: the server, or the stream when it says more. */
export function sourceLabel(server: string, stream: string, payload: Record<string, unknown>): string {
	if (payload.origin === "zentao") return "禅道";
	if (server === "ton" && stream === "notify") return NOTIFY_LABELS[str(payload.source)] ?? "通知";
	return SERVER_LABELS[server] ?? STREAM_LABELS[stream] ?? server;
}

function anchorLabel(server: string, payload: Record<string, unknown>): string {
	if (isRecord(payload.reply)) return "打开会话";
	if (payload.origin === "zentao") return "打开禅道";
	if (server === "ton") return "查看状态";
	return "打开来源";
}

function replyExcerpt(reply: Record<string, unknown>): string {
	const pending = Array.isArray(reply.pending) ? reply.pending : [];
	const lines: string[] = [];
	for (const message of pending.slice(-6)) {
		if (!isRecord(message)) continue;
		const body = str(message.text);
		if (!body) continue;
		lines.push([str(message.ts).slice(11, 16), `${str(message.sender) || "对方"}:`, body].filter(Boolean).join(" "));
	}
	if (lines.length === 0 && str(reply.text)) lines.push(`${str(reply.sender) || "对方"}: ${str(reply.text)}`);
	return lines.join("\n");
}

/** Long task text reads better with its separators broken into lines. */
function readableText(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length < 100) return trimmed;
	return trimmed
		.replace(/\r\n/g, "\n")
		.replace(/\s+-\s+/g, "\n- ")
		.replace(/\s+·\s+/g, "\n· ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** 卡片上的「看原文」：按契约字段块拼一段原文，最多 800 字。 */
function excerptOf(item: ItemRow, payload: Record<string, unknown>): string {
	const parts: string[] = [];
	if (isRecord(payload.reply)) parts.push(replyExcerpt(payload.reply));
	for (const key of ["steps", "desc", "body"] as const) {
		if (str(payload[key])) parts.push(str(payload[key]));
	}
	if (isRecord(payload.attrs) && str(payload.attrs.body)) parts.push(str(payload.attrs.body));
	if (parts.length === 0) parts.push(item.context ?? "", str(payload.why));
	const seen: { text: string; key: string }[] = [];
	for (const part of parts) {
		const text = readableText(part);
		const key = text.replace(/\s+/g, "");
		if (!key || seen.some((entry) => entry.key === key || entry.key.includes(key))) continue;
		const prefix = seen.findIndex((entry) => key.includes(entry.key));
		if (prefix >= 0) seen.splice(prefix, 1);
		seen.push({ text, key });
	}
	return seen
		.map((entry) => entry.text)
		.join("\n\n")
		.trim()
		.slice(0, 800);
}

export function sourcePathOf(payload: Record<string, unknown>): string {
	if (str(payload.path)) return str(payload.path);
	if (isRecord(payload.refs) && str(payload.refs.path)) return str(payload.refs.path);
	if (isRecord(payload.attrs) && str(payload.attrs.path)) return str(payload.attrs.path);
	return "";
}

/** Strip a leading relative-time clause and restate the due date from the payload. */
function displayWhy(item: ItemRow, payload: Record<string, unknown>): string {
	const clean = item.why
		.replace(/^(今天|昨天|刚刚)新建的?任务?[，,]\s*/, "")
		.replace(/^\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}\s*截止[，,]?\s*/, "");
	const due = parseTime(payload.due_at);
	if (!due) return clean || item.why;
	const open = !["done", "dropped", "expired", "deleted"].includes(item.state);
	const overdue = open && due.getTime() < Date.now();
	const when = formatLocalIso(due).slice(5, 16).replace("T", " ");
	return readableText(`${overdue ? "已逾期" : "截止"} ${when}${clean ? ` · ${clean}` : ""}`);
}

export function toView(item: ItemRow): ItemView {
	const payload = parsePayload(item);
	const observed = typeof payload.observedAt === "string" ? payload.observedAt : item.first_seen_at;
	const origin = str(payload.origin);
	// Notification-like items are read-and-dismiss; offering "马上做 / 稍后 / 静默" invents work
	// that does not exist. Memory tasks do have an action: dispatch the configured work agent.
	// Other items only act when there is a source to open or a draft to write.
	const simple = item.stream === "notify" || item.stream === "system" || origin === "github-actions";
	const canAct =
		!simple &&
		(item.server === MEMORY_SERVER ||
			origin === "zentao" ||
			item.suggested === "draft_reply" ||
			item.suggested === "open" ||
			isRecord(payload.reply) ||
			(item.suggested !== "none" && (!!payload.url || !!payload.path)));
	return {
		id: item.id,
		server: item.server,
		stream: item.stream,
		source_label: sourceLabel(item.server, item.stream, payload),
		origin,
		notify_by: item.server === "ton" && item.stream === "notify" ? str(payload.source) : "",
		ref: item.server === "ton" && item.stream === "notify" ? str(payload.ref) : "",
		notify_kind: item.server === "ton" && item.stream === "notify" ? str(payload.kind) || "notice" : "notice",
		flow_title: item.server === "ton" && item.stream === "notify" ? str(payload.flow_title) : "",
		ref_needs_approval: item.server === "ton" && item.stream === "notify" && payload.ref_needs_approval === true,
		ref_needs_answer: item.server === "ton" && item.stream === "notify" && payload.ref_needs_answer === true,
		primary: canAct ? "act" : "done",
		simple,
		urgency: item.urgency,
		state: item.state,
		title: item.title,
		why: displayWhy(item, payload),
		context: item.context ?? "",
		suggested: (item.suggested ?? "none") as Suggested,
		actions: ["now", "later", "mute", "more"],
		anchor_label: anchorLabel(item.server, payload),
		observed_at: toOutput(observed) ?? observed,
		first_seen_at: toOutput(item.first_seen_at) ?? item.first_seen_at,
		reported_at: toOutput(item.reported_at),
		notified_at: toOutput(item.notified_at),
		snooze_until: toOutput(item.snooze_until),
		muted_until: toOutput(item.muted_until),
		closed_at: toOutput(item.closed_at),
		close_reason: item.close_reason,
		excerpt: excerptOf(item, payload),
		source_path: sourcePathOf(payload),
		resolvable: false,
		auto_agent: payload.allow_publish === true,
		needs_approval: item.needs_approval === 1,
		needs_answer: item.needs_answer === 1,
	};
}
