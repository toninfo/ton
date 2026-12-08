/**
 * LanceDB 块级向量库（ANN）。有 embedding 时写入；检索只返回 chunk_id + 分数，
 * 由 sqlite 的 chunks 表补正文/坐标（同时过滤已删除文档留下的孤儿向量）。
 */

import { mkdirSync } from "node:fs";
import { type Connection, connect, type Table } from "@lancedb/lancedb";
import { getKbLanceDir } from "./paths.ts";

const TABLE = "kb_chunks";
const LEGACY_TABLE = "kb_docs";

export interface LanceChunkRow {
	chunk_id: string;
	path: string;
	root_id: string;
	title: string;
	vector: number[];
}

export interface LanceChunkScore {
	chunkId: string;
	score: number;
}

/**
 * 打开 LanceDB 目录；首条 upsert 时按向量维度建表。
 * 原生包缺失时 open 抛错，由调用方降级 sqlite chunks_vec。
 */
export class KbLanceStore {
	readonly dir: string;
	private readonly db: Connection;
	private table: Table | undefined;

	private constructor(dir: string, db: Connection) {
		this.dir = dir;
		this.db = db;
	}

	static async open(agentDir: string): Promise<KbLanceStore> {
		const dir = getKbLanceDir(agentDir);
		mkdirSync(dir, { recursive: true });
		const db = await connect(dir);
		const store = new KbLanceStore(dir, db);
		// 文档级向量（kb_docs）已被块级（kb_chunks）取代：旧表是派生数据，直接丢弃。
		try {
			await db.dropTable(LEGACY_TABLE);
		} catch {
			/* 不存在 */
		}
		try {
			store.table = await db.openTable(TABLE);
		} catch {
			store.table = undefined;
		}
		return store;
	}

	private async ensureTable(dims: number): Promise<Table> {
		if (this.table) return this.table;
		this.table = await this.db.createTable(TABLE, [
			{
				chunk_id: "__ton_kb_schema__",
				path: "__",
				root_id: "__",
				title: "",
				vector: new Array(dims).fill(0),
			},
		]);
		await this.table.delete(`chunk_id = '__ton_kb_schema__'`);
		return this.table;
	}

	async count(): Promise<number> {
		if (!this.table) return 0;
		return this.table.countRows();
	}

	/** 全部已有向量的 chunk_id；reindex 时一次读出，避免每个文档查一次 LanceDB。 */
	async allChunkIds(): Promise<Set<string>> {
		if (!this.table) return new Set();
		const rows = await this.table.query().select(["chunk_id"]).toArray();
		return new Set(rows.map((row) => (row as { chunk_id?: string }).chunk_id ?? "").filter(Boolean));
	}

	/** 该文档已有向量的 chunk_id（用于判断哪些块还要 embed）。 */
	async chunkIds(path: string): Promise<Set<string>> {
		if (!this.table) return new Set();
		const rows = await this.table.query().where(eqPath(path)).select(["chunk_id"]).toArray();
		return new Set(rows.map((row) => (row as { chunk_id?: string }).chunk_id ?? "").filter(Boolean));
	}

	async upsertChunk(row: LanceChunkRow): Promise<void> {
		const table = await this.ensureTable(row.vector.length);
		await table.delete(eqChunk(row.chunk_id));
		await table.add([
			{
				chunk_id: row.chunk_id,
				path: row.path,
				root_id: row.root_id,
				title: row.title,
				vector: row.vector,
			},
		]);
	}

	/** 批量写入新块；这些块刚由 needsVectors 判定为缺失，不需要先删。 */
	async addChunks(rows: LanceChunkRow[]): Promise<void> {
		if (rows.length === 0) return;
		const table = await this.ensureTable(rows[0]!.vector.length);
		await table.add(
			rows.map((row) => ({
				chunk_id: row.chunk_id,
				path: row.path,
				root_id: row.root_id,
				title: row.title,
				vector: row.vector,
			})),
		);
	}

	async removePath(path: string): Promise<void> {
		if (!this.table) return;
		await this.table.delete(eqPath(path));
	}

	async removeRoot(rootId: string): Promise<number> {
		if (!this.table) return 0;
		const before = await this.count();
		await this.table.delete(`root_id = '${escapeSql(rootId)}'`);
		const after = await this.count();
		return Math.max(0, before - after);
	}

	/** ANN 近邻；距离越小越近，对外转成越大越好的 score。 */
	async searchChunks(queryVec: number[], limit = 8): Promise<LanceChunkScore[]> {
		if (!this.table) return [];
		const capped = Math.max(1, Math.min(limit, 100));
		const rows = await this.table.vectorSearch(queryVec).limit(capped).toArray();
		return rows.map((row) => {
			const r = row as { chunk_id?: string; _distance?: number };
			const dist = typeof r._distance === "number" ? r._distance : 1;
			return { chunkId: r.chunk_id ?? "", score: 1 / (1 + dist) };
		});
	}

	close(): void {
		try {
			this.db.close();
		} catch {
			/* ignore */
		}
	}
}

function escapeSql(value: string): string {
	return value.replace(/'/g, "''");
}

function eqPath(path: string): string {
	return `path = '${escapeSql(path)}'`;
}

function eqChunk(chunkId: string): string {
	return `chunk_id = '${escapeSql(chunkId)}'`;
}

/** 探测 LanceDB 是否可打开；失败返回 undefined */
export async function tryOpenKbLanceStore(agentDir: string): Promise<KbLanceStore | undefined> {
	try {
		return await KbLanceStore.open(agentDir);
	} catch {
		return undefined;
	}
}
