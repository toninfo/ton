/**
 * Aggregate token usage and cost from automated/periodic runs.
 *
 * The panel's cost/token statistics and the daily limits only count scheduled jobs, background
 * maintenance, triage and other automated ton runs. Interactive coding-agent sessions and external
 * work agents (Claude Code/Codex/...) are excluded from cost accounting. Scheduled ton sessions
 * live in `sessions/` with a `schedule-` session id; other automated usage is recorded in the
 * `usage/` ledger by source (triage / print / automation).
 */

import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The panel polls; a short cache keeps a render from re-reading every session file. */
const WINDOW_CACHE_TTL_MS = 10_000;
const WINDOW_CACHE_MAX = 16;
/** Guard against symlink loops or an unexpectedly deep sessions tree. */
const MAX_SESSION_DEPTH = 6;

export interface UsageTotals {
	calls: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
	totalTokens: number;
	cost: number;
}

export interface ModelUsage extends UsageTotals {
	provider: string;
	model: string;
	/** `provider/model`, the key settings and the daily caps use. */
	key: string;
}

export interface UsageDay {
	date: string;
	totals: UsageTotals;
	models: ModelUsage[];
}

export interface SessionUsageReport {
	from: string;
	to: string;
	days: number;
	totals: UsageTotals;
	models: ModelUsage[];
	/** Only days that have usage records, ascending. */
	daily: UsageDay[];
	today: {
		date: string;
		totals: UsageTotals;
		models: ModelUsage[];
	};
}

interface MutableModelUsage extends UsageTotals {
	provider: string;
	model: string;
	key: string;
}

interface UsageWindow {
	overall: Map<string, MutableModelUsage>;
	byDay: Map<string, Map<string, MutableModelUsage>>;
}

interface CachedWindow {
	at: number;
	window: UsageWindow;
}

const windowCache = new Map<string, CachedWindow>();

