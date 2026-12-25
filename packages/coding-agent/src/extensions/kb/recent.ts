/**
 * Read-only view of "what changed lately" in the native KB index.
 *
 * The assistant uses this to track every configured root (notes, and archive slots such as
 * wechat/email) without depending on spc. Only the index is read; nothing is ingested or synced.
 */

import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { loadKbConfig } from "./config.ts";
import { getKbIndexPath } from "./paths.ts";
import type { KbRoot } from "./types.ts";

export interface KbRecentDoc {
	path: string;
	rootId: string;
	title: string;
	mtimeMs: number;
	/** First chunk excerpt when the caller asked for snippets. */
	snippet?: string;
}

export interface KbRecentResult {
	docs: KbRecentDoc[];
	/** Rows matching since, before the limit. */
	count: number;
	truncated: boolean;
	roots: KbRoot[];
	indexMtimeMs: number | null;
	/** `no_roots` (nothing configured), `no_index`, `index_error`, or null when readable. */
	reason: string | null;
}

/**
 * Docs whose file mtime is at or after `sinceMs`, newest first.
 * An unreadable index reports a reason instead of throwing: the caller degrades, it does not crash.
 */
export function kbRecentDocs(
	agentDir: string,
	sinceMs: number,
	limit: number,
	options: { snippetChars?: number; excludeRootIds?: string[] } = {},
): KbRecentResult {
	const roots = loadKbConfig(agentDir).roots;
	if (roots.length === 0) {
		return { docs: [], count: 0, truncated: false, roots, indexMtimeMs: null, reason: "no_roots" };
	}
	const indexPath = getKbIndexPath(agentDir);
	if (!existsSync(indexPath)) {
		return { docs: [], count: 0, truncated: false, roots, indexMtimeMs: null, reason: "no_index" };
	}
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(indexPath, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 5000;");
		const excluded = new Set(options.excludeRootIds ?? []);
		const head = db.prepare("SELECT COUNT(*) AS n FROM docs WHERE mtime_ms >= ?").get(sinceMs) as
			| { n: number }
			| undefined;
		const rows = (
			db
				.prepare(
					`SELECT path, root_id AS rootId, mtime_ms AS mtimeMs, title
					 FROM docs WHERE mtime_ms >= ?
					 ORDER BY mtime_ms DESC
					 LIMIT ?`,
				)
				.all(sinceMs, limit) as unknown as KbRecentDoc[]
		).filter((row) => !excluded.has(row.rootId));
		const snippetChars = options.snippetChars ?? 0;
		if (snippetChars > 0 && rows.length > 0) {
			let query: ReturnType<DatabaseSync["prepare"]> | undefined;
			try {
				query = db.prepare("SELECT text FROM chunks WHERE path = ? AND seq = 0");
			} catch {
				// Older or partial indexes may not have a chunks table; snippets are optional.
				query = undefined;
			}
			if (query) {
				for (const row of rows) {
					try {
						const chunk = query.get(row.path) as { text: string } | undefined;
						if (chunk?.text) row.snippet = chunk.text.slice(0, snippetChars);
					} catch {
						// A missing chunk is fine; the candidate still carries its title/path.
					}
				}
			}
		}
		const count = head?.n ?? rows.length;
		return {
			docs: rows,
			count,
			truncated: count > rows.length,
			roots,
			indexMtimeMs: statSync(indexPath).mtimeMs,
			reason: null,
		};
	} catch {
		return { docs: [], count: 0, truncated: false, roots, indexMtimeMs: null, reason: "index_error" };
	} finally {
		db?.close();
	}
}

export interface KbBaselineDoc extends KbRecentDoc {
	snippet: string;
}

export interface KbBaselineOptions {
	/** Defaults to the configured global roots. */
	roots?: KbRoot[];
	recentPerRoot?: number;
	samplePerRoot?: number;
	snippetChars?: number;
	excludeRootIds?: string[];
}

/**
 * 全量画像用的知识抽样：每个 root 取最近 N 篇 + 按时间均匀分布的 M 篇，附首块摘要。
 * 只读索引，失败返回 reason 而不是抛错。
 */
export function kbBaselineDocs(
	agentDir: string,
	options: KbBaselineOptions = {},
): { docs: KbBaselineDoc[]; roots: KbRoot[]; reason: string | null } {
	const configured = options.roots ?? loadKbConfig(agentDir).roots;
	const excluded = new Set(options.excludeRootIds ?? []);
	const roots = configured.filter((root) => !excluded.has(root.id));
	if (roots.length === 0) return { docs: [], roots, reason: "no_roots" };
	const indexPath = getKbIndexPath(agentDir);
	if (!existsSync(indexPath)) return { docs: [], roots, reason: "no_index" };
	const recent = Math.max(0, options.recentPerRoot ?? 10);
	const sample = Math.max(0, options.samplePerRoot ?? 10);
	const snippetChars = Math.max(0, options.snippetChars ?? 300);
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(indexPath, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 5000;");
		const countQuery = db.prepare("SELECT COUNT(*) AS n FROM docs WHERE root_id = ?");
		const recentQuery = db.prepare(
			`SELECT path, root_id AS rootId, mtime_ms AS mtimeMs, title
			 FROM docs WHERE root_id = ? ORDER BY mtime_ms DESC LIMIT ?`,
		);
		const sampleQuery = db.prepare(
			`SELECT path, root_id AS rootId, mtime_ms AS mtimeMs, title
			 FROM docs WHERE root_id = ? ORDER BY mtime_ms ASC LIMIT 1 OFFSET ?`,
		);
		const snippetQuery = db.prepare("SELECT text FROM chunks WHERE path = ? AND seq = 0");
		const docs: KbBaselineDoc[] = [];
		const seen = new Set<string>();
		const add = (row: KbRecentDoc) => {
			if (seen.has(row.path)) return;
			seen.add(row.path);
			const chunk = snippetQuery.get(row.path) as { text: string } | undefined;
			docs.push({ ...row, snippet: (chunk?.text ?? "").slice(0, snippetChars) });
		};
		for (const root of roots) {
			const total = (countQuery.get(root.id) as { n: number } | undefined)?.n ?? 0;
			for (const row of recentQuery.all(root.id, recent) as unknown as KbRecentDoc[]) add(row);
			const wanted = Math.min(sample, Math.max(0, total - recent));
			for (let index = 0; index < wanted; index += 1) {
				const offset = wanted <= 1 ? 0 : Math.round((index * (total - 1)) / (wanted - 1));
				const row = sampleQuery.get(root.id, offset) as KbRecentDoc | undefined;
				if (row) add(row);
			}
		}
		return { docs, roots, reason: null };
	} catch {
		return { docs: [], roots, reason: "index_error" };
	} finally {
		db?.close();
	}
}
