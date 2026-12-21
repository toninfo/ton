import { createHash } from "node:crypto";
import { basename } from "node:path";
import { cleanInline, clip, sanitizeFileStem } from "./redact.ts";
import { AGENT_SOURCE_LABELS, type AgentRecentEntry, type AgentSessionSummary, type AgentSourceId } from "./types.ts";

export const REQUEST_MAX_CHARS = 320;
export const CONCLUSION_MAX_CHARS = 640;
export const MAX_REQUESTS = 12;
export const MAX_CONCLUSIONS = 8;
export const MAX_FILES = 30;
const MAX_SEEN = 200;

function hashText(kind: "u" | "a", text: string): string {
	return createHash("sha1").update(`${kind}:${text}`).digest("hex");
}

function rememberSeen(session: AgentSessionSummary, hash: string): boolean {
	let seen = session.seen;
	if (!seen) {
		seen = [];
		session.seen = seen;
	}
	if (seen.includes(hash)) return false;
	seen.push(hash);
	if (seen.length > MAX_SEEN) seen.splice(0, seen.length - MAX_SEEN);
	return true;
}

export function createSession(agent: AgentSourceId, id: string): AgentSessionSummary {
	return {
		agent,
		id,
		title: "",
		cwd: "",
		project: "",
		branch: "",
		model: "",
		createdAt: "",
		updatedAt: "",
		requests: [],
		conclusions: [],
		files: [],
		messageCount: 0,
		seen: [],
	};
}

function normalizeIso(value: unknown): string {
	if (typeof value === "number" && Number.isFinite(value)) {
		const ms = value > 1e12 ? value : value * 1000;
		return new Date(ms).toISOString();
	}
	if (typeof value === "string" && value.trim()) {
		const ms = new Date(value.trim()).getTime();
		if (Number.isFinite(ms)) return new Date(ms).toISOString();
	}
	return "";
}

export function touchSession(session: AgentSessionSummary, timestamp: unknown): void {
	const iso = normalizeIso(timestamp);
	if (!iso) return;
	if (!session.createdAt || iso < session.createdAt) session.createdAt = iso;
	if (!session.updatedAt || iso > session.updatedAt) session.updatedAt = iso;
}

export function setCwd(session: AgentSessionSummary, value: unknown): void {
	if (typeof value !== "string") return;
	const cwd = value.trim();
	if (!cwd) return;
	session.cwd = cwd;
	session.project = basename(cwd) || cwd;
}

export function setTitle(session: AgentSessionSummary, value: unknown): void {
	if (typeof value !== "string") return;
	const title = cleanInline(value, 120);
	if (title) session.title = title;
}

export function addRequest(session: AgentSessionSummary, raw: string, timestamp?: unknown): boolean {
	const text = cleanInline(raw, REQUEST_MAX_CHARS);
	if (!text) return false;
	touchSession(session, timestamp);
	if (!rememberSeen(session, hashText("u", text))) return false;
	session.requests.push(text);
	if (session.requests.length > MAX_REQUESTS) {
		session.requests.splice(0, session.requests.length - MAX_REQUESTS);
	}
	session.messageCount += 1;
	return true;
}

export function addConclusion(session: AgentSessionSummary, raw: string, timestamp?: unknown): boolean {
	const text = cleanInline(raw, CONCLUSION_MAX_CHARS);
	if (!text) return false;
	touchSession(session, timestamp);
	if (!rememberSeen(session, hashText("a", text))) return false;
	session.conclusions.push(text);
	if (session.conclusions.length > MAX_CONCLUSIONS) {
		session.conclusions.splice(0, session.conclusions.length - MAX_CONCLUSIONS);
	}
	session.messageCount += 1;
	return true;
}

export function addFile(session: AgentSessionSummary, raw: string): void {
	const path = raw.trim();
	if (!path || path.length > 500 || path.startsWith("<")) return;
	if (session.files.includes(path)) return;
	session.files.push(path);
	if (session.files.length > MAX_FILES) {
		session.files.splice(0, session.files.length - MAX_FILES);
	}
}

/** 写入前补齐派生字段，返回稳定副本。 */
export function finalizeSession(session: AgentSessionSummary): AgentSessionSummary {
	if (!session.title) {
		session.title = cleanInline(session.requests[0] ?? "", 80) || "未命名会话";
	}
	if (session.cwd && !session.project) session.project = basename(session.cwd) || session.cwd;
	if (!session.project) session.project = "未知项目";
	if (!session.createdAt) session.createdAt = session.updatedAt || new Date(0).toISOString();
	if (!session.updatedAt) session.updatedAt = session.createdAt;
	return session;
}

export function summaryRelativePath(agent: AgentSourceId, id: string): string {
	return `${agent}/sessions/${sanitizeFileStem(id, "session")}.md`;
}

function colonValue(value: string): string {
	return JSON.stringify(value);
}

export function renderSessionMarkdown(session: AgentSessionSummary): string {
	finalizeSession(session);
	const label = AGENT_SOURCE_LABELS[session.agent];
	const lines = [
		"---",
		`agent: ${colonValue(session.agent)}`,
		`agent_label: ${colonValue(label)}`,
		`session_id: ${colonValue(session.id)}`,
		`title: ${colonValue(session.title)}`,
		`project: ${colonValue(session.project)}`,
		`cwd: ${colonValue(session.cwd)}`,
		`branch: ${colonValue(session.branch)}`,
		`model: ${colonValue(session.model)}`,
		`created_at: ${colonValue(session.createdAt)}`,
		`updated_at: ${colonValue(session.updatedAt)}`,
		"---",
		"",
		`# ${session.title}`,
		"",
		`- Agent：${label}`,
		`- 会话 ID：\`${session.id}\``,
		`- 项目目录：\`${session.cwd || "未知"}\`${session.branch ? `（分支 ${session.branch}）` : ""}`,
		`- 时间：${session.createdAt} ~ ${session.updatedAt}`,
	];
	if (session.model) lines.push(`- 模型：${session.model}`);
	lines.push("", "## 用户请求", "");
	if (session.requests.length > 0) {
		for (const request of session.requests) lines.push(`- ${request}`);
	} else {
		lines.push("- （未提取到用户请求）");
	}
	lines.push("", "## 助手结论与进展", "");
	if (session.conclusions.length > 0) {
		for (const conclusion of session.conclusions) lines.push(`- ${conclusion}`);
	} else {
		lines.push("- （无）");
	}
	if (session.files.length > 0) {
		lines.push("", "## 涉及文件", "");
		for (const file of session.files.slice(-15)) lines.push(`- \`${file}\``);
	}
	return `${lines.join("\n")}\n`;
}

export function toRecentEntry(session: AgentSessionSummary, path: string): AgentRecentEntry {
	finalizeSession(session);
	const lastRequest = session.requests.at(-1) ?? "";
	const lastConclusion = session.conclusions.at(-1) ?? "";
	const excerpt = clip(
		[lastRequest ? `用户：${lastRequest}` : "", lastConclusion ? `结论：${lastConclusion}` : ""]
			.filter(Boolean)
			.join("；"),
		420,
	);
	const { seen: _seen, ...rest } = session;
	return {
		...rest,
		requests: session.requests.slice(-4),
		conclusions: session.conclusions.slice(-4),
		files: session.files.slice(-15),
		path,
		excerpt,
	};
}
