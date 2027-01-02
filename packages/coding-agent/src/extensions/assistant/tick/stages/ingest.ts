/**
 * Ingest one probe result: merge candidates, touch/reopen/insert rows, auto-close what a complete
 * snapshot no longer reports, expire/unsnooze/unmute, and collect the triage queue. All item writes
 * happen in one transaction; source write-backs run afterwards so one slow source cannot block the
 * rest of the tick.
 */

import { DAY, inQuietHours, parseDue, toStored } from "../../../time.ts";
import { DOWNRANK_WINDOW_DAYS, downrankedStreams, streamKey } from "../../downrank.ts";
import { absorbExistingDuplicates, findOpenDuplicateCanonical, recordDuplicateMerge } from "../../duplicates.ts";
import { isColleagueEmailPayload } from "../../email-meta.ts";
import { mergeCandidates, SYSTEM_SERVER, SYSTEM_STREAM, sortCandidates } from "../../sources/index.ts";
import type { Candidate, ItemRow, ResolveWriter, SourceSnapshot } from "../../types.ts";
import { ACTIVE_STATES as ACTIVE, CLOSED_STATES as CLOSED, OPEN_STATES as OPEN } from "../../types.ts";
import { parsePayload } from "../../view.ts";
import type { TickContext } from "../context.ts";
import { aliveByStream, dueWindowOpen, expiresAtOf, healthCandidates, shouldReopen } from "../policy.ts";

function candidateKey(server: string, stream: string, itemKey: string): string {
	return `${server}\u0000${stream}\u0000${itemKey}`;
}

