import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chunkIdOf, chunkText, DEFAULT_CHUNK, type TextChunk } from "./chunk.ts";
import { cosineSimilarity } from "./embedding.ts";
import type { KbSearchHit } from "./types.ts";

/**
 * SQLite FTS5 + 块级向量表。
 * 向量不另装 LanceDB：同库 `chunks_vec`，无 embedding 配置时表为空，零额外依赖。
 * FTS 仍是文档级（path），向量按 chunk 存；命中统一带 char/line 坐标。
 */
export interface KbChunkRow {
	chunkId: string;
	path: string;
	rootId: string;
	title: string;
	seq: number;
	charStart: number;
	charEnd: number;
	lineStart: number;
	lineEnd: number;
	text: string;
	/** chunksByIds 联表带回 */
	mtimeMs?: number;
}

export class KbFtsStore {
	readonly indexPath: string;
	readonly db: DatabaseSync;

	constructor(indexPath: string) {
		this.indexPath = indexPath;
		mkdirSync(dirname(indexPath), { recursive: true });
		this.db = new DatabaseSync(indexPath);
		this.db.exec("PRAGMA busy_timeout = 5000;");
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA synchronous = NORMAL;");
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS docs (
				path TEXT PRIMARY KEY NOT NULL,
				root_id TEXT NOT NULL,
				mtime_ms REAL NOT NULL,
				hash TEXT NOT NULL,
				title TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS docs_root_id ON docs(root_id);
		`);
		const existing = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='docs_fts'").get() as
			| { name: string }
			| undefined;
		if (!existing) {
			this.createFtsTable();
		} else {
			const columns = this.db.prepare("PRAGMA table_info(docs_fts)").all() as Array<{ name: string }>;
			if (!columns.some((column) => column.name === "body_q")) this.rebuildFtsWithCjk();
		}
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS chunks (
				chunk_id TEXT NOT NULL,
				path TEXT NOT NULL,
				root_id TEXT NOT NULL,
				title TEXT NOT NULL,
				seq INTEGER NOT NULL,
				char_start INTEGER NOT NULL,
				char_end INTEGER NOT NULL,
				line_start INTEGER NOT NULL,
				line_end INTEGER NOT NULL,
				text TEXT NOT NULL,
				PRIMARY KEY(path, seq)
			);
			CREATE INDEX IF NOT EXISTS chunks_chunk_id ON chunks(chunk_id);
			CREATE TABLE IF NOT EXISTS chunks_vec (
				chunk_id TEXT PRIMARY KEY NOT NULL,
				dims INTEGER NOT NULL,
				embedding BLOB NOT NULL
			);
			DROP TABLE IF EXISTS docs_vec;
		`);
	}

	private createFtsTable(): void {
		this.db.exec(`
			CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
				path UNINDEXED,
				title,
				body,
				body_q,
				tokenize = 'unicode61 remove_diacritics 2'
			);
		`);
	}

