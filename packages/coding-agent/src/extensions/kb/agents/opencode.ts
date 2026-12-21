import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expandTildePath } from "../../../config.ts";
import { deleteIfExists, writeIfChanged } from "./io.ts";
import { copyMemorySnapshot, type MemorySource, pathSlug, safeSegment, summaryArchiveDir } from "./memory.ts";
import { loadAgentState, saveAgentState } from "./state.ts";
import {
	addConclusion,
	addRequest,
	createSession,
	finalizeSession,
	renderSessionMarkdown,
	setCwd,
	setTitle,
	touchSession,
} from "./summary.ts";
import type { AgentSessionSummary, AgentSourceId, AgentSourceOptions, AgentSyncResult } from "./types.ts";

const AGENT: AgentSourceId = "opencode";
const DEFAULT_MAX_SESSIONS = 100;

export function resolveOpencodeDataDir(options?: AgentSourceOptions): string {
	const raw = options?.home?.trim() || process.env.TON_OPENCODE_DATA_DIR?.trim();
	if (raw) return expandTildePath(raw);
	const xdg = process.env.XDG_DATA_HOME?.trim();
	return join(xdg ? expandTildePath(xdg) : join(homedir(), ".local", "share"), "opencode");
}

export function resolveOpencodeConfigDir(options?: AgentSourceOptions): string {
	const raw = options?.configDir?.trim() || process.env.TON_OPENCODE_CONFIG_DIR?.trim();
	if (raw) return expandTildePath(raw);
	const xdg = process.env.XDG_CONFIG_HOME?.trim();
	return join(xdg ? expandTildePath(xdg) : join(homedir(), ".config"), "opencode");
}

export function opencodeDbPath(options?: AgentSourceOptions): string {
	return join(resolveOpencodeDataDir(options), "opencode.db");
}

export function opencodeDataAvailable(options?: AgentSourceOptions): boolean {
	const dbPath = opencodeDbPath(options);
	const configDir = resolveOpencodeConfigDir(options);
	return existsSync(dbPath) || existsSync(join(configDir, "AGENTS.md")) || existsSync(join(configDir, "role.md"));
}

interface OpencodeSessionRow {
	id: string;
	title: string;
	directory: string;
	model: string;
	time_created: number;
	time_updated: number;
}

function parseModel(raw: unknown): string {
	if (typeof raw !== "string" || !raw.trim()) return "";
	try {
		const value = JSON.parse(raw) as Record<string, unknown>;
		const provider = typeof value.providerID === "string" ? value.providerID : "";
		const id = typeof value.id === "string" ? value.id : typeof value.modelID === "string" ? value.modelID : "";
		return [provider, id].filter(Boolean).join("/");
	} catch {
		return raw.trim();
	}
}

function listOpencodeSessions(dbPath: string, maxSessions: number): OpencodeSessionRow[] {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		try {
			db.exec("PRAGMA busy_timeout = 2000");
		} catch {
			// 只读连接可能拒绝某些 pragma；查询失败会在下面兜底
		}
		let rows: Array<Record<string, unknown>>;
		try {
			rows = db
				.prepare(
					`SELECT id, title, directory, model, time_created, time_updated
					 FROM session
					 WHERE COALESCE(parent_id, '') = ''
					 ORDER BY time_updated DESC LIMIT ?`,
				)
				.all(maxSessions) as Array<Record<string, unknown>>;
		} catch {
			rows = db
				.prepare(
					`SELECT id, title, directory, model, time_created, time_updated
					 FROM session
					 ORDER BY time_updated DESC LIMIT ?`,
				)
				.all(maxSessions) as Array<Record<string, unknown>>;
		}
		return rows
			.filter((row) => typeof row.id === "string")
			.map((row) => ({
				id: String(row.id),
				title: typeof row.title === "string" ? row.title : "",
				directory: typeof row.directory === "string" ? row.directory : "",
				model: typeof row.model === "string" ? row.model : "",
				time_created: Number(row.time_created) || 0,
				time_updated: Number(row.time_updated) || 0,
			}));
	} finally {
		db.close();
	}
}

