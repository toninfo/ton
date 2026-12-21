import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expandTildePath } from "../../../config.ts";
import { deleteIfExists, writeIfChanged } from "./io.ts";
import { scanJsonlFromOffset } from "./jsonl.ts";
import { copyMemorySnapshot, type MemorySource, pathSlug, safeSegment, summaryArchiveDir } from "./memory.ts";
import { redactSecrets } from "./redact.ts";
import { loadAgentState, saveAgentState } from "./state.ts";
import {
	addConclusion,
	addFile,
	addRequest,
	createSession,
	finalizeSession,
	renderSessionMarkdown,
	setCwd,
	setTitle,
	touchSession,
} from "./summary.ts";
import type { AgentSessionSummary, AgentSourceId, AgentSourceOptions, AgentSyncResult } from "./types.ts";

const AGENT: AgentSourceId = "codex";
const DEFAULT_MAX_SESSIONS = 100;
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export function resolveCodexHome(options?: AgentSourceOptions): string {
	const raw = options?.home?.trim() || process.env.TON_CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim();
	if (raw) return expandTildePath(raw);
	return join(homedir(), ".codex");
}

export function codexDataAvailable(home: string): boolean {
	return (
		existsSync(join(home, "sessions")) ||
		existsSync(join(home, "archived_sessions")) ||
		existsSync(join(home, "AGENTS.md"))
	);
}

function listRolloutFiles(dir: string, depth = 0, out: string[] = []): string[] {
	if (depth > 6 || !existsSync(dir)) return out;
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const abs = join(dir, entry.name);
		if (entry.isDirectory()) listRolloutFiles(abs, depth + 1, out);
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(abs);
	}
	return out;
}

export function listCodexSessionFiles(home: string): string[] {
	const files = [...listRolloutFiles(join(home, "sessions")), ...listRolloutFiles(join(home, "archived_sessions"))];
	const withTime = files.map((path) => {
		try {
			return { path, mtimeMs: statSync(path).mtimeMs };
		} catch {
			return { path, mtimeMs: 0 };
		}
	});
	withTime.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
	return withTime.map((entry) => entry.path);
}

interface CodexIndexEntry {
	title: string;
	updatedAt: string;
}

export function loadCodexIndex(home: string): Map<string, CodexIndexEntry> {
	const map = new Map<string, CodexIndexEntry>();
	const file = join(home, "session_index.jsonl");
	if (!existsSync(file)) return map;
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return map;
	}
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value = JSON.parse(line) as Record<string, unknown>;
			const id = typeof value.id === "string" ? value.id : "";
			const title = typeof value.thread_name === "string" ? value.thread_name : "";
			const updatedAt = typeof value.updated_at === "string" ? value.updated_at : "";
			if (id && title) map.set(id, { title, updatedAt });
		} catch {
			// 单行损坏忽略
		}
	}
	return map;
}

function isNoiseUserText(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	return (
		trimmed.startsWith("# AGENTS.md instructions") ||
		trimmed.startsWith("<INSTRUCTIONS>") ||
		trimmed.startsWith("<user_instructions>") ||
		trimmed.startsWith("<skills_instructions>") ||
		trimmed.startsWith("<environment_context") ||
		trimmed.startsWith("<turn_aborted>") ||
		trimmed.includes("<environment_context>") ||
		trimmed.startsWith("<user_shell_command>")
	);
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const value = block as Record<string, unknown>;
		const type = typeof value.type === "string" ? value.type : "";
		if ((type === "input_text" || type === "output_text" || type === "text") && typeof value.text === "string") {
			parts.push(value.text);
		}
	}
	return parts.join("\n");
}

