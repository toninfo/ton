/**
 * Local semantic retrieval for Shui's memory/lessons/experience.
 *
 * Uses the local bge embedding endpoint configured for kb by default, plus an optional local
 * bge-reranker `/rerank` endpoint. All calls are time-bounded and fail open to keyword search;
 * vectors are cached on disk so each process only embeds changed entries and the current query.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadKbConfig } from "../kb/config.ts";
import { cosineSimilarity, createOpenAiCompatibleEmbedder, type Embedder, l2Normalize } from "../kb/embedding.ts";
import { createLocalOllamaEmbedder, isLocalOllamaEmbedding } from "../kb/local-ollama.ts";
import { resolveConfigValue } from "./config-value.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";

export interface SemanticEndpointConfig {
	baseUrl: string;
	model: string;
	apiKey?: string;
	apiKeyRef?: string;
	apiKeyEnv?: string;
	dimensions?: number;
	timeoutMs?: number;
}

export interface SemanticRerankConfig extends SemanticEndpointConfig {}

export interface ShuiSemanticConfig {
	embedding?: SemanticEndpointConfig | null;
	rerank?: SemanticRerankConfig | null;
	timeoutMs?: number;
}

export interface Reranker {
	rerank(query: string, documents: string[]): Promise<number[]>;
}

export interface SemanticWarmOptions {
	/** Test/override embedding implementation. */
	embedder?: Embedder;
	/** Test/override reranker; `null` disables reranking. */
	reranker?: Reranker | null;
	timeoutMs?: number;
	persistCache?: boolean;
	now?: () => number;
}

interface VectorCacheFile {
	schema: 1;
	model: string;
	vectors: Record<string, number[]>;
}

interface CircuitState {
	schema: 1;
	embedding_down_until?: string;
	rerank_down_until?: string;
}

const DEFAULT_TIMEOUT_MS = 1800;
const RERANK_TIMEOUT_MS = 1200;
const MAX_VECTOR_ENTRIES = 1500;
const MAX_SCORE_ENTRIES = 4000;
const SCORE_TTL_MS = 5 * 60_000;
const RERANK_TOP = 24;

const vectorCache = new Map<string, Map<string, number[]>>();
const queryVectorCache = new Map<string, number[]>();
const scoreCache = new Map<string, { score: number; at: number }>();
const circuitCache = new Map<string, CircuitState>();

export function semanticConfigPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "semantic.json");
}

function semanticCachePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "semantic-cache.json");
}

function semanticStatePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "semantic-state.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEndpoint(value: unknown): SemanticEndpointConfig | undefined {
	if (!isRecord(value)) return undefined;
	const baseUrl = typeof value.baseUrl === "string" ? value.baseUrl.trim() : "";
	const model = typeof value.model === "string" ? value.model.trim() : "";
	if (!baseUrl || !model) return undefined;
	return {
		baseUrl,
		model,
		...(typeof value.apiKey === "string" && value.apiKey.trim() ? { apiKey: value.apiKey.trim() } : {}),
		...(typeof value.apiKeyRef === "string" && value.apiKeyRef.trim() ? { apiKeyRef: value.apiKeyRef.trim() } : {}),
		...(typeof value.apiKeyEnv === "string" && value.apiKeyEnv.trim() ? { apiKeyEnv: value.apiKeyEnv.trim() } : {}),
		...(typeof value.dimensions === "number" && value.dimensions > 0
			? { dimensions: Math.floor(value.dimensions) }
			: {}),
		...(typeof value.timeoutMs === "number" && value.timeoutMs > 0 ? { timeoutMs: Math.floor(value.timeoutMs) } : {}),
	};
}

export function loadSemanticConfig(agentDir: string): ShuiSemanticConfig {
	const path = semanticConfigPath(agentDir);
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw)) return {};
		return {
			embedding: parseEndpoint(raw.embedding) ?? null,
			rerank: parseEndpoint(raw.rerank) ?? null,
			...(typeof raw.timeoutMs === "number" && raw.timeoutMs > 0 ? { timeoutMs: Math.floor(raw.timeoutMs) } : {}),
		};
	} catch {
		return {};
	}
}

function resolvedKey(agentDir: string, config: SemanticEndpointConfig): string | undefined {
	const ref = config.apiKeyRef ?? config.apiKey ?? (config.apiKeyEnv ? `env:${config.apiKeyEnv}` : undefined);
	if (!ref) return undefined;
	return resolveConfigValue(agentDir, ref).value;
}

