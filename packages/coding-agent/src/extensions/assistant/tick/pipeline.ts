/**
 * One tick pipeline: gates → preflight → probe → ingest/write-backs → triage → notification
 * policy → cleanup → finalized run. The run row is finished even when a stage throws.
 */

import { resolveTickRole } from "../../mirror/role.ts";
import { formatLocalIso, toStored, ulid } from "../../time.ts";
import { maybeSendScheduledBrief } from "../daily-brief-delivery.ts";
import type { TickOutput } from "../types.ts";
import { toView } from "../view.ts";
import {
	createTickContext,
	EXIT_DEGRADED,
	EXIT_FATAL,
	EXIT_OK,
	EXIT_SKIPPED,
	PAUSED_KEY,
	type TickOptions,
} from "./context.ts";
import { runIngest } from "./stages/ingest.ts";
import { runNotify } from "./stages/notify.ts";
import { runPreflight } from "./stages/preflight.ts";
import { runProbe } from "./stages/probe.ts";
import { runTriageStage } from "./stages/triage.ts";

export async function runTickPipeline(options: TickOptions): Promise<TickOutput> {
	const { store, settings, now } = options;
	const force = options.force === true;
	const runId = store.startRun(now, options.trigger);
	const ctx = createTickContext(options, runId);
	let finished = false;

	const finish = (batch: TickOutput["batch"], exitCode: number, decisionReason: string): TickOutput => {
		const finishedAt = new Date(Math.max(Date.now(), now.getTime()));
		const candidates = Object.values(ctx.probes).reduce((sum, probe) => sum + (probe.candidates ?? 0), 0);
		store.finishRun(runId, {
			finishedAt,
			probes: ctx.probes,
			candidates,
			modelCalls: ctx.modelCalls,
			decision: batch ? "report" : "silent",
			reason: decisionReason,
			batchId: batch?.id ?? null,
			error: ctx.errorText,
			truncated: ctx.truncated,
			fallback: ctx.fallback,
			exitCode,
		});
		finished = true;
		return {
			schema: 1,
			run_id: runId,
			started_at: ctx.startedAt,
			finished_at: formatLocalIso(finishedAt),
			trigger: options.trigger,
			probes: ctx.probes,
			model_calls: ctx.modelCalls,
			decision: batch ? "report" : "silent",
			reason: decisionReason,
			batch,
			degraded: ctx.degraded,
			exit_code: exitCode,
			pending: store.visibleCounts().pending,
		};
	};

	try {
		if (options.skipReason) return finish(null, EXIT_SKIPPED, options.skipReason);
		if (!settings.enabled && !force) return finish(null, EXIT_SKIPPED, "assistant disabled");
		const pausedUntil = store.getCursor(PAUSED_KEY);
		if (pausedUntil && pausedUntil > toStored(now) && !force) {
			return finish(null, EXIT_SKIPPED, `paused until ${formatLocalIso(new Date(pausedUntil))}`);
		}
		// Single-writer failover: a standby machine must not probe, notify or auto-handle. `force` does
		// not bypass this; the lease/role check is machine-state, not a user preference.
		if (!options.fleetManaged) {
			const role = await resolveTickRole({ agentDir: options.agentDir, now: now.getTime() });
			if (!role.primary) return finish(null, EXIT_SKIPPED, `standby: ${role.note}`);
		}

		await runPreflight(ctx);
		const snapshots = await runProbe(ctx);
		const triageQueue = await runIngest(ctx, snapshots);
		await runTriageStage(ctx, triageQueue);
		const { batchItems, held, quiet } = runNotify(ctx);

		// Daily brief: a chat summary at the configured morning/evening times, once per period per day.
		try {
			await maybeSendScheduledBrief({ agentDir: options.agentDir, store, settings, now, runId });
		} catch (error) {
			ctx.degraded.push("briefing");
			store.event({
				now,
				actor: "system",
				action: "tick_stage_error",
				runId,
				detail: { stage: "briefing", error: error instanceof Error ? error.message : String(error) },
			});
		}

		const batch =
			batchItems.length > 0
				? { id: batchItems[0].batch_id ?? `b_${ulid(now)}`, items: batchItems.map(toView) }
				: null;
		let finalReason: string;
		if (batch) finalReason = ctx.reason || `${batch.items.length} 条需要处理`;
		else if (held) finalReason = ctx.reason ? `${ctx.reason}（暂缓：${held}）` : `暂缓：${held}`;
		else if (ctx.reason) finalReason = ctx.reason;
		else if (triageQueue.length === 0) finalReason = quiet ? "静默时段，候选已入库" : "没有新候选";
		else finalReason = "没有需要打扰的事";
		const exitCode = ctx.degraded.length > 0 ? EXIT_DEGRADED : !batch && quiet ? EXIT_SKIPPED : EXIT_OK;
		return finish(batch, exitCode, finalReason);
	} catch (error) {
		if (!finished) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.errorText = `tick failed: ${message}`;
			try {
				finish(null, EXIT_FATAL, ctx.errorText);
			} catch {
				// Preserve the original error; a broken finish cannot be repaired here.
			}
		}
		throw error;
	}
}