export function clearSessionUsageCache(): void {
	windowCache.clear();
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

/** Local calendar date (`YYYY-MM-DD`), the unit bounds, limits and the UI use. */
export function localDayKey(date: Date): string {
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Local midnight of the calendar day containing `date`. */
export function startOfLocalDay(date: Date): Date {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Calendar arithmetic, not millisecond arithmetic, so DST cannot shift a bound. */
export function addLocalDays(date: Date, days: number): Date {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/** Strict local `YYYY-MM-DD`; `2026-02-31` is rejected instead of rolling into March. */
export function parseLocalDay(text: string): Date | undefined {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
	if (!match) return undefined;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const date = new Date(year, month - 1, day);
	if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined;
	return date;
}

function emptyTotals(): UsageTotals {
	return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0 };
}

function addTotals(target: UsageTotals, source: UsageTotals): void {
	target.calls += source.calls;
	target.input += source.input;
	target.output += source.output;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.reasoning += source.reasoning;
	target.totalTokens += source.totalTokens;
	target.cost += source.cost;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function number(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** `provider/model`; one missing half is still a usable key, both missing is not. */
export function sessionUsageKey(provider: string, model: string): string | undefined {
	if (!provider && !model) return undefined;
	return provider && model ? `${provider}/${model}` : provider || model;
}

function usageTotals(usage: Record<string, unknown>): UsageTotals {
	const input = number(usage.input);
	const output = number(usage.output);
	const cacheRead = number(usage.cacheRead);
	const cacheWrite = number(usage.cacheWrite);
	const reportedTotal = number(usage.totalTokens);
	const summed = input + output + cacheRead + cacheWrite;
	const cost = isRecord(usage.cost)
		? number(usage.cost.total) ||
			number(usage.cost.input) +
				number(usage.cost.output) +
				number(usage.cost.cacheRead) +
				number(usage.cost.cacheWrite)
		: 0;
	return {
		calls: 1,
		input,
		output,
		cacheRead,
		cacheWrite,
		reasoning: number(usage.reasoning),
		totalTokens: reportedTotal > 0 ? reportedTotal : summed,
		cost,
	};
}

interface UsageRecord {
	id?: string;
	timeMs: number;
	provider: string;
	model: string;
	usage: UsageTotals;
}

function usageRecord(entry: unknown): UsageRecord | undefined {
	if (!isRecord(entry)) return undefined;
	const entryTime = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
	if (!Number.isFinite(entryTime)) return undefined;
	const id = typeof entry.id === "string" ? entry.id : undefined;

	if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant") {
		const message = entry.message;
		if (!isRecord(message.usage)) return undefined;
		const provider = text(message.provider);
		// Group by the requested model id so settings keys and the daily cap match what the session
		// asked for; some providers report a dated variant in `responseModel`.
		const model = text(message.model) || text(message.responseModel);
		const usage = usageTotals(message.usage);
		return { id, timeMs: entryTime, provider, model, usage };
	}

	if (entry.type === "usage" && isRecord(entry.usage)) {
		// Work-agent runs (`agent`) and future interactive chat records are not part of the
		// automated cost the overview reports.
		const source = text(entry.source);
		if (source === "agent" || source === "chat") return undefined;
		const provider = text(entry.provider);
		const model = text(entry.model);
		const usage = usageTotals(entry.usage);
		return { id, timeMs: entryTime, provider, model, usage };
	}

	return undefined;
}

function listSessionFiles(directory: string, depth = 0): string[] {
	if (depth > MAX_SESSION_DEPTH) return [];
	let entries: Dirent<string>[];
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const entry of entries) {
		// Test suites run in temp projects and used to write sessions into the real agent dir;
		// keep their synthetic usage out of the production totals and limits.
		if (depth === 0 && entry.isDirectory() && /^--tmp-(pi|ton|assistant)-/.test(entry.name)) continue;
		const path = join(directory, entry.name);
		if (entry.isDirectory()) files.push(...listSessionFiles(path, depth + 1));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
	}
	return files;
}

function addRecord(window: UsageWindow, record: UsageRecord, dateKey: string): void {
	const key = sessionUsageKey(record.provider, record.model);
	if (!key) return;
	if (record.usage.totalTokens <= 0 && record.usage.cost <= 0) return;

	let overall = window.overall.get(key);
	if (!overall) {
		overall = { provider: record.provider, model: record.model, key, ...emptyTotals() };
		window.overall.set(key, overall);
	}
	addTotals(overall, record.usage);

	let day = window.byDay.get(dateKey);
	if (!day) {
		day = new Map();
		window.byDay.set(dateKey, day);
	}
	let model = day.get(key);
	if (!model) {
		model = { provider: record.provider, model: record.model, key, ...emptyTotals() };
		day.set(key, model);
	}
	addTotals(model, record.usage);
}

function isScheduledSessionFile(file: string): boolean {
	return basename(file).includes("schedule-");
}

/**
 * Read every file that could touch [fromMs, toMs). A file whose last write predates the window
 * cannot contain a record inside it, so old sessions are skipped without opening them. Copies made
 * by fork keep the original entry ids, so ids dedupe the same usage recorded in two session files.
 */
function scanSessionWindow(agentDir: string, fromMs: number, toMs: number): UsageWindow {
	const window: UsageWindow = { overall: new Map(), byDay: new Map() };
	const seen = new Set<string>();
	// Only scheduled jobs' persisted sessions are automated; interactive ton sessions (the session
	// list chats) stay out of the cost report. Usage-ledger records are filtered per entry below.
	const files = [
		...listSessionFiles(join(agentDir, "sessions")).filter(isScheduledSessionFile),
		...listSessionFiles(join(agentDir, "usage")),
	];
	for (const file of files) {
		let stats: ReturnType<typeof statSync>;
		try {
			stats = statSync(file);
		} catch {
			continue;
		}
		if (!stats.isFile() || stats.size === 0 || stats.mtimeMs < fromMs) continue;

		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			// Cheap prefilter: most transcript lines (user, tool results, labels) carry no usage.
			if (!line.includes('"usage"')) continue;
			let entry: unknown;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const record = usageRecord(entry);
			if (!record) continue;
			if (record.timeMs < fromMs || record.timeMs >= toMs) continue;
			if (record.id) {
				if (seen.has(record.id)) continue;
				seen.add(record.id);
			}
			addRecord(window, record, localDayKey(new Date(record.timeMs)));
		}
	}
	return window;
}

function scanWindowCached(agentDir: string, fromMs: number, toMs: number): UsageWindow {
	const key = `${agentDir}|${fromMs}|${toMs}`;
	const now = Date.now();
	const cached = windowCache.get(key);
	if (cached && now - cached.at < WINDOW_CACHE_TTL_MS) return cached.window;
	const window = scanSessionWindow(agentDir, fromMs, toMs);
	if (windowCache.size >= WINDOW_CACHE_MAX) {
		const oldest = windowCache.keys().next().value;
		if (oldest !== undefined) windowCache.delete(oldest);
	}
	windowCache.set(key, { at: now, window });
	return window;
}

function sortedModels(models: Map<string, MutableModelUsage>): ModelUsage[] {
	return Array.from(models.values(), (model) => ({ ...model })).sort(
		(a, b) => b.totalTokens - a.totalTokens || b.cost - a.cost || a.key.localeCompare(b.key),
	);
}

function summarize(models: Map<string, MutableModelUsage>): UsageTotals {
	const totals = emptyTotals();
	for (const model of models.values()) addTotals(totals, model);
	return totals;
}

function dayModels(window: UsageWindow, dateKey: string): Map<string, MutableModelUsage> {
	return window.byDay.get(dateKey) ?? new Map();
}

export interface CollectSessionUsageOptions {
	agentDir: string;
	/** First local calendar day, inclusive. */
	from: Date;
	/** Last local calendar day, inclusive. */
	to: Date;
	now?: Date;
}

export function collectSessionUsage(options: CollectSessionUsageOptions): SessionUsageReport {
	const fromStart = startOfLocalDay(options.from);
	const toStart = startOfLocalDay(options.to);
	if (fromStart.getTime() > toStart.getTime()) {
		throw new RangeError("usage range start must not be after its end");
	}
	const fromMs = fromStart.getTime();
	const toMs = addLocalDays(toStart, 1).getTime();
	const range = scanWindowCached(options.agentDir, fromMs, toMs);

	const now = options.now ?? new Date();
	const todayStart = startOfLocalDay(now);
	const todayKey = localDayKey(todayStart);
	const coversToday = fromMs <= todayStart.getTime() && toMs >= addLocalDays(todayStart, 1).getTime();
	const todayModels = coversToday
		? dayModels(range, todayKey)
		: dayModels(
				scanWindowCached(options.agentDir, todayStart.getTime(), addLocalDays(todayStart, 1).getTime()),
				todayKey,
			);

	const daily: UsageDay[] = Array.from(range.byDay.entries())
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([date, models]) => ({ date, totals: summarize(models), models: sortedModels(models) }));

	return {
		from: localDayKey(fromStart),
		to: localDayKey(toStart),
		days: Math.round((toStart.getTime() - fromStart.getTime()) / DAY_MS) + 1,
		totals: summarize(range.overall),
		models: sortedModels(range.overall),
		daily,
		today: {
			date: todayKey,
			totals: summarize(todayModels),
			models: sortedModels(todayModels),
		},
	};
}