function readCircuit(agentDir: string): CircuitState {
	const cached = circuitCache.get(agentDir);
	if (cached) return cached;
	const path = semanticStatePath(agentDir);
	let state: CircuitState = { schema: 1 };
	try {
		if (existsSync(path)) {
			const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
			if (isRecord(raw)) {
				state = {
					schema: 1,
					...(typeof raw.embedding_down_until === "string"
						? { embedding_down_until: raw.embedding_down_until }
						: {}),
					...(typeof raw.rerank_down_until === "string" ? { rerank_down_until: raw.rerank_down_until } : {}),
				};
			}
		}
	} catch {
		// Corrupt circuit state falls back to enabled.
	}
	circuitCache.set(agentDir, state);
	return state;
}

function markDown(agentDir: string, kind: "embedding" | "rerank", now: () => number): void {
	const state = readCircuit(agentDir);
	const until = new Date(now() + 10 * 60_000).toISOString();
	if (kind === "embedding") state.embedding_down_until = until;
	else state.rerank_down_until = until;
	try {
		atomicWriteFile(semanticStatePath(agentDir), `${JSON.stringify(state, null, 2)}\n`);
	} catch {
		// Circuit is best effort in memory.
	}
}

function isDown(agentDir: string, kind: "embedding" | "rerank", now: () => number): boolean {
	const state = readCircuit(agentDir);
	const raw = kind === "embedding" ? state.embedding_down_until : state.rerank_down_until;
	if (!raw) return false;
	const until = Date.parse(raw);
	return Number.isFinite(until) && until > now();
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), Math.max(1, ms));
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function timedFetch(fetchImpl: typeof fetch, ms: number): typeof fetch {
	return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
		fetchImpl(input, { ...init, signal: AbortSignal.timeout(Math.max(1, ms)) })) as typeof fetch;
}

function resolveEmbedder(agentDir: string, options: SemanticWarmOptions): Embedder | undefined {
	if (options.embedder) return options.embedder;
	const config = loadSemanticConfig(agentDir);
	const timeoutMs = options.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (config.embedding) {
		const key = resolvedKey(agentDir, config.embedding);
		return createOpenAiCompatibleEmbedder(
			{
				provider: "openai-compatible",
				model: config.embedding.model,
				baseUrl: config.embedding.baseUrl,
				apiKey: key,
				dimensions: config.embedding.dimensions,
			},
			timedFetch(fetch, timeoutMs),
		);
	}
	if (config.embedding === null) return undefined;
	// Fall back to the kb embedding config (the same local bge service used for archive search).
	const kbEmbedding = loadKbConfig(agentDir).embedding;
	if (!kbEmbedding) return undefined;
	if (isLocalOllamaEmbedding(kbEmbedding)) return createLocalOllamaEmbedder(kbEmbedding);
	const key = kbEmbedding.apiKey ?? (kbEmbedding.apiKeyEnv ? process.env[kbEmbedding.apiKeyEnv] : undefined);
	return createOpenAiCompatibleEmbedder(
		{
			...kbEmbedding,
			apiKey: key,
		},
		timedFetch(fetch, timeoutMs),
	);
}

function createHttpReranker(agentDir: string, config: SemanticRerankConfig, timeoutMs: number): Reranker {
	const apiKey = resolvedKey(agentDir, config);
	const base = config.baseUrl.replace(/\/+$/, "");
	return {
		async rerank(query: string, documents: string[]): Promise<number[]> {
			if (documents.length === 0) return [];
			const headers: Record<string, string> = { "content-type": "application/json" };
			if (apiKey) headers.authorization = `Bearer ${apiKey}`;
			const res = await fetch(`${base}/rerank`, {
				method: "POST",
				headers,
				body: JSON.stringify({ model: config.model, query, documents, top_n: documents.length }),
				signal: AbortSignal.timeout(Math.max(1, config.timeoutMs ?? timeoutMs)),
			});
			if (!res.ok) throw new Error(`rerank HTTP ${res.status}`);
			const json = (await res.json()) as {
				results?: Array<{ index?: number; relevance_score?: number; score?: number }>;
				data?: Array<{ index?: number; relevance_score?: number; score?: number }>;
			};
			const rows = json.results ?? json.data ?? [];
			const scores = new Array<number>(documents.length).fill(Number.NaN);
			for (const row of rows) {
				if (typeof row.index !== "number" || row.index < 0 || row.index >= documents.length) continue;
				const value = typeof row.relevance_score === "number" ? row.relevance_score : row.score;
				if (typeof value === "number" && Number.isFinite(value)) scores[row.index] = value;
			}
			return scores;
		},
	};
}

