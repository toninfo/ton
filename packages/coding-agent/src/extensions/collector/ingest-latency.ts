/**
 * 采集 → 索引延迟：新写入/新索引的消息、邮件从源时间到可检索的时间差。
 * 样本追加到 collector/ingest-latency.jsonl，按 7 天窗口输出 P50/P95/最大值，目标 P95 < 5 分钟。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

export const INGEST_LATENCY_TARGET_MS = 5 * 60_000;
export const INGEST_LATENCY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SAMPLE_FILE_BYTES = 2 * 1024 * 1024;

export interface IngestLatencySample {
	/** 索引完成时间（ISO）；样本按它过滤窗口 */
	at: string;
	source: string;
	written: number;
	newestSourceAt: string;
	indexedAt: string;
	lagMs: number;
}

export interface IngestLatencySourceSummary {
	samples: number;
	p50Ms: number;
	p95Ms: number;
	maxMs: number;
	lastLagMs: number;
	lastAt: string;
}

export interface IngestLatencySummary {
	targetMs: number;
	windowHours: number;
	samples: number;
	p50Ms: number | null;
	p95Ms: number | null;
	maxMs: number | null;
	meetsTarget: boolean | null;
	latest: IngestLatencySample | null;
	bySource: Record<string, IngestLatencySourceSummary>;
}

export function getIngestLatencyPath(agentDir: string): string {
	return join(agentDir, "collector", "ingest-latency.jsonl");
}

