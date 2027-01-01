import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, type Stats, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { minimatch } from "minimatch";
import { chunkText, KNOWLEDGE_CHUNK, type TextChunk, WECHAT_CHUNK } from "./chunk.ts";
import type { Embedder } from "./embedding.ts";
import { truncateForEmbed } from "./embedding.ts";
import { extractDocument } from "./extract.ts";
import type { KbFtsStore } from "./fts.ts";
import type { KbLanceStore, LanceChunkRow } from "./lancedb.ts";
import type { IngestResult, KbRoot } from "./types.ts";

/** 文件真实路径须落在 root 真实路径下，否则视为 symlink 逃逸 */
function isRealpathInsideRoot(absPath: string, rootPath: string): boolean {
	let fileReal: string;
	let rootReal: string;
	try {
		fileReal = realpathSync(absPath);
		rootReal = realpathSync(rootPath);
	} catch {
		return false;
	}
	const rel = relative(rootReal, fileReal);
	if (rel === "") return true;
	return rel !== ".." && !rel.startsWith(`..${sep}`);
}

function fileHash(content: Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

function toPosixRel(rootPath: string, absPath: string): string {
	return relative(rootPath, absPath).split(sep).join("/");
}

function matchesAny(rel: string, patterns: string[]): boolean {
	return patterns.some((pattern) => minimatch(rel, pattern, { dot: true, nocase: true }));
}

function shouldInclude(rel: string, root: KbRoot): boolean {
	if (matchesAny(rel, root.exclude)) return false;
	return matchesAny(rel, root.glob);
}

/** 递归收集 root 下符合 glob 的绝对路径 */
export function collectRootFiles(root: KbRoot): string[] {
	if (!existsSync(root.path)) return [];
	const out: string[] = [];

	const walk = (dir: string): void => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of entries) {
			const abs = join(dir, name);
			let st: Stats;
			try {
				st = statSync(abs);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				const relDir = toPosixRel(root.path, abs);
				if (matchesAny(relDir, root.exclude) || matchesAny(`${relDir}/**`, root.exclude)) continue;
				walk(abs);
				continue;
			}
			if (!st.isFile()) continue;
			const rel = toPosixRel(root.path, abs);
			if (!shouldInclude(rel, root)) continue;
			// 挡 root 内 symlink 指向库外
			if (!isRealpathInsideRoot(abs, root.path)) continue;
			out.push(abs);
		}
	};

	const rootStat = statSync(root.path);
	if (rootStat.isFile()) {
		const rel = basenameAsRel(root.path);
		if (shouldInclude(rel, root) || root.glob.includes("**/*") || root.glob.length === 0) {
			out.push(root.path);
		}
		return out;
	}

	walk(root.path);
	return out;
}

function basenameAsRel(path: string): string {
	const parts = path.split(sep);
	return parts[parts.length - 1] ?? path;
}

export interface IngestOptions {
	/** 有 embedder 时，对新 upsert 的文档写向量；缺向量的旧文档也补齐 */
	embedder?: Embedder;
	/** 优先 LanceDB；缺省回退 sqlite docs_vec */
	lance?: KbLanceStore;
	/** 单批 embed 条数 */
	embedBatchSize?: number;
}

function chunkOptionsFor(root: KbRoot): typeof KNOWLEDGE_CHUNK {
	return root.type === "wechat" ? WECHAT_CHUNK : KNOWLEDGE_CHUNK;
}

/** 文档里是否有块还没向量；LanceDB 按 chunk_id 对比，sqlite 直接查 chunks_vec。 */
async function needsVectors(
	path: string,
	store: KbFtsStore,
	lance: KbLanceStore | undefined,
	haveAll?: Set<string>,
): Promise<boolean> {
	const chunks = store.listChunks(path);
	if (chunks.length === 0) return false;
	if (lance) {
		const have = haveAll ?? (await lance.chunkIds(path));
		return chunks.some((chunk) => !have.has(chunk.chunkId));
	}
	return store.hasMissingChunkVectors(path);
}

/**
 * 对单个 root 增量 ingest：mtime+hash 未变则跳过；消失的 path 从索引删除。
 */
export async function ingestRoot(store: KbFtsStore, root: KbRoot, options: IngestOptions = {}): Promise<IngestResult> {
	const files = collectRootFiles(root);
	const seen = new Set<string>();
	const upsertedPaths: string[] = [];
	let upserted = 0;
	let skipped = 0;
	const needEmbed: string[] = [];
	const existingVectors = options.embedder && options.lance ? await options.lance.allChunkIds() : undefined;

	for (const abs of files) {
		seen.add(abs);
		let st: Stats;
		try {
			st = statSync(abs);
		} catch {
			continue;
		}
		const meta = store.getMeta(abs);
		// 升级到块级索引后旧库没有 chunks：即便 mtime 未变也要重读一次补块。
		if (meta && meta.mtimeMs === st.mtimeMs && meta.rootId === root.id && store.listChunks(abs).length > 0) {
			skipped++;
			if (options.embedder && (await needsVectors(abs, store, options.lance, existingVectors))) needEmbed.push(abs);
			continue;
		}

		const extracted = await extractDocument(abs);
		if (!extracted) {
			skipped++;
			continue;
		}
		const chunks: TextChunk[] = chunkText(extracted.body, chunkOptionsFor(root));

		const hash = fileHash(Buffer.from(extracted.body, "utf8"));
		if (meta && meta.hash === hash && meta.rootId === root.id) {
			store.upsert(
				{
					path: abs,
					rootId: root.id,
					mtimeMs: st.mtimeMs,
					hash,
					title: extracted.title,
					body: extracted.body,
				},
				chunks,
			);
			skipped++;
			if (options.embedder && (await needsVectors(abs, store, options.lance, existingVectors))) needEmbed.push(abs);
			continue;
		}

		store.upsert(
			{
				path: abs,
				rootId: root.id,
				mtimeMs: st.mtimeMs,
				hash,
				title: extracted.title,
				body: extracted.body,
			},
			chunks,
		);
		upserted++;
		upsertedPaths.push(abs);
		if (options.embedder) needEmbed.push(abs);
	}

	let removed = 0;
	for (const path of store.listPaths(root.id)) {
		if (!seen.has(path)) {
			store.remove(path);
			if (options.lance) await options.lance.removePath(path);
			removed++;
		}
	}

	let embedded = 0;
	if (options.embedder && needEmbed.length > 0) {
		embedded = await embedPaths(
			store,
			needEmbed,
			options.embedder,
			options.lance,
			options.embedBatchSize ?? 64,
			existingVectors,
		);
	}

	return {
		rootId: root.id,
		scanned: files.length,
		upserted,
		removed,
		skipped,
		embedded,
		upsertedPaths,
	};
}

