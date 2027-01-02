/**
 * 微信归档只读索引：扫描 <archiveRoot>/dm|group/<session>/text/*.md，建 FTS（CJK 双列）+ 会话活动表。
 * 索引落在 agentDir/kb/wechat-index.sqlite，不写归档目录。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadKbConfig } from "../config.ts";
import { cjkExpandText, sanitizeFtsQuery } from "../fts.ts";

/** 解析微信归档根：环境变量优先，其次 kb 配置里的 wechat root。 */
export function resolveWechatArchiveRoot(agentDir: string): string | undefined {
	const env = process.env.TON_WECHAT_ARCHIVE?.trim();
	if (env && existsSync(env)) return resolve(env);
	const config = loadKbConfig(agentDir);
	const candidates = config.roots.filter(
		(root) => (root.type === "wechat" || root.id === "archive-wechat") && existsSync(root.path),
	);
	// 采集器写入的当前归档优先；只读历史归档（如 spc 旧目录）排在后面。
	return (candidates.find((root) => root.id === "archive-wechat") ?? candidates[0])?.path;
}

export interface WechatHit {
	path: string;
	line_no: number;
	day: string;
	session: string;
	kind: "dm" | "group";
	peer: string;
	ts: string;
	who: string;
	line: string;
	rank: number;
}

export interface WechatSessionInfo {
	session: string;
	kind: "dm" | "group";
	peer: string;
	path: string;
	lastMessage?: string;
	lastMessageAt?: string;
	lastMeAt?: string;
	lastIncomingAt?: string;
	lastIncoming?: string;
	/** Raw WeChat id of the last incoming sender (may be empty for old private-chat files). */
	lastSender?: string;
	/** Last incoming message body without the sender prefix. */
	lastText?: string;
	/** Recent lines up to the last incoming message, oldest first. */
	thread?: Array<{ ts: string; who: string; text: string }>;
	incomingSinceMe?: number;
}

export interface WechatSearchFilters {
	kind?: "dm" | "group";
	peer?: string;
	session?: string;
	dayFrom?: string;
	dayTo?: string;
	limit?: number;
}

const TIME_RE = /^\[(\d{2}:\d{2}:\d{2})\]\s*(.*)$/;
/** 解析器版本：解析规则变化时清空索引重扫（索引是派生数据）。 */
const PARSER_VERSION = "2";

function walkTextFiles(root: string): string[] {
	const out: string[] = [];
	for (const kind of ["dm", "group"] as const) {
		const base = join(root, kind);
		if (!existsSync(base)) continue;
		let sessions: string[] = [];
		try {
			sessions = readdirSync(base);
		} catch {
			continue;
		}
		for (const session of sessions) {
			const textDir = join(base, session, "text");
			if (!existsSync(textDir)) continue;
			let files: string[] = [];
			try {
				files = readdirSync(textDir);
			} catch {
				continue;
			}
			for (const name of files) {
				if (name.endsWith(".md")) out.push(join(textDir, name));
			}
		}
	}
	return out;
}

function sessionOf(root: string, path: string): { kind: "dm" | "group"; session: string; peer: string; day: string } {
	const rel = relative(root, path).split(/[\\/]/);
	const kind = rel[0] === "group" ? "group" : "dm";
	const session = rel[1] ?? "";
	const name = rel[rel.length - 1] ?? "";
	const day = name.replace(/\.md$/, "");
	const peer = session.includes("__") ? session.slice(session.lastIndexOf("__") + 2) : session;
	return { kind, session, peer, day };
}

interface ParsedLine {
	lineNo: number;
	time: string;
	who: string;
	text: string;
}

/**
 * 兼容 spc/ton 两种行格式：
 * - `[HH:MM:SS] 发送者: 正文`
 * - `[HH:MM:SS] 正文`（旧私聊没有发送者标签）
 * 没有时间戳的续行并入上一条，保证多行消息也能被检索到。
 */
function parseFile(text: string): ParsedLine[] {
	const lines = text.split(/\r?\n/);
	const out: ParsedLine[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const match = TIME_RE.exec(line);
		if (match) {
			const rest = match[2] ?? "";
			const whoMatch = /^([^:/]{1,60}):\s?(.*)$/.exec(rest);
			out.push({
				lineNo: index + 1,
				time: match[1] ?? "",
				who: whoMatch ? (whoMatch[1] ?? "").trim() : "",
				text: whoMatch ? (whoMatch[2] ?? "") : rest,
			});
			continue;
		}
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("<!--")) continue;
		const last = out[out.length - 1];
		if (last) last.text = `${last.text} ⏎ ${trimmed}`;
		else out.push({ lineNo: index + 1, time: "", who: "", text: trimmed });
	}
	return out;
}

