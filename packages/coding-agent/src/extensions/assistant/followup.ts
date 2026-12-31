/** Automatic revisit scheduling for failed verification and externally blocked tasks. */

import { parseDuration } from "../time.ts";
import { latestReopenEventId } from "./store/launch.ts";
import type { AssistantStore } from "./store.ts";

export const AUTO_VERIFY_RETRY_LIMIT = 2;
export const AUTO_BLOCKED_FOLLOWUP_LIMIT = 2;
/** Default delays when the agent did not name a follow-up time. */
export const AUTO_BLOCKED_FOLLOWUP_DELAYS_MS = [2 * 60 * 60_000, 12 * 60 * 60_000];

export type AutoFollowupReason = "verification" | "blocked";

export interface AutoFollowupPlan {
	reason: AutoFollowupReason;
	at: Date;
	attempt: number;
	max: number;
}

export function parseFollowUpTime(value: string, now: Date): Date | undefined {
	const raw = value.trim();
	if (!raw) return undefined;
	if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
		const ms = Date.parse(raw);
		if (Number.isFinite(ms)) return new Date(ms);
	}
	return parseDuration(raw, now);
}

/** Count follow-ups scheduled in the item's current occurrence. */
export function autoFollowupCount(store: AssistantStore, itemId: string, reason: AutoFollowupReason): number {
	const boundary = latestReopenEventId(store.db, itemId);
	const row = store.db
		.prepare(
			`SELECT COUNT(*) AS n FROM events
			  WHERE item_id = ? AND id > ? AND action = 'auto_followup'
			    AND json_extract(detail, '$.reason') = ?`,
		)
		.get(itemId, boundary, reason) as { n: number } | undefined;
	return Number(row?.n) || 0;
}

export function recordAutoFollowup(
	store: AssistantStore,
	itemId: string,
	plan: AutoFollowupPlan,
	now: Date,
	runId?: number,
): void {
	store.event({
		now,
		actor: "system",
		action: "auto_followup",
		itemId,
		runId,
		detail: {
			reason: plan.reason,
			at: plan.at.toISOString(),
			attempt: plan.attempt,
			max: plan.max,
		},
	});
}