export async function ingestAll(
	store: KbFtsStore,
	roots: readonly KbRoot[],
	options: IngestOptions = {},
): Promise<IngestResult[]> {
	const results: IngestResult[] = [];
	for (const root of roots) {
		results.push(await ingestRoot(store, root, options));
	}
	return results;
}

interface ChunkPayload {
	chunkId: string;
	path: string;
	rootId: string;
	title: string;
	text: string;
}

async function embedBatchSafe(embedder: Embedder, texts: string[]): Promise<number[][]> {
	try {
		return await embedder.embed(texts);
	} catch (error) {
		if (texts.length <= 1) throw error;
		const mid = Math.floor(texts.length / 2);
		const left = await embedBatchSafe(embedder, texts.slice(0, mid));
		const right = await embedBatchSafe(embedder, texts.slice(mid));
		return [...left, ...right];
	}
}

async function embedPaths(
	store: KbFtsStore,
	paths: string[],
	embedder: Embedder,
	lance: KbLanceStore | undefined,
	batchSize: number,
	existingVectors?: Set<string>,
	maxChunks?: number,
): Promise<number> {
	const payloads: ChunkPayload[] = [];
	pathLoop: for (const path of paths) {
		const chunks = store.listChunks(path);
		if (chunks.length === 0) continue;
		const have = lance ? (existingVectors ?? (await lance.chunkIds(path))) : existingVectors;
		for (const chunk of chunks) {
			if (maxChunks !== undefined && payloads.length >= maxChunks) break pathLoop;
			if (have?.has(chunk.chunkId)) continue;
			have?.add(chunk.chunkId);
			payloads.push({
				chunkId: chunk.chunkId,
				path: chunk.path,
				rootId: chunk.rootId,
				title: chunk.title,
				text: truncateForEmbed(`${chunk.title}\n\n${chunk.text}`),
			});
		}
	}
	let done = 0;
	const lanceRows: LanceChunkRow[] = [];
	const flushLance = async (): Promise<void> => {
		if (!lance || lanceRows.length === 0) return;
		await lance.addChunks(lanceRows.splice(0, lanceRows.length));
	};
	// 本地 embedding 服务能同时处理 3 个批次；并发请求后顺序写库，避免 LanceDB 并发写。
	const wave = batchSize * 3;
	for (let i = 0; i < payloads.length; i += wave) {
		const batches: ChunkPayload[][] = [];
		for (let start = i; start < Math.min(i + wave, payloads.length); start += batchSize) {
			batches.push(payloads.slice(start, start + batchSize));
		}
		const vectorGroups = await Promise.all(
			batches.map((batch) =>
				embedBatchSafe(
					embedder,
					batch.map((row) => row.text),
				),
			),
		);
		for (let bi = 0; bi < batches.length; bi++) {
			const batch = batches[bi]!;
			const vectors = vectorGroups[bi]!;
			for (let j = 0; j < batch.length; j++) {
				const vec = vectors[j];
				const row = batch[j]!;
				if (!vec) continue;
				if (lance) {
					lanceRows.push({
						chunk_id: row.chunkId,
						path: row.path,
						root_id: row.rootId,
						title: row.title,
						vector: vec,
					});
					if (lanceRows.length >= 1024) await flushLance();
				} else {
					store.upsertChunkVector(row.chunkId, vec);
				}
				done++;
			}
		}
	}
	await flushLance();
	return done;
}

/** 后台补向量：只处理缺失块，带每次上限，避免一次性把整库 embed 拖死采集循环。 */
export async function embedPendingChunks(
	store: KbFtsStore,
	roots: readonly KbRoot[],
	embedder: Embedder,
	lance: KbLanceStore | undefined,
	options: { limitChunks?: number; rootIds?: readonly string[] } = {},
): Promise<{ embedded: number; missing: number }> {
	const limit = Math.max(1, Math.floor(options.limitChunks ?? 512));
	const wanted = new Set(options.rootIds ?? roots.map((root) => root.id));
	const existing = lance ? await lance.allChunkIds() : store.vectorChunkIds();
	const seenPaths = new Set<string>();
	const paths: string[] = [];
	let missing = 0;
	for (const chunk of store.allChunks()) {
		if (!wanted.has(chunk.rootId)) continue;
		if (existing.has(chunk.chunkId)) continue;
		missing++;
		if (!seenPaths.has(chunk.path)) {
			seenPaths.add(chunk.path);
			paths.push(chunk.path);
		}
	}
	if (missing === 0) return { embedded: 0, missing: 0 };
	const embedded = await embedPaths(store, paths, embedder, lance, 64, existing, limit);
	return { embedded, missing: Math.max(0, missing - embedded) };
}