function resolveReranker(agentDir: string, options: SemanticWarmOptions): Reranker | undefined {
	if (options.reranker === null) return undefined;
	if (options.reranker) return options.reranker;
	const config = loadSemanticConfig(agentDir);
	if (!config.rerank) return undefined;
	return createHttpReranker(agentDir, config.rerank, options.timeoutMs ?? config.timeoutMs ?? RERANK_TIMEOUT_MS);
}

function hashText(agentDir: string, model: string, text: string): string {
	return createHash("sha1").update(`${agentDir}\u0000${model}\u0000${text}`).digest("hex");
}

function loadVectorCache(agentDir: string, modelKey: string, persist: boolean): Map<string, number[]> {
	const key = `${agentDir}\u0000${modelKey}`;
	const existing = vectorCache.get(key);
	if (existing) return existing;
	const vectors = new Map<string, number[]>();
	if (persist) {
		try {
			const raw = JSON.parse(readFileSync(semanticCachePath(agentDir), "utf8")) as Partial<VectorCacheFile>;
			if (raw && raw.model === modelKey && isRecord(raw.vectors)) {
				for (const [hash, value] of Object.entries(raw.vectors)) {
					if (Array.isArray(value) && value.length > 0 && value.every((n) => typeof n === "number")) {
						vectors.set(hash, value as number[]);
					}
				}
			}
		} catch {
			// Missing/malformed cache starts empty.
		}
	}
	vectorCache.set(key, vectors);
	return vectors;
}

function saveVectorCache(agentDir: string, modelKey: string, vectors: Map<string, number[]>, persist: boolean): void {
	if (!persist) return;
	try {
		const entries = [...vectors.entries()].slice(-MAX_VECTOR_ENTRIES);
		if (entries.length < vectors.size) {
			vectors.clear();
			for (const [hash, vector] of entries) vectors.set(hash, vector);
		}
		const payload: VectorCacheFile = { schema: 1, model: modelKey, vectors: Object.fromEntries(entries) };
		atomicWriteFile(semanticCachePath(agentDir), JSON.stringify(payload));
	} catch {
		// Cache persistence is best effort.
	}
}

function cacheSet(key: string, score: number, at: number): void {
	scoreCache.set(key, { score, at });
	if (scoreCache.size > MAX_SCORE_ENTRIES) {
		const oldest = [...scoreCache.entries()]
			.sort((a, b) => a[1].at - b[1].at)
			.slice(0, scoreCache.size - MAX_SCORE_ENTRIES);
		for (const [entryKey] of oldest) scoreCache.delete(entryKey);
	}
}

export function semanticScoreText(agentDir: string, query: string, text: string): number | undefined {
	const q = query.trim();
	const body = text.replace(/\s+/g, " ").trim();
	if (!q || !body) return undefined;
	const hit = scoreCache.get(`${agentDir}\u0000${q}\u0000${createHash("sha1").update(body).digest("hex")}`);
	if (!hit) return undefined;
	if (Date.now() - hit.at > SCORE_TTL_MS) return undefined;
	return hit.score;
}

function sigmoid(value: number): number {
	return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, value))));
}

/**
 * Embed the query and candidates (using the disk vector cache), optionally rerank with the local
 * bge-reranker, and populate the in-memory score cache consumed by sync prompt renderers.
 */
