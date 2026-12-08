/**
 * Per-model daily token caps.
 *
 * Limits live in the assistant settings (`~/.ton/agent/assistant/settings.json`, key
 * `usageLimits`) because the settings page already owns that file. A model call is rejected before
 * it is sent once today's aggregated usage reaches the cap, so the error names the model, the used
 * amount and the limit. Settings entries override the built-in defaults; `0`/absent means unlimited.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { collectSessionUsage, sessionUsageKey, startOfLocalDay } from "./session-usage.ts";

export interface UsageLimitModel {
	provider: string;
	id: string;
}

/**
 * 默认日上限 = 2026-12-07 实测近 12 天日均 totalTokens ×2（按 `provider/model`）。
 * Settings `usageLimits` entries win, including an explicit `0` (= unlimited); models without a
 * default and without a setting are unlimited.
 */
export const DEFAULT_MODEL_DAILY_LIMITS: Readonly<Record<string, number>> = {
	"deepseek/deepseek-flash": 509_015,
	"deepseek/deepseek-v4-pro": 62_585,
};

export type UsageLimitSource = "settings" | "default";

export interface EffectiveUsageLimit {
	key: string;
	limit: number;
	source: UsageLimitSource;
}

interface LimitsCache {
	path: string;
	mtimeMs: number;
	size: number;
	limits: Record<string, number>;
}

let limitsCache: LimitsCache | undefined;

/** `provider/model`, matching `ModelUsage.key` in session-usage and the settings page. */
export function modelUsageKey(model: UsageLimitModel): string {
	return sessionUsageKey(model.provider, model.id) ?? "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeLimits(raw: unknown): Record<string, number> {
	const limits: Record<string, number> = {};
	if (!isRecord(raw)) return limits;
	for (const [key, value] of Object.entries(raw)) {
		if (!key.trim()) continue;
		// 0 is kept: it is an explicit "unlimited" override of a built-in default.
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) continue;
		limits[key.trim()] = value;
	}
	return limits;
}

/** Read caps without creating the settings file. Re-parses only when the file changed. */
export function readModelUsageLimits(agentDir: string): Record<string, number> {
	const path = join(agentDir, "assistant", "settings.json");
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(path);
	} catch {
		return {};
	}
	if (
		limitsCache &&
		limitsCache.path === path &&
		limitsCache.mtimeMs === stats.mtimeMs &&
		limitsCache.size === stats.size
	) {
		return limitsCache.limits;
	}
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		const limits = normalizeLimits(isRecord(parsed) ? parsed.usageLimits : undefined);
		limitsCache = { path, mtimeMs: stats.mtimeMs, size: stats.size, limits };
		return limits;
	} catch {
		return {};
	}
}

/**
 * Effective cap for one model. An explicit settings entry wins, including `0` (= unlimited, which
 * also suppresses a built-in default); otherwise a known default applies. `undefined` = unlimited.
 */
export function resolveModelUsageLimit(
	settingsLimits: Record<string, number>,
	key: string,
): EffectiveUsageLimit | undefined {
	if (Object.hasOwn(settingsLimits, key)) {
		const limit = settingsLimits[key];
		return limit > 0 ? { key, limit, source: "settings" } : undefined;
	}
	const fallback = DEFAULT_MODEL_DAILY_LIMITS[key];
	return fallback !== undefined && fallback > 0 ? { key, limit: fallback, source: "default" } : undefined;
}

/** Every effective cap (settings + defaults), sorted by key; unlimited entries are omitted. */
export function resolveModelUsageLimits(settingsLimits: Record<string, number>): EffectiveUsageLimit[] {
	const keys = new Set([...Object.keys(settingsLimits), ...Object.keys(DEFAULT_MODEL_DAILY_LIMITS)]);
	return [...keys]
		.sort((a, b) => a.localeCompare(b))
		.flatMap((key) => {
			const resolved = resolveModelUsageLimit(settingsLimits, key);
			return resolved ? [resolved] : [];
		});
}

export function todayModelTokenUsage(model: UsageLimitModel, agentDir: string, now = new Date()): number {
	const key = modelUsageKey(model);
	if (!key) return 0;
	const today = startOfLocalDay(now);
	const report = collectSessionUsage({ agentDir, from: today, to: today, now });
	return report.today.models.find((entry) => entry.key === key)?.totalTokens ?? 0;
}

function grouped(value: number): string {
	return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export class DailyTokenLimitError extends Error {
	readonly model: string;
	readonly used: number;
	readonly limit: number;
	readonly source: UsageLimitSource;

	constructor(model: string, used: number, limit: number, source: UsageLimitSource = "settings") {
		const origin = source === "default" ? "（默认上限：近期日均 ×2）" : "";
		super(
			`模型 ${model} 今日已用 ${grouped(used)} tokens，达到每日上限 ${grouped(limit)}${origin}。` +
				"请求已在发送前拒绝；请在设置页调整该模型的上限，或明天再试。",
		);
		this.name = "DailyTokenLimitError";
		this.model = model;
		this.used = used;
		this.limit = limit;
		this.source = source;
	}
}

/** Throw before sending when today's usage already exhausted this model's effective cap. */
export function assertWithinDailyTokenLimit(model: UsageLimitModel, agentDir: string, now = new Date()): void {
	const key = modelUsageKey(model);
	if (!key) return;
	const effective = resolveModelUsageLimit(readModelUsageLimits(agentDir), key);
	if (!effective) return;
	const used = todayModelTokenUsage(model, agentDir, now);
	if (used >= effective.limit) throw new DailyTokenLimitError(key, used, effective.limit, effective.source);
}
