/**
 * Pre-tick housekeeping: collector sync, daily profile analysis requests and the weekly
 * self-review (including the daily portrait fallback). Runs before the probe; model calls made
 * here count against the run.
 */

import { readCollectorStatus } from "../../../collector/service.ts";
import { MINUTE } from "../../../time.ts";
import { COLLECTOR_SYNC_KEY, collectorSyncCursor, maybeSyncCollectors } from "../../archive-sync.ts";
import { snapshotEvolutionCurrent } from "../../evolution-snapshots.ts";
import { explorationDue, markExplorationDone, markExplorationFailed, runExploration } from "../../exploration.ts";
import {
	markMemoryConsolidationDone,
	markMemoryConsolidationFailed,
	memoryConsolidationDue,
	runMemoryConsolidation,
} from "../../memory-consolidation.ts";
import { loadModels } from "../../models.ts";
import { portraitDue, refreshPortrait } from "../../portrait.ts";
import { markPortraitRefreshFailed, portraitNeedsRefresh, portraitRetryBlocked } from "../../portrait-flags.ts";
import { maybeRequestProfileAnalysis } from "../../profile/analyze.ts";
import { syncCoreState } from "../../profile/core-sync.ts";
import { maybeRequestReview } from "../../review.ts";
import {
	markSelfReviewDone,
	markSelfReviewFailed,
	runSelfReview,
	selfReviewDue,
	selfReviewHotDue,
} from "../../self-review.ts";
import type { TickContext } from "../context.ts";

export async function runPreflight(ctx: TickContext): Promise<void> {
	const { store, settings, now, options, runId } = ctx;
	if (!options.snapshots) syncCoreState(options.agentDir, now);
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

	// 0c. Daily self-review: Shui revises her own self-model, no approval step.
	const dailySelfReviewDue = !options.snapshots && !options.mockTriage && selfReviewDue(store, now);
	const hotSelfReviewDue = !options.snapshots && !options.mockTriage && selfReviewHotDue(store, options.agentDir, now);
	const reviewRan = dailySelfReviewDue || hotSelfReviewDue;
	let reviewMoodChanged = false;
	let reviewAppearanceChanged = false;
	let reviewMood: string | undefined;
	if (reviewRan) {
		try {
			snapshotEvolutionCurrent(options.agentDir, "goals", "daily");
			const review = await runSelfReview({
				agentDir: options.agentDir,
				store,
				now,
				timeoutMs: settings.maxTriageMs,
			});
			ctx.modelCalls += review.calls;
			const retry = review.ok ? undefined : markSelfReviewFailed(store, now);
			if (review.ok) markSelfReviewDone(store, now);
			store.event({
				now,
				actor: "system",
				action: review.ok ? "self_review" : "self_review_error",
				runId,
				detail: { calls: review.calls, error: review.error ?? "", ...(retry ? { retry } : {}) },
			});
			reviewMoodChanged = review.ok && Boolean(review.mood) && review.mood !== review.previousMood;
			reviewAppearanceChanged = review.ok && review.appearance_changed === true;
			reviewMood = review.ok ? review.mood : undefined;
		} catch (error) {
			const retry = markSelfReviewFailed(store, now);
			store.event({
				now,
				actor: "system",
				action: "self_review_error",
				runId,
				detail: { error: error instanceof Error ? error.message : String(error), retry },
			});
		}
	}

	// Portrait refresh covers self/identity edits from any entry point and the daily fallback.
	if (!options.snapshots && !options.mockTriage) {
		const models = options.models?.() ?? loadModels(options.agentDir);
		const dirty = portraitNeedsRefresh(options.agentDir);
		const wanted =
			reviewMoodChanged || reviewAppearanceChanged || dirty || (reviewRan && portraitDue(options.agentDir, now));
		if (models.portrait.auto && wanted && !portraitRetryBlocked(options.agentDir, now)) {
			const portrait = await refreshPortrait(options.agentDir, {
				now,
				reason: reviewAppearanceChanged || dirty ? "self-change" : reviewMoodChanged ? "mood" : "daily",
				mood: reviewMood,
			});
			const retry = portrait.ok
				? undefined
				: markPortraitRefreshFailed(options.agentDir, portrait.error ?? "未知错误", now);
			store.event({
				now,
				actor: "system",
				action: portrait.ok ? "portrait_refresh" : "portrait_error",
				runId,
				detail: {
					mood: reviewMood ?? "",
					url: portrait.url ?? "",
					error: portrait.error ?? "",
					...(retry ? { retry } : {}),
				},
			});
		}
	}

	// 0d. Daily memory/experience consolidation.
	if (!options.snapshots && !options.mockTriage && memoryConsolidationDue(store, now)) {
		try {
			const result = await runMemoryConsolidation({
				agentDir: options.agentDir,
				store,
				now,
				timeoutMs: settings.maxTriageMs,
			});
			ctx.modelCalls += result.calls;
			const retry = result.ok ? undefined : markMemoryConsolidationFailed(store, now);
			if (result.ok) markMemoryConsolidationDone(store, now);
			store.event({
				now,
				actor: "system",
				action: result.ok ? "memory_consolidation" : "memory_consolidation_error",
				runId,
				detail: {
					calls: result.calls,
					error: result.error ?? "",
					lessons: result.lessons ?? null,
					memory: result.memory ?? null,
					experience: result.experience ?? null,
					notes: result.notes ?? null,
					episodes: result.episodes ?? null,
					...(retry ? { retry } : {}),
				},
			});
		} catch (error) {
			const retry = markMemoryConsolidationFailed(store, now);
			store.event({
				now,
				actor: "system",
				action: "memory_consolidation_error",
				runId,
				detail: { error: error instanceof Error ? error.message : String(error), retry },
			});
		}
	}

	// 0e. Low-risk internal exploration every few days (read a little, optionally leave a private note).
	if (!options.snapshots && !options.mockTriage && explorationDue(store, now)) {
		try {
			const exploration = await runExploration({
				agentDir: options.agentDir,
				store,
				now,
				timeoutMs: Math.min(settings.maxTriageMs, 45_000),
			});
			ctx.modelCalls += exploration.calls;
			const retry = exploration.ok ? undefined : markExplorationFailed(store, now);
			if (exploration.ok) markExplorationDone(store, now);
			store.event({
				now,
				actor: "system",
				action: exploration.ok ? "exploration" : "exploration_error",
				runId,
				detail: {
					calls: exploration.calls,
					notes: exploration.notes ?? 0,
					error: exploration.error ?? "",
					...(retry ? { retry } : {}),
				},
			});
		} catch (error) {
			const retry = markExplorationFailed(store, now);
			store.event({
				now,
				actor: "system",
				action: "exploration_error",
				runId,
				detail: { error: error instanceof Error ? error.message : String(error), retry },
			});
		}
	}
}