export async function warmSemanticScores(
	agentDir: string,
	query: string,
	texts: readonly string[],
	options: SemanticWarmOptions = {},
): Promise<Map<string, number>> {
	const q = query.trim().slice(0, 1000);
	const unique = [...new Set(texts.map((text) => text.replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 450);
	const result = new Map<string, number>();
	if (!q || unique.length === 0) return result;
	const now = options.now ?? (() => Date.now());
	const persist = options.persistCache !== false;
	const embedder = resolveEmbedder(agentDir, options);
	if (!embedder) return result;
	if (!options.embedder && isDown(agentDir, "embedding", now)) return result;
	const config = loadSemanticConfig(agentDir);
	const timeout = options.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const modelKey = `${embedder.dimensions ?? config.embedding?.dimensions ?? loadKbConfig(agentDir).embedding?.dimensions ?? "auto"}:${config.embedding?.model ?? loadKbConfig(agentDir).embedding?.model ?? "embedding"}`;
	const vectors = loadVectorCache(agentDir, modelKey, persist);
	const queryHash = hashText(agentDir, modelKey, q);
	const queryCacheKey = `${agentDir}\u0000${modelKey}\u0000${queryHash}`;
	const candidates = unique.map((text) => ({ text, hash: hashText(agentDir, modelKey, text) }));
	const missingTexts: string[] = [];
	const missingHashes: string[] = [];
	const queryKnown = vectors.has(queryHash) || queryVectorCache.has(queryCacheKey);
	if (!queryKnown) {
		missingTexts.push(q);
		missingHashes.push(queryHash);
	}
	for (const candidate of candidates) {
		if (!vectors.has(candidate.hash)) {
			missingTexts.push(candidate.text);
			missingHashes.push(candidate.hash);
		}
	}
	if (missingTexts.length > 0) {
		try {
			const batches: Array<{ texts: string[]; hashes: string[] }> = [];
			for (let index = 0; index < missingTexts.length; index += 32) {
				batches.push({
					texts: missingTexts.slice(index, index + 32),
					hashes: missingHashes.slice(index, index + 32),
				});
			}
			const embedded = await withTimeout(
				Promise.all(batches.map((batch) => embedder.embed(batch.texts.map((text) => text.slice(0, 1000))))),
				timeout,
				"embedding",
			);
			let changed = false;
			for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
				const batch = batches[batchIndex];
				const rows = embedded[batchIndex] ?? [];
				if (rows.length !== batch.texts.length) throw new Error("embedding count mismatch");
				for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
					const vector = rows[rowIndex];
					const hash = batch.hashes[rowIndex];
					if (!vector || vector.length === 0 || !hash) continue;
					const normalized = l2Normalize(vector);
					if (hash === queryHash) {
						queryVectorCache.set(queryCacheKey, normalized);
						if (queryVectorCache.size > 200) {
							const first = queryVectorCache.keys().next().value;
							if (first) queryVectorCache.delete(first);
						}
					} else {
						vectors.set(hash, normalized);
						changed = true;
					}
				}
			}
			if (changed) saveVectorCache(agentDir, modelKey, vectors, persist);
		} catch {
			if (!options.embedder) markDown(agentDir, "embedding", now);
			return result;
		}
	}
	const queryVec = vectors.get(queryHash) ?? queryVectorCache.get(queryCacheKey);
	if (!queryVec) return result;
	const cosineScores = new Map<string, number>();
	for (const candidate of candidates) {
		const vector = vectors.get(candidate.hash);
		if (!vector || vector.length !== queryVec.length) continue;
		const score = Math.max(0, cosineSimilarity(queryVec, vector));
		cosineScores.set(candidate.text, score);
		result.set(candidate.text, score);
	}
	const reranker = resolveReranker(agentDir, options);
	if (reranker && !isDown(agentDir, "rerank", now)) {
		const top = [...cosineScores.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, RERANK_TOP)
			.map(([text]) => text);
		if (top.length > 0) {
			try {
				const rerankScores = await withTimeout(
					reranker.rerank(q, top),
					options.timeoutMs ?? config.rerank?.timeoutMs ?? RERANK_TIMEOUT_MS,
					"rerank",
				);
				if (rerankScores.length === top.length && rerankScores.some((value) => Number.isFinite(value))) {
					for (let index = 0; index < top.length; index += 1) {
						const text = top[index];
						const raw = rerankScores[index];
						if (!text || raw === undefined || !Number.isFinite(raw)) continue;
						const score = sigmoid(raw);
						result.set(text, score);
					}
				}
			} catch {
				if (!options.reranker) markDown(agentDir, "rerank", now);
			}
		}
	}
	const at = Date.now();
	for (const [text, score] of result) {
		cacheSet(`${agentDir}\u0000${q}\u0000${createHash("sha1").update(text).digest("hex")}`, score, at);
	}
	return result;
}

/** Clear module caches (tests). */
export function resetSemanticCaches(): void {
	vectorCache.clear();
	queryVectorCache.clear();
	scoreCache.clear();
	circuitCache.clear();
}