function readSessionParts(
	db: DatabaseSync,
	sessionId: string,
): Array<{ role: string; text: string; createdAt: number }> {
	const rows = db
		.prepare(
			`SELECT m.id AS mid, m.data AS mdata, p.data AS pdata
			 FROM message m
			 LEFT JOIN part p ON p.message_id = m.id
			 WHERE m.session_id = ?
			 ORDER BY m.time_created ASC, m.id ASC, p.time_created ASC`,
		)
		.all(sessionId) as Array<Record<string, unknown>>;
	const messages = new Map<string, { role: string; texts: string[]; createdAt: number }>();
	for (const row of rows) {
		const mid = typeof row.mid === "string" ? row.mid : "";
		if (!mid) continue;
		let entry = messages.get(mid);
		if (!entry) {
			let role = "";
			let createdAt = 0;
			try {
				const message = JSON.parse(String(row.mdata ?? "{}")) as Record<string, unknown>;
				role = typeof message.role === "string" ? message.role : "";
				const time = message.time;
				if (time && typeof time === "object") {
					const created = (time as Record<string, unknown>).created;
					if (typeof created === "number") createdAt = created;
				}
			} catch {
				// ignore
			}
			if (role !== "user" && role !== "assistant") continue;
			entry = { role, texts: [], createdAt };
			messages.set(mid, entry);
		}
		if (typeof row.pdata !== "string") continue;
		try {
			const part = JSON.parse(row.pdata) as Record<string, unknown>;
			if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
				entry.texts.push(part.text);
			}
		} catch {
			// ignore bad part
		}
	}
	return [...messages.values()]
		.map((entry) => ({ role: entry.role, text: entry.texts.join("\n"), createdAt: entry.createdAt }))
		.filter((entry) => entry.text.trim().length > 0);
}

function opencodeMemorySources(configDir: string, sessions: Record<string, AgentSessionSummary>): MemorySource[] {
	const sources: MemorySource[] = [];
	for (const name of ["AGENTS.md", "role.md"]) {
		const file = join(configDir, name);
		if (existsSync(file)) sources.push({ from: file, to: name });
	}
	const cwds = new Set<string>();
	for (const session of Object.values(sessions)) {
		if (session.cwd && cwds.size < 12) cwds.add(session.cwd);
	}
	for (const cwd of cwds) {
		const file = join(cwd, "AGENTS.md");
		if (!existsSync(file)) continue;
		if (resolve(file) === resolve(join(configDir, "AGENTS.md"))) continue;
		sources.push({
			from: file,
			to: `project-files/${pathSlug(cwd)}/AGENTS.md`,
			maxBytes: 1024 * 1024,
		});
	}
	return sources;
}

export function syncOpencodeAgent(
	agentDir: string,
	archiveRoot: string,
	options: AgentSourceOptions = {},
): AgentSyncResult {
	const configDir = resolveOpencodeConfigDir(options);
	const dbPath = opencodeDbPath(options);
	if (!opencodeDataAvailable(options)) {
		return {
			id: AGENT,
			ok: false,
			note: `未检测到 OpenCode 数据：${dbPath}`,
			written: 0,
			sessions: 0,
			memories: 0,
		};
	}
	const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
	const state = loadAgentState(agentDir, AGENT);
	const previous = state;
	const sessions: Record<string, AgentSessionSummary> = {};
	let written = 0;
	let totalSessions = 0;

	if (existsSync(dbPath)) {
		let rows: OpencodeSessionRow[] = [];
		try {
			rows = listOpencodeSessions(dbPath, maxSessions);
		} catch (error) {
			return {
				id: AGENT,
				ok: false,
				note: `OpenCode 数据库读取失败：${error instanceof Error ? error.message : String(error)}`,
				written: 0,
				sessions: 0,
				memories: 0,
			};
		}
		totalSessions = rows.length;
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			for (const row of rows) {
				const session = createSession(AGENT, row.id);
				if (row.title && !/^New session\s*-/i.test(row.title)) setTitle(session, row.title);
				setCwd(session, row.directory);
				session.model = parseModel(row.model);
				touchSession(session, row.time_created);
				touchSession(session, row.time_updated);
				try {
					for (const part of readSessionParts(db, row.id)) {
						if (part.role === "user") addRequest(session, part.text, part.createdAt || undefined);
						else addConclusion(session, part.text, part.createdAt || undefined);
					}
				} catch {
					// 单个会话读失败不影响其它会话
				}
				finalizeSession(session);
				sessions[row.id] = session;
				const target = join(summaryArchiveDir(archiveRoot, AGENT), `${safeSegment(row.id, "session")}.md`);
				if (session.requests.length > 0 || session.conclusions.length > 0) {
					if (writeIfChanged(target, renderSessionMarkdown(session))) written += 1;
				} else {
					deleteIfExists(target);
				}
			}
		} finally {
			db.close();
		}
	}

	for (const id of Object.keys(previous.sessions)) {
		if (sessions[id]) continue;
		deleteIfExists(join(summaryArchiveDir(archiveRoot, AGENT), `${safeSegment(id, "session")}.md`));
	}

	const memories = copyMemorySnapshot(archiveRoot, AGENT, state, opencodeMemorySources(configDir, sessions));
	state.sessions = sessions;
	state.offsets = {};
	saveAgentState(agentDir, AGENT, state);
	const noteParts = [`${totalSessions} 个会话`];
	if (memories > 0) noteParts.push(`更新长期记忆 ${memories} 个文件`);
	return {
		id: AGENT,
		ok: true,
		note: `OpenCode：${noteParts.join("，")}`,
		written,
		sessions: Object.keys(sessions).length,
		memories,
		detail: { dbPath, configDir },
	};
}