export async function runIngest(ctx: TickContext, snapshots: SourceSnapshot[]): Promise<ItemRow[]> {
	const { store, settings, now, runId } = ctx;
	const force = ctx.options.force === true;
	const triageQueue: ItemRow[] = [];
	const writeBacks: {
		server: string;
		writer: ResolveWriter;
		stream: string;
		id: string;
		action: "done" | "cancel";
	}[] = [];
	// A stream the user keeps muting/deleting loses the bubble; new items go to the ignored group.
	const downranked = new Map(
		downrankedStreams(store.streamSignals(new Date(now.getTime() - DOWNRANK_WINDOW_DAYS * DAY))).map((signal) => [
			streamKey(signal.server, signal.stream),
			signal,
		]),
	);
	store.transaction(() => {
		absorbExistingDuplicates(store, now, runId);
		const health = healthCandidates(store, snapshots, now, settings.assistantName?.trim() || "ton");
		const systemItems = health;
		const systemSnapshot: SourceSnapshot = {
			server: SYSTEM_SERVER,
			kind: "system",
			ok: true,
			ms: 0,
			scope: [{ stream: SYSTEM_STREAM, complete: true, fresh: true }],
			candidates: systemItems,
		};
		const candidates = mergeCandidates([...snapshots, systemSnapshot]);
		const directByKey = new Map<string, Candidate>();
		for (const candidate of candidates) {
			if (candidate.direct) {
				directByKey.set(candidateKey(candidate.server, candidate.stream, candidate.itemKey), candidate);
			}
			const existing = store.findByKey(candidate.server, candidate.stream, candidate.itemKey);
			if (existing && OPEN.includes(existing.state)) {
				store.touchItem(existing, candidate, now);
				// Explicit tasks skip triage once eligible, but they still honor remind.before_hours:
				// a task with a future due window stays `new` until the window opens, then reports
				// directly instead of being judged "not yet due" and buried.
				if (existing.state === "new" && candidate.direct === true && dueWindowOpen(existing, now)) {
					store.updateItem(existing.id, {
						why: String(candidate.payload.why ?? existing.why),
						reported_at: toStored(now),
					});
					store.setState(existing.id, { to: "reported", now, actor: "system", reason: "direct", runId });
				}
				continue;
			}
			// A duplicate key merged into another open item stays merged until that canonical closes.
			const alias = store.findDuplicate(candidate.server, candidate.stream, candidate.itemKey);
			if (alias) {
				const canonical = store.getItem(alias.canonical_id);
				if (canonical && OPEN.includes(canonical.state)) {
					recordDuplicateMerge(store, canonical, candidate, now, runId);
					continue;
				}
				store.deleteDuplicate(candidate.server, candidate.stream, candidate.itemKey);
			}
			if (existing) {
				// A closed row with a new event is a new occurrence; unchanged means stay closed.
				if (!CLOSED.includes(existing.state) || !shouldReopen(candidate, existing)) continue;
				store.setState(existing.id, {
					to: "new",
					now,
					actor: "system",
					reason: "reopened",
					runId,
					action: "reopen",
				});
				store.touchItem(store.getItem(existing.id)!, candidate, now);
				continue;
			}
			if (
				candidate.urgencyHint !== "P0" &&
				store.mutedUntil(candidate.server, candidate.stream, candidate.itemKey, now)
			) {
				store.event({
					now,
					actor: "system",
					action: "suppressed_muted",
					runId,
					detail: { server: candidate.server, stream: candidate.stream, key: candidate.itemKey },
				});
				continue;
			}
			const canonical = findOpenDuplicateCanonical(store, candidate, now);
			if (canonical) {
				recordDuplicateMerge(store, canonical, candidate, now, runId);
				continue;
			}
			const item = store.insertItem(candidate, now, runId);
			const downrank = downranked.get(streamKey(candidate.server, candidate.stream));
			if (downrank && candidate.urgencyHint !== "P0" && !isColleagueEmailPayload(candidate.payload)) {
				store.updateItem(item.id, {
					why: String(candidate.payload.why ?? "") || "该来源近期被多次静默或删除，已自动降级",
				});
				store.setState(item.id, { to: "ignored", now, actor: "system", reason: "downrank", runId });
				store.event({
					now,
					actor: "system",
					action: "downranked",
					itemId: item.id,
					runId,
					detail: {
						server: downrank.server,
						stream: downrank.stream,
						notified: downrank.notified,
						negative: downrank.negative,
					},
				});
				continue;
			}
			if (candidate.direct && dueWindowOpen(item, now)) {
				store.updateItem(item.id, { why: String(candidate.payload.why ?? ""), reported_at: toStored(now) });
				store.setState(item.id, { to: "reported", now, actor: "system", runId, reason: "direct" });
			}
		}

		// Close what a complete, fresh snapshot no longer reports.
		for (const snapshot of [...snapshots, systemSnapshot]) {
			if (!snapshot.ok || snapshot.skipped) continue;
			const alive = aliveByStream(snapshot);
			for (const scope of snapshot.scope) {
				if (!scope.complete || !scope.fresh) continue;
				const keys = alive.get(scope.stream) ?? new Set<string>();
				for (const item of store.listByStates(OPEN, { server: snapshot.server, stream: scope.stream })) {
					if (keys.has(item.item_key)) continue;
					store.setState(item.id, {
						to: "done",
						now,
						actor: "system",
						reason: scope.stream === SYSTEM_STREAM ? "recovered" : "resolved",
						runId,
					});
				}
			}
		}

		// A deadline item that triage parked as ignored must come back when its due time arrives.
		// Re-surface it once per due_at: explicit (direct) tasks return straight to the inbox
		// without triage, everything else gets one fresh triage pass.
		for (const item of store.listByStates(["ignored"])) {
			const payload = parsePayload(item);
			const due = parseDue(payload.due_at);
			if (!due || due.getTime() > now.getTime()) continue;
			const dueKey = typeof payload.due_at === "string" ? payload.due_at : due.toISOString();
			if (store.dueResurfaced(item.id, dueKey)) continue;
			const candidate = directByKey.get(candidateKey(item.server, item.stream, item.item_key));
			const direct = candidate?.direct === true;
			store.event({
				now,
				actor: "system",
				action: "due_resurface",
				itemId: item.id,
				runId,
				detail: { due_at: dueKey, mode: direct ? "direct" : "triage" },
			});
			// Reaching the deadline is a fresh trigger: clear any older notification mark so a
			// cooldown/repeat window from a previous reminder cannot swallow the due reminder.
			if (item.notified_at !== null) store.updateItem(item.id, { notified_at: null });
			if (direct) {
				store.updateItem(item.id, {
					why: String(candidate?.payload.why ?? item.why),
					reported_at: toStored(now),
				});
				store.setState(item.id, { to: "reported", now, actor: "system", reason: "due_resurface", runId });
			} else {
				store.setState(item.id, { to: "new", now, actor: "system", reason: "due_resurface", runId });
			}
		}

		// Time-boxed items: the contract lets a source pick its own expiry.
		for (const item of store.listByStates(OPEN)) {
			const expiresAt = expiresAtOf(item);
			if (!expiresAt || expiresAt > toStored(now)) continue;
			const snapshot = snapshots.find((entry) => entry.server === item.server);
			if (snapshot?.resolve) {
				writeBacks.push({
					server: item.server,
					writer: snapshot.resolve,
					stream: item.stream,
					id: item.item_key,
					action: "cancel",
				});
			}
			store.setState(item.id, { to: "expired", now, actor: "system", reason: "expires_at", runId });
		}

		const at = toStored(now);
		for (const item of store.listByStates(["later"])) {
			if (item.snooze_until && item.snooze_until <= at) {
				store.setState(item.id, { to: "reported", now, actor: "system", reason: "snooze_expired", runId });
				store.updateItem(item.id, { notified_at: null });
			}
		}
		for (const item of store.listByStates(["muted"])) {
			if (item.muted_until && item.muted_until <= at) {
				// Muting only holds back bubbles; the item stays in the inbox and becomes eligible again.
				store.setState(item.id, { to: "reported", now, actor: "system", reason: "mute_expired", runId });
			}
		}
		const stale = toStored(new Date(now.getTime() - settings.expireDays * DAY));
		for (const item of store.listByStates(ACTIVE)) {
			if (item.last_seen_at < stale) {
				store.setState(item.id, { to: "expired", now, actor: "system", reason: "stale", runId });
			}
		}

		const quiet = !force && inQuietHours(now, settings.quietHours);
		const waiting = store
			.listByStates(["new"])
			.filter((item) => !quiet || item.urgency === "P0")
			.filter((item) => dueWindowOpen(item, now));
		const sorted = sortCandidates(
			waiting.map((item) => ({ item, urgencyHint: item.urgency, observedAt: item.first_seen_at })),
		).map((entry) => entry.item);
		ctx.truncated = sorted.length > settings.maxCandidates;
		triageQueue.push(...sorted.slice(0, settings.maxCandidates));
	});

	// Resolve write-backs run after the transaction; one source refusing or timing out never
	// prevents the others, and never blocks the rest of the tick.
	const writeBackResults = await Promise.allSettled(
		writeBacks.map(async (entry) => {
			try {
				const result = await entry.writer.write(entry.stream, entry.id, entry.action);
				if (!result.ok) {
					store.event({
						now,
						actor: "system",
						action: "resolve_failed",
						runId,
						detail: { server: entry.server, stream: entry.stream, key: entry.id, error: result.message ?? "" },
					});
				}
			} catch (error) {
				store.event({
					now,
					actor: "system",
					action: "resolve_failed",
					runId,
					detail: {
						server: entry.server,
						stream: entry.stream,
						key: entry.id,
						error: error instanceof Error ? error.message : String(error),
					},
				});
				throw error;
			}
		}),
	);
	if (writeBackResults.some((result) => result.status === "rejected")) ctx.degraded.push("writeback");
	return triageQueue;
}