	/** 旧库没有 body_q：保留原行，重建 FTS 并补 CJK 展开列。 */
	private rebuildFtsWithCjk(): void {
		const rows = this.db.prepare("SELECT path, title, body FROM docs_fts").all() as Array<{
			path: string;
			title: string;
			body: string;
		}>;
		this.db.exec("BEGIN");
		try {
			this.db.exec("DROP TABLE docs_fts");
			this.createFtsTable();
			const insert = this.db.prepare("INSERT INTO docs_fts(path, title, body, body_q) VALUES (?, ?, ?, ?)");
			for (const row of rows) {
				insert.run(row.path, row.title, row.body, cjkExpandText(`${row.title} ${row.body}`));
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/** Reclaim planner stats after a bulk ingest; cheap and safe to call often. */
	optimize(): void {
		try {
			this.db.exec("PRAGMA optimize;");
		} catch {
			// Best effort; a closed/busy DB should not fail the ingest.
		}
	}

	close(): void {
		this.db.close();
	}

	upsert(
		doc: { path: string; rootId: string; mtimeMs: number; hash: string; title: string; body: string },
		chunks: TextChunk[] = chunkText(doc.body, DEFAULT_CHUNK),
	): void {
		this.db.exec("BEGIN");
		try {
			this.db.prepare("DELETE FROM docs_fts WHERE path = ?").run(doc.path);
			this.db.prepare("DELETE FROM chunks WHERE path = ?").run(doc.path);
			this.db
				.prepare(
					`INSERT INTO docs(path, root_id, mtime_ms, hash, title)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(path) DO UPDATE SET
					   root_id=excluded.root_id,
					   mtime_ms=excluded.mtime_ms,
					   hash=excluded.hash,
					   title=excluded.title`,
				)
				.run(doc.path, doc.rootId, doc.mtimeMs, doc.hash, doc.title);
			this.db
				.prepare("INSERT INTO docs_fts(path, title, body, body_q) VALUES (?, ?, ?, ?)")
				.run(doc.path, doc.title, doc.body, cjkExpandText(`${doc.title} ${doc.body}`));
			const insert = this.db.prepare(
				`INSERT INTO chunks(chunk_id, path, root_id, title, seq, char_start, char_end, line_start, line_end, text)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			for (const chunk of chunks) {
				insert.run(
					chunkIdOf(chunk.text),
					doc.path,
					doc.rootId,
					doc.title,
					chunk.seq,
					chunk.charStart,
					chunk.charEnd,
					chunk.lineStart,
					chunk.lineEnd,
					chunk.text,
				);
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/** 写入/覆盖 Float32 块向量 */
	upsertChunkVector(chunkId: string, embedding: number[]): void {
		const buf = float32ToBuffer(embedding);
		this.db
			.prepare(
				`INSERT INTO chunks_vec(chunk_id, dims, embedding) VALUES (?, ?, ?)
				 ON CONFLICT(chunk_id) DO UPDATE SET dims=excluded.dims, embedding=excluded.embedding`,
			)
			.run(chunkId, embedding.length, buf);
	}

	vectorCount(): number {
		const row = this.db.prepare("SELECT COUNT(*) AS n FROM chunks_vec").get() as { n: number };
		return row.n;
	}

	listChunks(path: string): KbChunkRow[] {
		return this.db
			.prepare(
				`SELECT chunk_id AS chunkId, path, root_id AS rootId, title, seq,
				        char_start AS charStart, char_end AS charEnd,
				        line_start AS lineStart, line_end AS lineEnd, text
				 FROM chunks WHERE path = ? ORDER BY seq`,
			)
			.all(path) as unknown as KbChunkRow[];
	}

	chunksByIds(ids: readonly string[]): KbChunkRow[] {
		if (ids.length === 0) return [];
		const placeholders = ids.map(() => "?").join(",");
		return this.db
			.prepare(
				`SELECT c.chunk_id AS chunkId, c.path AS path, c.root_id AS rootId, c.title AS title, c.seq AS seq,
				        c.char_start AS charStart, c.char_end AS charEnd,
				        c.line_start AS lineStart, c.line_end AS lineEnd, c.text AS text,
				        d.mtime_ms AS mtimeMs
				 FROM chunks c JOIN docs d ON d.path = c.path
				 WHERE c.chunk_id IN (${placeholders})`,
			)
			.all(...ids) as unknown as KbChunkRow[];
	}

	/** 该文档是否有块还没有向量（仅 sqlite 后端；LanceDB 由 ingest 对比 chunk_id）。 */
	hasMissingChunkVectors(path: string): boolean {
		const row = this.db
			.prepare(
				`SELECT 1 AS ok FROM chunks c
				 WHERE c.path = ?
				   AND NOT EXISTS (SELECT 1 FROM chunks_vec v WHERE v.chunk_id = c.chunk_id)
				 LIMIT 1`,
			)
			.get(path) as { ok: number } | undefined;
		return row !== undefined;
	}

	getMeta(path: string): { mtimeMs: number; hash: string; rootId: string } | undefined {
		const row = this.db
			.prepare("SELECT mtime_ms AS mtimeMs, hash, root_id AS rootId FROM docs WHERE path = ?")
			.get(path) as { mtimeMs: number; hash: string; rootId: string } | undefined;
		return row;
	}

	remove(path: string): void {
		this.db.exec("BEGIN");
		try {
			const ids = (
				this.db.prepare("SELECT chunk_id AS chunkId FROM chunks WHERE path = ?").all(path) as Array<{
					chunkId: string;
				}>
			).map((row) => row.chunkId);
			this.db.prepare("DELETE FROM chunks WHERE path = ?").run(path);
			this.db.prepare("DELETE FROM docs_fts WHERE path = ?").run(path);
			this.db.prepare("DELETE FROM docs WHERE path = ?").run(path);
			const cleanup = this.db.prepare(
				"DELETE FROM chunks_vec WHERE chunk_id = ? AND NOT EXISTS (SELECT 1 FROM chunks WHERE chunk_id = ?)",
			);
			for (const id of ids) cleanup.run(id, id);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	removeRoot(rootId: string): number {
		const row = this.db.prepare("SELECT COUNT(*) AS n FROM docs WHERE root_id = ?").get(rootId) as { n: number };
		this.db.exec("BEGIN");
		try {
			// 大根（几万文档）逐条 remove 会非常慢；按 root 批量删块、FTS、docs 和向量。
			this.db
				.prepare("DELETE FROM chunks_vec WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE root_id = ?)")
				.run(rootId);
			this.db.prepare("DELETE FROM chunks WHERE root_id = ?").run(rootId);
			this.db.prepare("DELETE FROM docs_fts WHERE path IN (SELECT path FROM docs WHERE root_id = ?)").run(rootId);
			this.db.prepare("DELETE FROM docs WHERE root_id = ?").run(rootId);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		return row.n;
	}

	listPaths(rootId?: string): string[] {
		if (rootId) {
			return (this.db.prepare("SELECT path FROM docs WHERE root_id = ?").all(rootId) as Array<{ path: string }>).map(
				(r) => r.path,
			);
		}
		return (this.db.prepare("SELECT path FROM docs").all() as Array<{ path: string }>).map((r) => r.path);
	}

	count(rootId?: string): number {
		if (rootId) {
			const row = this.db.prepare("SELECT COUNT(*) AS n FROM docs WHERE root_id = ?").get(rootId) as { n: number };
			return row.n;
		}
		const row = this.db.prepare("SELECT COUNT(*) AS n FROM docs").get() as { n: number };
		return row.n;
	}

	/** 块总数；和向量数一起给出索引覆盖率，避免把 docs 与 chunk 数直接比较。 */
	countChunks(rootIds?: readonly string[]): number {
		if (rootIds && rootIds.length > 0) {
			const placeholders = rootIds.map(() => "?").join(",");
			const row = this.db
				.prepare(`SELECT COUNT(*) AS n FROM chunks WHERE root_id IN (${placeholders})`)
				.get(...rootIds) as { n: number };
			return row.n;
		}
		const row = this.db.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number };
		return row.n;
	}

	listRootIds(): string[] {
		return (this.db.prepare("SELECT DISTINCT root_id AS rootId FROM docs").all() as Array<{ rootId: string }>).map(
			(row) => row.rootId,
		);
	}

	/** 所有块 id/path/root；后台补向量时一次取出，避免逐文档查询。 */
	allChunks(): Array<{ chunkId: string; path: string; rootId: string }> {
		return this.db
			.prepare("SELECT chunk_id AS chunkId, path, root_id AS rootId FROM chunks")
			.all() as unknown as Array<{ chunkId: string; path: string; rootId: string }>;
	}

	/** SQLite 后端的已有向量块 id；LanceDB 后端用 allChunkIds()。 */
	vectorChunkIds(): Set<string> {
		const rows = this.db.prepare("SELECT chunk_id AS chunkId FROM chunks_vec").all() as Array<{ chunkId: string }>;
		return new Set(rows.map((row) => row.chunkId));
	}

	search(query: string, limit = 8): KbSearchHit[] {
		const q = sanitizeFtsQuery(query);
		if (!q) return [];
		const capped = Math.max(1, Math.min(limit, 50));
		const rows = this.db
			.prepare(
				`SELECT
					docs.path AS path,
					docs.root_id AS rootId,
					docs.title AS title,
					docs.mtime_ms AS mtimeMs,
					snippet(docs_fts, 2, '[', ']', '…', 12) AS snippet,
					bm25(docs_fts) AS score
				 FROM docs_fts
				 JOIN docs ON docs.path = docs_fts.path
				 WHERE docs_fts MATCH ?
				 ORDER BY score
				 LIMIT ?`,
			)
			.all(q, capped) as Array<{
			path: string;
			rootId: string;
			title: string;
			mtimeMs: number;
			snippet: string;
			score: number;
		}>;
		return rows.map((row) => ({
			path: row.path,
			rootId: row.rootId,
			title: row.title,
			snippet: row.snippet,
			score: -row.score,
			mtimeMs: row.mtimeMs,
			source: "fts" as const,
		}));
	}

	/**
	 * 暴力余弦（P1 规模足够；上万块可再迁 ANN）。
	 * queryVec 应已 L2 normalize；同一文档只保留最高分块。
	 */
	searchVector(queryVec: number[], limit = 8): KbSearchHit[] {
		const rows = this.db
			.prepare(
				`SELECT c.chunk_id AS chunkId, c.path AS path, c.root_id AS rootId, c.title AS title,
				        c.seq AS seq, c.char_start AS charStart, c.char_end AS charEnd,
				        c.line_start AS lineStart, c.line_end AS lineEnd, c.text AS text,
				        d.mtime_ms AS mtimeMs, v.embedding AS embedding
				 FROM chunks_vec v
				 JOIN chunks c ON c.chunk_id = v.chunk_id
				 JOIN docs d ON d.path = c.path`,
			)
			.all() as unknown as Array<KbChunkRow & { mtimeMs: number; embedding: Uint8Array }>;

		const best = new Map<string, KbSearchHit>();
		for (const row of rows) {
			const vec = bufferToFloat32(row.embedding);
			if (vec.length === 0) continue;
			const score = cosineSimilarity(queryVec, vec);
			const hit = chunkHit(row, score, row.mtimeMs);
			const existing = best.get(hit.path);
			if (!existing || hit.score > existing.score) best.set(hit.path, hit);
		}
		const scored = [...best.values()].sort((a, b) => b.score - a.score);
		return scored.slice(0, Math.max(1, Math.min(limit, 50)));
	}

	getBody(path: string): string | undefined {
		const row = this.db.prepare("SELECT body FROM docs_fts WHERE path = ?").get(path) as { body: string } | undefined;
		return row?.body;
	}

	/** 取 body 供 embed；没有则 undefined */
}

/** 块命中转统一的 KbSearchHit（带召回坐标）。 */
export function chunkHit(row: KbChunkRow, score: number, mtimeMs?: number): KbSearchHit {
	return {
		path: row.path,
		rootId: row.rootId,
		title: row.title,
		snippet: row.text.length > 200 ? `${row.text.slice(0, 200)}…` : row.text,
		score,
		mtimeMs,
		source: "vector",
		chunkId: row.chunkId,
		charStart: row.charStart,
		charEnd: row.charEnd,
		lineStart: row.lineStart,
		lineEnd: row.lineEnd,
	};
}

const CJK_RE = /[㐀-䶿一-鿿豈-﫿]/;
const CJK_CHARS = /[㐀-䶿一-鿿豈-﫿]/g;

/** 每个 CJK 字符两侧插空格，让 unicode61 以单字为 token，从而支持中文子串。 */
export function cjkExpandText(text: string): string {
	return text
		.replace(CJK_CHARS, (char) => ` ${char} `)
		.replace(/\s+/g, " ")
		.trim();
}

const HAS_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const SAFE_WORD_TOKEN_RE = /^[\p{L}\p{N}_]+$/u;
const SAFE_PREFIX_TOKEN_RE = /^[\p{L}\p{N}_]+\*$/u;
const FTS_OPERATOR_RE = /^(?:AND|OR|NOT)$/;

function quoteFtsPhrase(value: string): string {
	const inner = value
		.replace(/"/g, " ")
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return inner ? `"${inner}"` : "";
}

/**
 * 构造 FTS5 查询：普通词原样；含 CJK 的词展开成短语；含点号、连字符、括号等特殊字符的词
 * 转成带引号的短语，避免被 FTS5 解析成列名/运算符而语法报错。多词之间保持隐式 AND。
 */
export function sanitizeFtsQuery(raw: string): string {
	const rawTokens = raw
		.replace(/["']/g, " ")
		.split(/\s+/)
		.map((token) => token.trim())
		.filter((token) => token.length > 0 && HAS_WORD_CHAR_RE.test(token));
	if (rawTokens.length === 0) return "";
	const mapped = rawTokens
		.map((token) => {
			if (CJK_RE.test(token)) {
				const expanded = cjkExpandText(token);
				return expanded ? quoteFtsPhrase(expanded) : "";
			}
			if (SAFE_WORD_TOKEN_RE.test(token) || SAFE_PREFIX_TOKEN_RE.test(token)) return token;
			return quoteFtsPhrase(token);
		})
		.filter(Boolean);
	// FTS5 operators are only valid between terms; drop leading/trailing/adjacent operators.
	const tokens: string[] = [];
	for (let index = 0; index < mapped.length; index += 1) {
		const token = mapped[index]!;
		if (!FTS_OPERATOR_RE.test(token)) {
			tokens.push(token);
			continue;
		}
		const previous = tokens.at(-1);
		if (!previous || FTS_OPERATOR_RE.test(previous)) continue;
		const hasNextTerm = mapped.slice(index + 1).some((entry) => !FTS_OPERATOR_RE.test(entry));
		if (hasNextTerm) tokens.push(token);
	}
	return tokens.join(" ");
}

export interface HybridMergeOptions {
	weights?: { fts?: number; vector?: number };
	now?: number;
	recencyBoost?: number;
	focusBoost?: number;
	focusPaths?: string[];
}

const DEFAULT_WEIGHTS = { fts: 0.3, vector: 0.55 };

function normalizeChannel(hits: KbSearchHit[]): Map<string, { hit: KbSearchHit; norm: number }> {
	const map = new Map<string, { hit: KbSearchHit; norm: number }>();
	if (hits.length === 0) return map;
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const hit of hits) {
		min = Math.min(min, hit.score);
		max = Math.max(max, hit.score);
	}
	const span = max - min;
	for (const hit of hits) {
		const norm = span > 0 ? (hit.score - min) / span : 1;
		const existing = map.get(hit.path);
		if (existing) {
			existing.norm = Math.max(existing.norm, norm);
			if (!existing.hit.snippet && hit.snippet) existing.hit = { ...existing.hit, snippet: hit.snippet };
		} else {
			map.set(hit.path, { hit, norm });
		}
	}
	return map;
}

/** 通道归一化 + 权重 + recency + focus 的 hybrid 合并；默认值与 spc 对齐。 */
export function mergeSearchHits(
	ftsHits: KbSearchHit[],
	vectorHits: KbSearchHit[],
	limit: number,
	options: HybridMergeOptions = {},
): KbSearchHit[] {
	const weights = { ...DEFAULT_WEIGHTS, ...options.weights };
	const now = options.now ?? Date.now();
	const recencyBoost = options.recencyBoost ?? 0.15;
	const focusBoost = options.focusBoost ?? 1.35;
	const focusPaths = options.focusPaths ?? [];
	const fts = normalizeChannel(ftsHits);
	const vectors = normalizeChannel(vectorHits);
	const acc = new Map<string, { hit: KbSearchHit; score: number; channels: Set<"fts" | "vector"> }>();
	const add = (hit: KbSearchHit, norm: number, channel: "fts" | "vector", weight: number) => {
		const entry = acc.get(hit.path) ?? { hit: { ...hit }, score: 0, channels: new Set<"fts" | "vector">() };
		entry.score += norm * weight;
		entry.channels.add(channel);
		if (channel === "fts" && hit.snippet) entry.hit.snippet = hit.snippet;
		if (hit.mtimeMs !== undefined) entry.hit.mtimeMs = hit.mtimeMs;
		// FTS 是文档级、没有坐标；向量块的坐标要保留下来供回读。
		if (hit.chunkId) {
			entry.hit.chunkId = hit.chunkId;
			entry.hit.charStart = hit.charStart;
			entry.hit.charEnd = hit.charEnd;
			entry.hit.lineStart = hit.lineStart;
			entry.hit.lineEnd = hit.lineEnd;
		}
		acc.set(hit.path, entry);
	};
	for (const { hit, norm } of fts.values()) add(hit, norm, "fts", weights.fts);
	for (const { hit, norm } of vectors.values()) add(hit, norm, "vector", weights.vector);

	const merged: KbSearchHit[] = [];
	for (const entry of acc.values()) {
		let score = entry.score;
		if (entry.hit.mtimeMs !== undefined && recencyBoost > 0) {
			const days = Math.max(0, (now - entry.hit.mtimeMs) / 86_400_000);
			score += recencyBoost * Math.exp(-days / 90);
		}
		if (focusPaths.length > 0 && focusPaths.some((focus) => entry.hit.path.includes(focus))) {
			score *= focusBoost;
		}
		const channels = [...entry.channels];
		merged.push({
			...entry.hit,
			score,
			source: channels.length > 1 ? "both" : channels[0] === "fts" ? "fts" : "vector",
		});
	}
	merged.sort((a, b) => b.score - a.score);
	return merged.slice(0, Math.max(1, Math.min(limit, 50)));
}

function float32ToBuffer(vec: number[]): Buffer {
	const buf = Buffer.alloc(vec.length * 4);
	for (let i = 0; i < vec.length; i++) buf.writeFloatLE(vec[i]!, i * 4);
	return buf;
}

function bufferToFloat32(buf: Uint8Array): number[] {
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	const n = Math.floor(buf.byteLength / 4);
	const out = new Array<number>(n);
	for (let i = 0; i < n; i++) out[i] = view.getFloat32(i * 4, true);
	return out;
}
