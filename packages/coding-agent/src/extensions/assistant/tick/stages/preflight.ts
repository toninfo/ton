/**
 * Pre-tick housekeeping: collector sync, daily profile analysis requests and the weekly
 * self-review (including the daily portrait fallback). Runs before the probe; model calls made
 * here count against the run.
 */

import { readCollectorStatus } from "../../../collector/service.ts";
import { MINUTE, toStored } from "../../../time.ts";
import { COLLECTOR_SYNC_KEY, collectorSyncCursor, maybeSyncCollectors } from "../../archive-sync.ts";
import { loadModels } from "../../models.ts";
import { maybeRefreshPortraitLoop, portraitDue, refreshPortrait } from "../../portrait.ts";
import { maybeRequestProfileAnalysis } from "../../profile/analyze.ts";
import { maybeRequestReview } from "../../review.ts";
import { runSelfReview, SELF_REVIEW_KEY, selfReviewDue } from "../../self-review.ts";
import type { TickContext } from "../context.ts";

export async function runPreflight(ctx: TickContext): Promise<void> {
	const { store, settings, now, options, runId } = ctx;
	// 0. Keep the native KB warm ----------------------------------------------
	// Collectors have no scheduler; sync in the background so this tick uses the previous index.
	// When the collector daemon is alive it already syncs on its own interval; skip the duplicate.
	const syncedAt = store.getCursor(COLLECTOR_SYNC_KEY);
	const daemon = readCollectorStatus(options.agentDir);
	const daemonAge = daemon ? now.getTime() - new Date(daemon.updatedAt).getTime() : Number.POSITIVE_INFINITY;
	if (
		!options.snapshots &&
		daemonAge > 10 * MINUTE &&
		maybeSyncCollectors({
			agentDir: options.agentDir,
			settings,
			lastAt: syncedAt ? new Date(syncedAt) : undefined,
			now,
		})
	) {
		store.setCursor(COLLECTOR_SYNC_KEY, collectorSyncCursor(now), now);
	}
	// 0b. Daily profile analysis: request only; the child does the model work detached.
	if (!options.snapshots) {
		maybeRequestProfileAnalysis({ agentDir: options.agentDir, settings, store, now });
		maybeRequestReview({ agentDir: options.agentDir, settings, store, now });
	}

	// 0c. Weekly self-review: Shui revises her own self-model, no approval step.
	let portraitRefreshed = false;
	if (!options.snapshots && !options.mockTriage && selfReviewDue(store, now)) {
		try {
			const complete = await options.completer();
			const review = await runSelfReview({
				agentDir: options.agentDir,
				store,
				complete,
				now,
				timeoutMs: settings.maxTriageMs,
			});
			ctx.modelCalls += review.calls;
			store.setCursor(SELF_REVIEW_KEY, toStored(now), now);
			store.event({
				now,
				actor: "system",
				action: review.ok ? "self_review" : "self_review_error",
				runId,
				detail: { calls: review.calls, error: review.error ?? "" },
			});
			const models = options.models?.() ?? loadModels(options.agentDir);
			const moodChanged = review.ok && Boolean(review.mood) && review.mood !== review.previousMood;
			// The daily fallback must still run when the self-review model fails.
			if (models.portrait.auto && (moodChanged || portraitDue(options.agentDir, now))) {
				const portrait = await refreshPortrait(options.agentDir, {
					now,
					reason: moodChanged ? "mood" : "daily",
					mood: review.ok ? review.mood : undefined,
				});
				portraitRefreshed = portrait.ok;
				store.event({
					now,
					actor: "system",
					action: portrait.ok ? "portrait_refresh" : "portrait_error",
					runId,
					detail: { mood: review.mood ?? "", url: portrait.url ?? "", error: portrait.error ?? "" },
				});
			}
		} catch (error) {
			store.setCursor(SELF_REVIEW_KEY, toStored(now), now);
			store.event({
				now,
				actor: "system",
				action: "self_review_error",
				runId,
				detail: { error: error instanceof Error ? error.message : String(error) },
			});
		}
	}
	// 0d. A refreshed portrait gets its short loop on a later tick, so one tick never waits twice.
	if (!options.snapshots && !options.mockTriage && !portraitRefreshed) {
		try {
			const loop = await maybeRefreshPortraitLoop(options.agentDir, { now, timeoutMs: 120_000 });
			if (!loop.skipped) {
				store.event({
					now,
					actor: "system",
					action: loop.ok ? "portrait_loop_refresh" : "portrait_loop_error",
					runId,
					detail: { url: loop.url ?? "", error: loop.error ?? "" },
				});
			}
		} catch {
			// Loop generation is optional; never fail the tick over it.
		}
	}
}