export function formatLatencyMs(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "-";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = Math.round(seconds - minutes * 60);
	if (minutes < 60) return rest > 0 ? `${minutes}m${rest}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const restMinutes = minutes - hours * 60;
	return restMinutes > 0 ? `${hours}h${restMinutes}m` : `${hours}h`;
}

export function makeIngestLatencySample(input: {
	source: string;
	written: number;
	newestSourceAt?: string | null;
	indexedAt?: Date | string;
}): IngestLatencySample | null {
	const source = input.source.trim();
	if (!source) return null;
	if (!Number.isFinite(input.written) || input.written <= 0) return null;
	const sourceMs = Date.parse(String(input.newestSourceAt ?? ""));
	if (!Number.isFinite(sourceMs)) return null;
	const indexedDate =
		input.indexedAt instanceof Date ? input.indexedAt : input.indexedAt ? new Date(input.indexedAt) : new Date();
	const indexedMs = indexedDate.getTime();
	if (!Number.isFinite(indexedMs)) return null;
	const indexedAt = indexedDate.toISOString();
	return {
		at: indexedAt,
		source,
		written: Math.max(1, Math.round(input.written)),
		newestSourceAt: new Date(sourceMs).toISOString(),
		indexedAt,
		lagMs: Math.max(0, Math.round(indexedMs - sourceMs)),
	};
}

export function appendIngestLatencySample(agentDir: string, sample: IngestLatencySample): void {
	const path = getIngestLatencyPath(agentDir);
	try {
		mkdirSync(join(agentDir, "collector"), { recursive: true });
		if (existsSync(path)) {
			try {
				if (statSync(path).size > MAX_SAMPLE_FILE_BYTES) renameSync(path, `${path}.1`);
			} catch {
				// 轮转失败时继续追加
			}
		}
		appendFileSync(path, `${JSON.stringify(sample)}\n`, "utf8");
	} catch {
		// 延迟样本写失败不影响采集
	}
}

export function readIngestLatencySamples(agentDir: string, limit = 2000): IngestLatencySample[] {
	const path = getIngestLatencyPath(agentDir);
	if (!existsSync(path)) return [];
	const out: IngestLatencySample[] = [];
	try {
		const raw = readFileSync(path, "utf8");
		for (const line of raw.split(/\r?\n/)) {
			const text = line.trim();
			if (!text) continue;
			try {
				const value = JSON.parse(text) as unknown;
				if (!value || typeof value !== "object" || Array.isArray(value)) continue;
				const row = value as Partial<IngestLatencySample>;
				if (typeof row.source !== "string" || typeof row.lagMs !== "number" || !Number.isFinite(row.lagMs)) {
					continue;
				}
				if (typeof row.at !== "string" || typeof row.indexedAt !== "string") continue;
				if (typeof row.newestSourceAt !== "string") continue;
				out.push({
					at: row.at,
					source: row.source,
					written: typeof row.written === "number" && Number.isFinite(row.written) ? row.written : 1,
					newestSourceAt: row.newestSourceAt,
					indexedAt: row.indexedAt,
					lagMs: Math.max(0, row.lagMs),
				});
			} catch {
				// 跳过坏行
			}
		}
	} catch {
		return [];
	}
	return out.slice(-Math.max(1, limit));
}

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[index] ?? 0;
}

export function summarizeIngestLatency(
	samples: readonly IngestLatencySample[],
	options: { now?: Date; windowMs?: number; targetMs?: number } = {},
): IngestLatencySummary {
	const nowMs = (options.now ?? new Date()).getTime();
	const windowMs = options.windowMs ?? INGEST_LATENCY_WINDOW_MS;
	const targetMs = options.targetMs ?? INGEST_LATENCY_TARGET_MS;
	const cutoff = nowMs - windowMs;
	const inWindow = samples.filter((sample) => {
		const ts = Date.parse(sample.at);
		return Number.isFinite(ts) && ts >= cutoff;
	});
	const lags = inWindow.map((sample) => sample.lagMs).sort((a, b) => a - b);
	const p50Ms = lags.length > 0 ? percentile(lags, 50) : null;
	const p95Ms = lags.length > 0 ? percentile(lags, 95) : null;
	const bySource: Record<string, IngestLatencySourceSummary> = {};
	for (const source of new Set(inWindow.map((sample) => sample.source))) {
		const rows = inWindow
			.filter((sample) => sample.source === source)
			.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
		const sourceLags = rows.map((row) => row.lagMs).sort((a, b) => a - b);
		const last = rows[rows.length - 1]!;
		bySource[source] = {
			samples: rows.length,
			p50Ms: percentile(sourceLags, 50),
			p95Ms: percentile(sourceLags, 95),
			maxMs: sourceLags[sourceLags.length - 1] ?? 0,
			lastLagMs: last.lagMs,
			lastAt: last.at,
		};
	}
	const sortedAll = [...samples].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	const latest = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1]! : null;
	return {
		targetMs,
		windowHours: Math.round(windowMs / 3_600_000),
		samples: inWindow.length,
		p50Ms,
		p95Ms,
		maxMs: lags.length > 0 ? lags[lags.length - 1]! : null,
		meetsTarget: p95Ms === null ? null : p95Ms <= targetMs,
		latest,
		bySource,
	};
}

function emailDateFromFile(path: string): number | null {
	let head = "";
	try {
		head = readFileSync(path, "utf8").slice(0, 4096);
	} catch {
		return null;
	}
	const match = /^date:\s*(.+)$/m.exec(head);
	if (!match?.[1]) return null;
	let raw = match[1].trim();
	if (raw.startsWith('"') && raw.endsWith('"')) {
		try {
			raw = JSON.parse(raw) as string;
		} catch {
			raw = raw.slice(1, -1);
		}
	}
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : null;
}

/**
 * 从本次新索引的归档文件推算最新源时间：
 * - archive-email 取 frontmatter date（邮件时间）；
 * - archive-obsidian 取文件 mtime（原文件最后编辑时间）；
 * - 其他来源暂无可靠源时间，返回 null，不生成样本。
 */
export function newestSourceAtForPaths(rootId: string, paths: readonly string[]): string | null {
	const email = rootId === "archive-email";
	const obsidian = rootId === "archive-obsidian";
	if (!email && !obsidian) return null;
	let newest = 0;
	for (const path of paths) {
		let ms: number | null = null;
		if (email && /\.(md|markdown|mdx)$/i.test(path)) ms = emailDateFromFile(path);
		if (ms === null && obsidian) {
			try {
				ms = statSync(path).mtimeMs;
			} catch {
				ms = null;
			}
		}
		if (ms !== null && Number.isFinite(ms) && ms > newest) newest = ms;
	}
	return newest > 0 ? new Date(newest).toISOString() : null;
}
