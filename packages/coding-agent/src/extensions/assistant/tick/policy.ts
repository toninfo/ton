/**
 * Tick policy: pure decisions about which items are due, how they cluster and what counts as
 * source health. These functions never perform I/O; they take the store, settings and clock.
 */

import { HOUR, parseTime, toStored } from "../../time.ts";
import { SYSTEM_SERVER, SYSTEM_STREAM } from "../sources/index.ts";
import type { AssistantStore } from "../store.ts";
import type { TriageCandidate, TriageDecision } from "../triage.ts";
import type { AssistantSettings, Candidate, ItemRow, SourceSnapshot, Urgency } from "../types.ts";
import { clip } from "../util.ts";
import { parsePayload } from "../view.ts";

export const FAIL_STREAK = 3;
export const TRIAGE_FAIL_KEY = "triage_fail";

export interface FailStreak {
	count: number;
	since: string;
}

export function readStreak(store: AssistantStore, key: string): FailStreak | undefined {
	const raw = store.getCursor(key);
	if (!raw) return undefined;
	try {
		return JSON.parse(raw) as FailStreak;
	} catch {
		return undefined;
	}
}

export function bumpStreak(store: AssistantStore, key: string, now: Date): FailStreak {
	const current = readStreak(store, key);
	const next = { count: (current?.count ?? 0) + 1, since: current?.since ?? toStored(now) };
	store.setCursor(key, JSON.stringify(next), now);
	return next;
}

/** Per-item `remind.every_hours` overrides the global cooldown. */
export function remindedRecently(item: ItemRow, settings: AssistantSettings, now: Date): boolean {
	if (item.notified_at === null) return false;
	const payload = parsePayload(item);
	const remind = typeof payload.remind === "object" && payload.remind !== null ? payload.remind : {};
	const every =
		typeof (remind as Record<string, unknown>).every_hours === "number"
			? (remind as { every_hours: number }).every_hours
			: 0;
	const hours = every > 0 ? every : settings.cooldownHours;
	return item.notified_at > toStored(new Date(now.getTime() - hours * HOUR));
}

/**
 * `remind.before_hours` keeps an item with a `due_at` out of triage until that many hours before
 * the deadline. P0 bypasses the gate so an urgent item is never delayed to its due window.
 */
export function dueWindowOpen(item: ItemRow, now: Date): boolean {
	const payload = parsePayload(item);
	const due = parseTime(payload.due_at);
	if (!due) return true;
	const remind = typeof payload.remind === "object" && payload.remind !== null ? payload.remind : {};
	const before =
		typeof (remind as Record<string, unknown>).before_hours === "number"
			? (remind as { before_hours: number }).before_hours
			: 0;
	if (before <= 0) return true;
	return item.urgency === "P0" || now.getTime() >= due.getTime() - before * HOUR;
}

/** `repeat_key` clusters items from the same source into one notification. */
export function repeatKeyOf(item: ItemRow): string | undefined {
	const key = parsePayload(item).repeat_key;
	return typeof key === "string" && key !== "" ? `${item.server}\u0000${key}` : undefined;
}

function systemCandidate(itemKey: string, title: string, why: string, now: Date, assistantName = "ton"): Candidate {
	return {
		id: "",
		server: SYSTEM_SERVER,
		stream: SYSTEM_STREAM,
		itemKey,
		title: clip(title, 40),
		context: assistantName,
		urgencyHint: "P1",
		observedAt: now.toISOString(),
		suggested: "none",
		payload: { why: clip(why, 200) },
		direct: true,
	};
}

/** Probe health: failure streaks and auth errors become system items. */
export function healthCandidates(
	store: AssistantStore,
	results: readonly SourceSnapshot[],
	now: Date,
	assistantName = "ton",
): Candidate[] {
	const candidates: Candidate[] = [];
	for (const result of results) {
		const key = `probe_fail:${result.server}`;
		if (result.ok) {
			store.deleteCursor(key);
			continue;
		}
		const streak = bumpStreak(store, key, now);
		if (result.authError) {
			candidates.push(
				systemCandidate(
					`system:auth:${result.server}`,
					`${result.server} 鉴权失效，需要重新登录`,
					result.error ?? "",
					now,
				),
			);
		} else if (streak.count >= FAIL_STREAK) {
			candidates.push(
				systemCandidate(
					`system:probe:${result.server}`,
					`数据源 ${result.server} 连续 ${streak.count} 轮失败`,
					result.error ?? "",
					now,
				),
			);
		}
	}
	const triage = readStreak(store, TRIAGE_FAIL_KEY);
	if (triage && triage.count >= FAIL_STREAK) {
		candidates.push(
			systemCandidate(
				"system:triage",
				`模型判断连续 ${triage.count} 轮失败`,
				"检查 triageModel 配置与模型额度",
				now,
				assistantName,
			),
		);
	}
	return candidates;
}

export function triageCandidate(item: ItemRow, index: number): TriageCandidate {
	const payload = parsePayload(item);
	return {
		id: `c${index + 1}`,
		server: item.server,
		stream: item.stream,
		title: item.title,
		context: item.context ?? "",
		urgencyHint: item.urgency,
		observedAt: typeof payload.observedAt === "string" ? payload.observedAt : item.first_seen_at,
		payload,
		suggested: item.suggested ?? undefined,
	};
}

export function acceptAll(candidates: readonly TriageCandidate[]): TriageDecision {
	return {
		report: candidates.length > 0,
		reason: `mock：${candidates.length} 条全部上报`,
		items: candidates.map((candidate) => ({
			candidate_id: candidate.id,
			urgency: candidate.urgencyHint,
			title: candidate.title,
			why:
				typeof candidate.payload.why === "string" && candidate.payload.why
					? candidate.payload.why
					: candidate.context,
			suggested: candidate.suggested ?? "none",
			handle: "none",
		})),
	};
}

export function urgencyRank(urgency: Urgency): number {
	return Number(urgency.slice(1));
}

export function expiresAtOf(item: ItemRow): string | undefined {
	const value = parsePayload(item).expires_at;
	return typeof value === "string" ? value : undefined;
}

/** Key of every item the source still vouches for, per stream of one snapshot. */
export function aliveByStream(snapshot: SourceSnapshot): Map<string, Set<string>> {
	const byStream = new Map<string, Set<string>>();
	for (const candidate of snapshot.candidates) {
		const set = byStream.get(candidate.stream) ?? new Set<string>();
		set.add(candidate.itemKey);
		byStream.set(candidate.stream, set);
	}
	return byStream;
}

export function shouldReopen(candidate: Candidate, item: ItemRow): boolean {
	if (item.close_reason === "migrated") return false;
	if (item.state === "deleted") return false;
	const stored = parsePayload(item).observedAt;
	return typeof stored === "string" ? candidate.observedAt > stored : true;
}
