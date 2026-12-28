/** Compact digest of real recent events for mood / moment / self-review prompts. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatLocalIso } from "../time.ts";
import { getAssistantDir, getStateDbPath } from "./paths.ts";
import { recentNotesText } from "./shui-notes.ts";
import { AssistantStore } from "./store.ts";

function chatLines(agentDir: string, limit = 6, maxChars = 900): string[] {
	const path = join(getAssistantDir(agentDir), "chat.json");
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { messages?: unknown };
		if (!Array.isArray(raw.messages)) return [];
		const lines: string[] = [];
		for (const entry of raw.messages.slice(-limit)) {
			if (!entry || typeof entry !== "object") continue;
			const row = entry as { author?: unknown; text?: unknown; at?: unknown };
			const who = row.author === "user" ? "对方" : row.author === "shui" ? "你" : "";
			const text = typeof row.text === "string" ? row.text.replace(/\s+/g, " ").trim().slice(0, 220) : "";
			if (!who || !text) continue;
			const at = typeof row.at === "string" ? row.at.slice(0, 16) : "";
			lines.push(`- ${at ? `${at} ` : ""}${who}：${text}`);
		}
		const joined = lines.join("\n");
		return [joined.length > maxChars ? joined.slice(-maxChars) : joined].filter(Boolean);
	} catch {
		return [];
	}
}

function itemLines(agentDir: string, now: Date, limit = 6): string[] {
	const path = getStateDbPath(agentDir);
	if (!existsSync(path)) return [];
	let store: AssistantStore | undefined;
	try {
		store = AssistantStore.open(agentDir);
		const since = new Date(now.getTime() - 48 * 60 * 60_000).toISOString();
		const eventRows = store.db
			.prepare(
				`SELECT e.ts, e.action, e.detail, i.title
				   FROM events e LEFT JOIN items i ON i.id = e.item_id
				  WHERE e.ts >= ? AND e.action IN ('agent_note', 'approval', 'approval_rejected', 'auto_handle')
				  ORDER BY e.id DESC LIMIT ?`,
			)
			.all(since, limit * 3) as Array<{ ts: string; action: string; detail: string | null; title: string | null }>;
		const lines: string[] = [];
		const seen = new Set<string>();
		for (const row of eventRows) {
			const header = `${row.ts.slice(0, 16)} ${row.title ?? ""}`.trim();
			let message = "";
			if (row.action === "agent_note") {
				try {
					const detail = JSON.parse(row.detail ?? "{}") as { status?: unknown; message?: unknown };
					if (!["done", "failed", "blocked", "waiting_user"].includes(String(detail.status ?? ""))) continue;
					message = `${String(detail.status ?? "")}：${String(detail.message ?? "").slice(0, 160)}`;
				} catch {
					continue;
				}
			} else if (row.action === "approval" || row.action === "approval_rejected") {
				message = row.action === "approval" ? "用户批准了操作" : "用户拒绝了操作";
			} else continue;
			const key = `${header}:${message}`;
			if (seen.has(key)) continue;
			seen.add(key);
			lines.push(`- ${header}${message ? ` — ${message}` : ""}`);
			if (lines.length >= limit) break;
		}
		const active = store.db
			.prepare(
				`SELECT title, state, last_seen_at FROM items
				  WHERE last_seen_at >= ? AND state NOT IN ('done', 'deleted')
				  ORDER BY last_seen_at DESC LIMIT 4`,
			)
			.all(since) as Array<{ title: string; state: string; last_seen_at: string }>;
		for (const row of active) {
			const line = `- ${row.last_seen_at.slice(0, 16)} 事项「${row.title.slice(0, 80)}」（${row.state}）`;
			if (!seen.has(line)) lines.push(line);
		}
		return lines.slice(0, limit + 2);
	} catch {
		return [];
	} finally {
		store?.close();
	}
}

export function recentEventDigest(
	agentDir: string,
	options: {
		now?: Date;
		maxChars?: number;
		includeChat?: boolean;
		includeItems?: boolean;
		includeNotes?: boolean;
	} = {},
): string {
	const now = options.now ?? new Date();
	const maxChars = options.maxChars ?? 1500;
	const sections: string[] = [];
	if (options.includeChat !== false) {
		const lines = chatLines(agentDir);
		if (lines.length > 0) sections.push(`最近对话：\n${lines.join("\n")}`);
	}
	if (options.includeItems !== false) {
		const lines = itemLines(agentDir, now);
		if (lines.length > 0) sections.push(`最近事项/结果：\n${lines.join("\n")}`);
	}
	if (options.includeNotes !== false) {
		const notes = recentNotesText(agentDir, 4, 700);
		if (notes) sections.push(`你的私人笔记（最近）：\n${notes}`);
	}
	const text = sections.join("\n");
	return text.length > maxChars ? text.slice(-maxChars) : text;
}

export function eventDigestLabel(now = new Date()): string {
	return formatLocalIso(now);
}