function toIso(day: string, time: string): string {
	const parsed = new Date(`${day}T${time}`);
	return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : `${day}T${time}`;
}

export interface WechatLineRow {
	path: string;
	line_no: number;
	day: string;
	session: string;
	kind: "dm" | "group";
	peer: string;
	ts: string;
	who: string;
	text: string;
}

export interface WechatSessionDigest {
	session: string;
	kind: "dm" | "group";
	peer: string;
	first_day: string;
	last_day: string;
	n_in: number;
	n_in_after_me: number;
	last_msg_ts: string | null;
}

export class WechatArchiveIndex {
	readonly root: string;
	readonly db: DatabaseSync;
	/** Sender ids that mean "me". `我` is always included; collectors may write the account id. */
	private readonly selfIds: Set<string>;

	constructor(root: string, dbPath: string, options: { readOnly?: boolean; selfIds?: Iterable<string> } = {}) {
		this.root = root;
		this.db = new DatabaseSync(dbPath, { readOnly: options.readOnly === true });
		this.selfIds = new Set(["我", ...(options.selfIds ? [...options.selfIds] : [])]);
		this.db.exec("PRAGMA busy_timeout = 5000;");
		if (options.readOnly === true) return;
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS files (
				path TEXT PRIMARY KEY NOT NULL,
				mtime_ms REAL NOT NULL,
				day TEXT NOT NULL,
				session TEXT NOT NULL,
				kind TEXT NOT NULL,
				peer TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS lines (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				path TEXT NOT NULL,
				line_no INTEGER NOT NULL,
				day TEXT NOT NULL,
				session TEXT NOT NULL,
				kind TEXT NOT NULL,
				peer TEXT NOT NULL,
				ts TEXT NOT NULL,
				who TEXT NOT NULL,
				text TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS lines_path ON lines(path);
			CREATE INDEX IF NOT EXISTS lines_day ON lines(day);
			CREATE INDEX IF NOT EXISTS lines_session_ts ON lines(session, ts);
			CREATE INDEX IF NOT EXISTS lines_session_id ON lines(session, id);
			CREATE VIRTUAL TABLE IF NOT EXISTS lines_fts USING fts5(
				text,
				body_q,
				tokenize = 'unicode61 remove_diacritics 2'
			);
			CREATE TABLE IF NOT EXISTS activity (
				day TEXT NOT NULL,
				session TEXT NOT NULL,
				kind TEXT NOT NULL,
				peer TEXT NOT NULL,
				last_msg_ts TEXT,
				last_me_ts TEXT,
				last_in_ts TEXT,
				n_in INTEGER NOT NULL DEFAULT 0,
				n_in_after_me INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (day, session)
			);
			CREATE TABLE IF NOT EXISTS meta (
				key TEXT PRIMARY KEY NOT NULL,
				value TEXT NOT NULL
			);
		`);
		const version = this.db.prepare("SELECT value FROM meta WHERE key = 'parser_version'").get() as
			| { value: string }
			| undefined;
		if (version?.value === PARSER_VERSION) return;
		this.db.exec("BEGIN");
		try {
			this.db.exec("DELETE FROM lines; DELETE FROM files; DELETE FROM activity; DELETE FROM lines_fts;");
			this.db
				.prepare(
					"INSERT INTO meta(key, value) VALUES('parser_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
				)
				.run(PARSER_VERSION);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	close(): void {
		this.db.close();
	}

	/** 增量重建：只看 mtime 变化的日文件。 */
	sync(): { files: number; lines: number; scanned: number } {
		this.ensureSelfIds();
		const files = walkTextFiles(this.root);
		const known = new Map(
			(this.db.prepare("SELECT path, mtime_ms FROM files").all() as Array<{ path: string; mtime_ms: number }>).map(
				(row) => [row.path, row.mtime_ms],
			),
		);
		let writtenFiles = 0;
		let writtenLines = 0;
		const seen = new Set<string>();
		for (const path of files) {
			seen.add(path);
			let stat: ReturnType<typeof statSync>;
			try {
				stat = statSync(path);
			} catch {
				continue;
			}
			const previous = known.get(path);
			if (previous !== undefined && previous === stat.mtimeMs) continue;
			let text = "";
			try {
				text = readFileSync(path, "utf8");
			} catch {
				continue;
			}
			const parsed = parseFile(text);
			const meta = sessionOf(this.root, path);
			this.replaceFile(path, stat.mtimeMs, meta, parsed);
			writtenFiles += 1;
			writtenLines += parsed.length;
		}
		for (const path of known.keys()) {
			if (!seen.has(path)) this.removeFile(path);
		}
		return { files: writtenFiles, lines: writtenLines, scanned: files.length };
	}

	private replaceFile(
		path: string,
		mtimeMs: number,
		meta: { kind: "dm" | "group"; session: string; peer: string; day: string },
		parsed: ParsedLine[],
	): void {
		this.db.exec("BEGIN");
		try {
			this.removeFileRows(path, meta.day, meta.session);
			const insertLine = this.db.prepare(
				"INSERT INTO lines(path, line_no, day, session, kind, peer, ts, who, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			);
			const insertFts = this.db.prepare(
				"INSERT INTO lines_fts(rowid, text, body_q) VALUES (last_insert_rowid(), ?, ?)",
			);
			for (const item of parsed) {
				insertLine.run(
					path,
					item.lineNo,
					meta.day,
					meta.session,
					meta.kind,
					meta.peer,
					toIso(meta.day, item.time),
					item.who,
					item.text,
				);
				insertFts.run(item.text, cjkExpandText(`${item.who} ${item.text}`));
			}
			this.db
				.prepare(
					`INSERT INTO files(path, mtime_ms, day, session, kind, peer) VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(path) DO UPDATE SET mtime_ms=excluded.mtime_ms`,
				)
				.run(path, mtimeMs, meta.day, meta.session, meta.kind, meta.peer);
			this.rebuildActivity(meta.day, meta.session, meta.kind, meta.peer);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private removeFileRows(path: string, day: string, session: string): void {
		const ids = this.db.prepare("SELECT id FROM lines WHERE path = ?").all(path) as Array<{ id: number }>;
		const delFts = this.db.prepare("DELETE FROM lines_fts WHERE rowid = ?");
		for (const row of ids) delFts.run(row.id);
		this.db.prepare("DELETE FROM lines WHERE path = ?").run(path);
		this.db.prepare("DELETE FROM files WHERE path = ?").run(path);
		this.db.prepare("DELETE FROM activity WHERE day = ? AND session = ?").run(day, session);
	}

	private removeFile(path: string): void {
		const row = this.db.prepare("SELECT day, session FROM files WHERE path = ?").get(path) as
			| { day: string; session: string }
			| undefined;
		if (!row) return;
		this.db.exec("BEGIN");
		try {
			this.removeFileRows(path, row.day, row.session);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private rebuildActivity(day: string, session: string, kind: string, peer: string): void {
		const rows = this.db
			.prepare(`SELECT ts, who, text, line_no FROM lines WHERE day = ? AND session = ? ORDER BY line_no ASC`)
			.all(day, session) as Array<{ ts: string; who: string; text: string; line_no: number }>;
		if (rows.length === 0) return;
		let lastMsg = "";
		let lastMe = "";
		let lastIn = "";
		let lastMeIndex = -1;
		let nIn = 0;
		const isMe = (who: string) => this.selfIds.has(who);
		for (let index = 0; index < rows.length; index++) {
			const row = rows[index]!;
			lastMsg = row.ts;
			if (isMe(row.who)) {
				lastMe = row.ts;
				lastMeIndex = index;
			} else {
				nIn += 1;
				lastIn = row.ts;
			}
		}
		const nInAfterMe = lastMeIndex === -1 ? nIn : rows.slice(lastMeIndex + 1).filter((row) => !isMe(row.who)).length;
		this.db
			.prepare(
				`INSERT INTO activity(day, session, kind, peer, last_msg_ts, last_me_ts, last_in_ts, n_in, n_in_after_me)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(day, session) DO UPDATE SET
				   last_msg_ts=excluded.last_msg_ts, last_me_ts=excluded.last_me_ts,
				   last_in_ts=excluded.last_in_ts, n_in=excluded.n_in, n_in_after_me=excluded.n_in_after_me`,
			)
			.run(day, session, kind, peer, lastMsg || null, lastMe || null, lastIn || null, nIn, nInAfterMe);
	}

	/**
	 * The activity table depends on which sender ids mean "me". Rebuild it when the collector's
	 * account changes, without re-reading the archive files.
	 */
	private ensureSelfIds(): void {
		const key = JSON.stringify([...this.selfIds].sort());
		const stored = this.db.prepare("SELECT value FROM meta WHERE key = 'self_ids'").get() as
			| { value: string }
			| undefined;
		if (stored?.value === key) return;
		const rows = this.db
			.prepare("SELECT day, session, kind, peer, ts, who FROM lines ORDER BY day, session, line_no")
			.all() as Array<{ day: string; session: string; kind: string; peer: string; ts: string; who: string }>;
		type Aggregate = {
			day: string;
			session: string;
			kind: string;
			peer: string;
			lastMsg: string;
			lastMe: string;
			lastIn: string;
			nIn: number;
			inAfter: number;
		};
		this.db.exec("BEGIN");
		try {
			this.db.exec("DELETE FROM activity");
			const insert = this.db.prepare(
				`INSERT INTO activity(day, session, kind, peer, last_msg_ts, last_me_ts, last_in_ts, n_in, n_in_after_me)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			let current = "";
			let aggregate: Aggregate | undefined;
			const flush = () => {
				if (!aggregate) return;
				insert.run(
					aggregate.day,
					aggregate.session,
					aggregate.kind,
					aggregate.peer,
					aggregate.lastMsg || null,
					aggregate.lastMe || null,
					aggregate.lastIn || null,
					aggregate.nIn,
					aggregate.inAfter,
				);
			};
			for (const row of rows) {
				const keyOfRow = `${row.day}\u0000${row.session}`;
				if (keyOfRow !== current) {
					flush();
					current = keyOfRow;
					aggregate = {
						day: row.day,
						session: row.session,
						kind: row.kind,
						peer: row.peer,
						lastMsg: "",
						lastMe: "",
						lastIn: "",
						nIn: 0,
						inAfter: 0,
					};
				}
				if (!aggregate) continue;
				aggregate.lastMsg = row.ts;
				if (this.selfIds.has(row.who)) {
					aggregate.lastMe = row.ts;
					aggregate.inAfter = 0;
				} else {
					aggregate.nIn += 1;
					aggregate.lastIn = row.ts;
					aggregate.inAfter += 1;
				}
			}
			flush();
			this.db
				.prepare(
					"INSERT INTO meta(key, value) VALUES('self_ids', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
				)
				.run(key);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	search(query: string, filters: WechatSearchFilters = {}): WechatHit[] {
		const q = sanitizeFtsQuery(query);
		if (!q) return [];
		const limit = Math.max(1, Math.min(filters.limit ?? 20, 100));
		const where: string[] = ["lines_fts MATCH ?"];
		const params: Array<string | number> = [q];
		if (filters.kind) {
			where.push("lines.kind = ?");
			params.push(filters.kind);
		}
		if (filters.peer) {
			where.push("lines.peer = ?");
			params.push(filters.peer);
		}
		if (filters.session) {
			where.push("lines.session LIKE ?");
			params.push(`%${filters.session}%`);
		}
		if (filters.dayFrom) {
			where.push("lines.day >= ?");
			params.push(filters.dayFrom);
		}
		if (filters.dayTo) {
			where.push("lines.day <= ?");
			params.push(filters.dayTo);
		}
		const rows = this.db
			.prepare(
				`SELECT lines.path, lines.line_no, lines.day, lines.session, lines.kind, lines.peer,
				        lines.ts, lines.who, lines.text, bm25(lines_fts) AS rank,
				        snippet(lines_fts, 0, '[', ']', '…', 12) AS snippet
				 FROM lines_fts
				 JOIN lines ON lines.id = lines_fts.rowid
				 WHERE ${where.join(" AND ")}
				 ORDER BY rank
				 LIMIT ?`,
			)
			.all(...params, limit) as Array<{
			path: string;
			line_no: number;
			day: string;
			session: string;
			kind: "dm" | "group";
			peer: string;
			ts: string;
			who: string;
			text: string;
			rank: number;
			snippet: string;
		}>;
		return rows.map((row) => ({
			path: row.path,
			line_no: row.line_no,
			day: row.day,
			session: row.session,
			kind: row.kind,
			peer: row.peer,
			ts: row.ts,
			who: row.who,
			line: row.snippet || row.text,
			rank: -row.rank,
		}));
	}

	read(path: string, lineNo: number, context = 4): { content: string; path: string; line: number } {
		const text = readFileSync(path, "utf8");
		const all = text.split(/\r?\n/);
		const start = Math.max(0, lineNo - 1 - context);
		const end = Math.min(all.length, lineNo + context);
		return { path, line: lineNo, content: all.slice(start, end).join("\n") };
	}

	sessions(name?: string): WechatSessionInfo[] {
		const rows = this.db
			.prepare(
				`SELECT session, kind, peer, MAX(day) AS last_day FROM files
				 ${name ? "WHERE session LIKE ?" : ""}
				 GROUP BY session ORDER BY last_day DESC LIMIT 200`,
			)
			.all(...(name ? [`%${name}%`] : [])) as Array<{
			session: string;
			kind: "dm" | "group";
			peer: string;
			last_day: string;
		}>;
		return rows.map((row) => ({
			session: row.session,
			kind: row.kind,
			peer: row.peer,
			path: join(this.root, row.kind, row.session, "text"),
		}));
	}

	stats(): { files: number; lines: number; max_day: string | null; as_of: string } {
		const files = this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number };
		const lines = this.db.prepare("SELECT COUNT(*) AS n FROM lines").get() as { n: number };
		const maxDay = this.db.prepare("SELECT MAX(day) AS day FROM files").get() as { day: string | null };
		return { files: files.n, lines: lines.n, max_day: maxDay.day, as_of: new Date().toISOString() };
	}

	/** 日文件在 `mtimeMs` 之后变化的全部行；用文件时间做增量水位，不用不稳定的 lines.id。 */
	linesChangedSince(mtimeMs: number, limit = 400): WechatLineRow[] {
		return this.db
			.prepare(
				`SELECT l.path, l.line_no, l.day, l.session, l.kind, l.peer, l.ts, l.who, l.text
				 FROM lines l JOIN files f ON f.path = l.path
				 WHERE f.mtime_ms >= ?
				 ORDER BY f.mtime_ms DESC, l.day, l.line_no
				 LIMIT ?`,
			)
			.all(mtimeMs, Math.max(1, Math.min(limit, 5000))) as unknown as WechatLineRow[];
	}

	/** 指定本地日期范围内的消息（含首尾），用于晚到文件的兜底。 */
	linesByDayRange(fromDay: string, toDay: string, limit = 400): WechatLineRow[] {
		return this.db
			.prepare(
				`SELECT path, line_no, day, session, kind, peer, ts, who, text
				 FROM lines WHERE day >= ? AND day <= ?
				 ORDER BY day, session, line_no
				 LIMIT ?`,
			)
			.all(fromDay, toDay, Math.max(1, Math.min(limit, 5000))) as unknown as WechatLineRow[];
	}

	/** 每个会话最近 `perSession` 行，供全量基线采样。 */
	recentLinesPerSession(sessions: readonly string[], perSession = 12): WechatLineRow[] {
		const names = [...new Set(sessions)].filter(Boolean);
		if (names.length === 0) return [];
		const placeholders = names.map(() => "?").join(", ");
		return this.db
			.prepare(
				`WITH ranked AS (
					SELECT path, line_no, day, session, kind, peer, ts, who, text,
						ROW_NUMBER() OVER (PARTITION BY session ORDER BY day DESC, line_no DESC) AS rn
					FROM lines WHERE session IN (${placeholders})
				 )
				 SELECT path, line_no, day, session, kind, peer, ts, who, text
				 FROM ranked WHERE rn <= ?
				 ORDER BY day, session, line_no`,
			)
			.all(...names, Math.max(1, Math.min(perSession, 200))) as unknown as WechatLineRow[];
	}

	/** 近 `sinceDay` 天每个会话的汇总（消息量、最后收发时间）。 */
	sessionDigest(sinceDay: string, limit = 500): WechatSessionDigest[] {
		return this.db
			.prepare(
				`SELECT session, kind, peer,
					MIN(day) AS first_day, MAX(day) AS last_day,
					COALESCE(SUM(n_in), 0) AS n_in,
					COALESCE(SUM(n_in_after_me), 0) AS n_in_after_me,
					MAX(last_msg_ts) AS last_msg_ts
				 FROM activity WHERE day >= ?
				 GROUP BY session, kind, peer
				 ORDER BY last_msg_ts DESC
				 LIMIT ?`,
			)
			.all(sinceDay, Math.max(1, Math.min(limit, 5000))) as unknown as WechatSessionDigest[];
	}

	latestDay(): string | null {
		const row = this.db.prepare("SELECT MAX(day) AS day FROM files").get() as { day: string | null } | undefined;
		return row?.day ?? null;
	}

	maxFileMtimeMs(): number | null {
		const row = this.db.prepare("SELECT MAX(mtime_ms) AS mtime FROM files").get() as
			| { mtime: number | null }
			| undefined;
		return row?.mtime ?? null;
	}

	/** Latest incoming (not from me) message in a session after the given ISO timestamp. */
	latestIncomingAfter(session: string, afterIso: string): { ts: string; who: string; text: string } | undefined {
		if (!session || !Number.isFinite(Date.parse(afterIso))) return undefined;
		const rows = this.db
			.prepare(
				"SELECT ts, who, text FROM lines WHERE session = ? AND ts > ? ORDER BY ts DESC, line_no DESC LIMIT 200",
			)
			.all(session, afterIso) as Array<{ ts: string; who: string; text: string }>;
		for (const row of rows) {
			const who = row.who.trim();
			if (!who || who === "图片OCR" || this.selfIds.has(who)) continue;
			return { ts: row.ts, who, text: row.text };
		}
		return undefined;
	}

	/** Latest message sent by me in a session after the given ISO timestamp. */
	latestSelfMessageAfter(session: string, afterIso: string): string | undefined {
		const afterMs = Date.parse(afterIso);
		if (!Number.isFinite(afterMs)) return undefined;
		const rows = this.db
			.prepare("SELECT ts, who FROM lines WHERE session = ? AND ts > ? ORDER BY ts DESC LIMIT 200")
			.all(session, afterIso) as Array<{ ts: string; who: string }>;
		for (const row of rows) {
			const ts = Date.parse(row.ts);
			if (this.selfIds.has(row.who) && Number.isFinite(ts) && ts > afterMs) return row.ts;
		}
		return undefined;
	}

	/** since 之后有新消息、且最后一条是对方发的会话。 */
	recent(since: string, kind?: "dm" | "group", limit = 50): WechatSessionInfo[] {
		const sinceIso = Number.isFinite(new Date(since).getTime()) ? new Date(since).toISOString() : since;
		const rows = this.db
			.prepare(
				`SELECT a.session, a.kind, a.peer, a.last_msg_ts, a.last_me_ts, a.last_in_ts, a.n_in_after_me, a.day
				 FROM activity a
				 JOIN (
				   SELECT session, MAX(day) AS day FROM activity GROUP BY session
				 ) latest ON latest.session = a.session AND latest.day = a.day
				 WHERE a.last_msg_ts >= ? ${kind ? "AND a.kind = ?" : ""}
				 ORDER BY a.last_msg_ts DESC LIMIT ?`,
			)
			.all(...([sinceIso, ...(kind ? [kind] : []), limit] as Array<string | number>)) as Array<{
			session: string;
			kind: "dm" | "group";
			peer: string;
			last_msg_ts: string;
			last_me_ts: string | null;
			last_in_ts: string | null;
			n_in_after_me: number;
			day: string;
		}>;
		const out: WechatSessionInfo[] = [];
		for (const row of rows) {
			const waiting = row.last_in_ts !== null && (row.last_me_ts === null || row.last_in_ts > row.last_me_ts);
			if (!waiting) continue;
			const lastLine = this.db
				.prepare(
					`SELECT text, who, ts FROM lines WHERE session = ? AND day = ? AND ts = ? ORDER BY line_no DESC LIMIT 1`,
				)
				.get(row.session, row.day, row.last_in_ts) as { text: string; who: string; ts: string } | undefined;
			const threadRows = this.db
				.prepare(
					`SELECT ts, who, text FROM lines WHERE session = ? AND ts <= ?
					 ORDER BY ts DESC, line_no DESC LIMIT 20`,
				)
				.all(row.session, row.last_in_ts) as Array<{ ts: string; who: string; text: string }>;
			out.push({
				session: row.session,
				kind: row.kind,
				peer: row.peer,
				path: join(this.root, row.kind, row.session, "text"),
				lastMessageAt: row.last_msg_ts,
				lastMeAt: row.last_me_ts ?? undefined,
				lastIncomingAt: row.last_in_ts ?? undefined,
				lastIncoming: lastLine ? `${lastLine.who}: ${lastLine.text}` : undefined,
				lastSender: lastLine?.who,
				lastText: lastLine?.text,
				thread: threadRows.reverse(),
				incomingSinceMe: row.n_in_after_me,
			});
		}
		return out;
	}
}
