/**
 * Same-source event streams: repeated alerts or reminders with the same source/title are counted
 * as occurrences without merging distinct items. The newest item keeps its own content and
 * actions; the card only shows how many times this stream fired and when it last fired before.
 */

import { toOutput } from "../time.ts";
import { duplicateTitleKey, isGenericDuplicateTitle } from "./duplicates.ts";
import type { AssistantStore } from "./store.ts";

export const OCCURRENCE_WINDOW_DAYS = 30;

export interface OccurrenceRow {
	id: string;
	server: string;
	stream: string;
	title: string;
	first_seen_at: string;
	last_seen_at: string;
	closed_at: string | null;
}

export function eventStreamKey(input: { server: string; stream: string; title: string }): string {
	// `ton` notification titles are intentionally generic ("需要你确认", "等你回复"); do not turn
	// unrelated notifications into one stream.
	if (input.server === "ton" || input.server === "legacy") return "";
	if (isGenericDuplicateTitle(input.title)) return "";
	const title = duplicateTitleKey(input.title);
	if (title.length < 4) return "";
	return `${input.server}\u0000${input.stream}\u0000${title}`;
}

function rowTime(row: OccurrenceRow): number {
	const at = Date.parse(row.closed_at ?? row.last_seen_at ?? row.first_seen_at);
	return Number.isFinite(at) ? at : 0;
}

export interface OccurrenceSummary {
	count: number;
	previousAt: string | null;
}

/** For each item id: total occurrences in its stream (including itself) and the previous one's time. */
export function occurrenceSummaries(
	store: AssistantStore,
	now = new Date(),
	windowDays = OCCURRENCE_WINDOW_DAYS,
): Map<string, OccurrenceSummary> {
	const since = new Date(now.getTime() - windowDays * 24 * 60 * 60_000).toISOString();
	const groups = new Map<string, OccurrenceRow[]>();
	for (const row of store.occurrenceRows(since)) {
		const key = eventStreamKey(row);
		if (!key) continue;
		const list = groups.get(key) ?? [];
		list.push(row);
		groups.set(key, list);
	}
	const summaries = new Map<string, OccurrenceSummary>();
	for (const rows of groups.values()) {
		if (rows.length < 2) continue;
		for (const row of rows) {
			const currentTime = rowTime(row);
			const previous = rows
				.filter(
					(other) =>
						other.id !== row.id &&
						(rowTime(other) < currentTime || (rowTime(other) === currentTime && other.id < row.id)),
				)
				.sort((a, b) => rowTime(b) - rowTime(a) || b.id.localeCompare(a.id))[0];
			summaries.set(row.id, {
				count: rows.length,
				previousAt: previous
					? toOutput(previous.closed_at ?? previous.last_seen_at ?? previous.first_seen_at)
					: null,
			});
		}
	}
	return summaries;
}