function recordPatchFiles(session: AgentSessionSummary, line: string, payload: Record<string, unknown>): void {
	if (payload.type !== "function_call") return;
	const name = typeof payload.name === "string" ? payload.name : "";
	const args = typeof payload.arguments === "string" ? payload.arguments : "";
	if (!args) return;
	if (name.includes("patch") || args.includes("*** Begin Patch") || args.includes("*** Update File:")) {
		for (const match of args.matchAll(/\*\*\* (?:Add|Update|Delete) File: ([^\\\n"]+)/g)) {
			addFile(session, match[1].trim());
		}
	}
	void line;
}

export function applyCodexLine(session: AgentSessionSummary, line: string, title?: string): void {
	if (!line.includes('"type"')) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
	const entry = parsed as Record<string, unknown>;
	const type = typeof entry.type === "string" ? entry.type : "";
	const timestamp = entry.timestamp;
	const payload =
		entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload)
			? (entry.payload as Record<string, unknown>)
			: undefined;
	if (!payload) return;

	if (type === "session_meta") {
		setCwd(session, payload.cwd);
		touchSession(session, payload.timestamp ?? timestamp);
		if (title) setTitle(session, title);
		return;
	}
	if (type === "turn_context") {
		setCwd(session, payload.cwd);
		if (typeof payload.model === "string" && payload.model.trim()) session.model = payload.model.trim();
		touchSession(session, timestamp);
		return;
	}
	if (type !== "response_item") return;
	const payloadType = typeof payload.type === "string" ? payload.type : "";
	if (payloadType === "function_call") {
		recordPatchFiles(session, line, payload);
		return;
	}
	if (payloadType !== "message") return;
	const role = typeof payload.role === "string" ? payload.role : "";
	if (role !== "user" && role !== "assistant") return;
	const text = extractMessageText(payload.content);
	if (!text.trim()) return;
	if (role === "user") {
		if (isNoiseUserText(text)) return;
		addRequest(session, text, timestamp);
	} else {
		addConclusion(session, text, timestamp);
	}
}

function readCodexMemories(home: string): string | undefined {
	let names: string[] = [];
	try {
		names = readdirSync(home).filter((name) => /^memories_\d+\.sqlite$/.test(name));
	} catch {
		return undefined;
	}
	if (names.length === 0) return undefined;
	// 版本号大的优先
	names.sort((a, b) => Number(b.match(/\d+/)?.[0] ?? 0) - Number(a.match(/\d+/)?.[0] ?? 0));
	const dbPath = join(home, names[0]);
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		const rows = db
			.prepare(
				"SELECT thread_id, rollout_summary, raw_memory, generated_at FROM stage1_outputs ORDER BY generated_at DESC LIMIT 200",
			)
			.all() as Array<Record<string, unknown>>;
		const blocks: string[] = [];
		for (const row of rows) {
			const summary = typeof row.rollout_summary === "string" ? row.rollout_summary.trim() : "";
			const raw = typeof row.raw_memory === "string" ? row.raw_memory.trim() : "";
			const text = summary || raw;
			if (!text) continue;
			const threadId = typeof row.thread_id === "string" ? row.thread_id : "unknown";
			blocks.push(`## ${threadId}\n\n${text.slice(0, 4000)}`);
			if (blocks.join("\n\n").length > 120 * 1024) break;
		}
		if (blocks.length === 0) return undefined;
		return redactSecrets(`# Codex 长期记忆\n\n${blocks.join("\n\n")}\n`);
	} catch {
		return undefined;
	} finally {
		try {
			db?.close();
		} catch {
			// ignore
		}
	}
}

function codexMemorySources(home: string, sessions: Record<string, AgentSessionSummary>): MemorySource[] {
	const sources: MemorySource[] = [];
	const agentsFile = join(home, "AGENTS.md");
	if (existsSync(agentsFile)) sources.push({ from: agentsFile, to: "AGENTS.md" });
	const memories = readCodexMemories(home);
	if (memories) sources.push({ content: memories, to: "codex-memories.md", maxBytes: 512 * 1024 });
	const cwds = new Set<string>();
	for (const session of Object.values(sessions)) {
		if (session.cwd && cwds.size < 12) cwds.add(session.cwd);
	}
	for (const cwd of cwds) {
		const file = join(cwd, "AGENTS.md");
		if (!existsSync(file)) continue;
		if (resolve(file) === resolve(agentsFile)) continue;
		sources.push({
			from: file,
			to: `project-files/${pathSlug(cwd)}/AGENTS.md`,
			maxBytes: 1024 * 1024,
		});
	}
	return sources;
}

function sessionIdFromFile(file: string): string {
	const name = basename(file);
	const match = UUID_RE.exec(name);
	if (match) return match[1];
	return basename(file, ".jsonl");
}

export function syncCodexAgent(
	agentDir: string,
	archiveRoot: string,
	options: AgentSourceOptions = {},
): AgentSyncResult {
	const home = resolveCodexHome(options);
	if (!codexDataAvailable(home)) {
		return { id: AGENT, ok: false, note: `未检测到 Codex 数据：${home}`, written: 0, sessions: 0, memories: 0 };
	}
	const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
	const state = loadAgentState(agentDir, AGENT);
	const previous = state;
	const index = loadCodexIndex(home);
	const files = listCodexSessionFiles(home).slice(0, maxSessions);
	const selectedIds = new Set<string>();
	const offsets: typeof state.offsets = {};
	const sessions: Record<string, AgentSessionSummary> = {};
	let written = 0;
	let linesSkipped = 0;

	for (const file of files) {
		const id = sessionIdFromFile(file);
		selectedIds.add(id);
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(file);
		} catch {
			continue;
		}
		const indexTitle = index.get(id)?.title;
		const priorOffset = previous.offsets[file];
		const resumable = Boolean(
			priorOffset && priorOffset.path === file && priorOffset.offset <= stat.size && previous.sessions[id],
		);
		const session = resumable ? previous.sessions[id] : createSession(AGENT, id);
		const start = resumable ? priorOffset!.offset : 0;
		if (start < stat.size) {
			const scan = scanJsonlFromOffset(file, start, (line) => applyCodexLine(session, line, indexTitle), {
				maxLineBytes: 8 * 1024 * 1024,
			});
			linesSkipped += scan.skipped;
			offsets[file] = { path: file, offset: scan.nextOffset, size: stat.size, mtimeMs: stat.mtimeMs };
		} else {
			offsets[file] = { path: file, offset: start, size: stat.size, mtimeMs: stat.mtimeMs };
		}
		if (indexTitle) setTitle(session, indexTitle);
		finalizeSession(session);
		sessions[id] = session;
		const target = join(summaryArchiveDir(archiveRoot, AGENT), `${safeSegment(id, "session")}.md`);
		if (session.requests.length > 0 || session.conclusions.length > 0) {
			if (writeIfChanged(target, renderSessionMarkdown(session))) written += 1;
		} else {
			deleteIfExists(target);
		}
	}

	for (const id of Object.keys(previous.sessions)) {
		if (selectedIds.has(id)) continue;
		deleteIfExists(join(summaryArchiveDir(archiveRoot, AGENT), `${safeSegment(id, "session")}.md`));
	}

	const memories = copyMemorySnapshot(archiveRoot, AGENT, state, codexMemorySources(home, sessions));
	state.sessions = sessions;
	state.offsets = offsets;
	saveAgentState(agentDir, AGENT, state);
	const noteParts = [`${Object.keys(sessions).length} 个会话`];
	if (memories > 0) noteParts.push(`更新长期记忆 ${memories} 个文件`);
	if (linesSkipped > 0) noteParts.push(`跳过超长行 ${linesSkipped}`);
	return {
		id: AGENT,
		ok: true,
		note: `Codex：${noteParts.join("，")}`,
		written,
		sessions: Object.keys(sessions).length,
		memories,
		detail: { home, files: files.length },
	};
}
