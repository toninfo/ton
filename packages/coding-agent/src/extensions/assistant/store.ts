import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { transaction } from "../sqlite.ts";
import { DAY, startOfLocalDay, toStored, ulid } from "../time.ts";
import { openAssistantDb } from "./db.ts";
import { getStateDbPath } from "./paths.ts";
import {
	type Candidate,
	CLOSED_STATES as CLOSED,
	type ItemRow,
	type ItemState,
	type Suggested,
	type Urgency,
} from "./types.ts";

export type Actor = "system" | "model" | "user" | "desktop" | "tui" | "agent";

export interface DuplicateRow {
	server: string;
	stream: string;
	item_key: string;
	canonical_id: string;
	title: string;
	context: string;
	observed_at: string;
	first_seen_at: string;
	last_seen_at: string;
}

export interface EventRow {
	id: number;
	ts: string;
	run_id: number | null;
	item_id: string | null;
	actor: Actor;
	action: string;
	detail: string | null;
}

export interface OutboundMailRow {
	id: number;
	ts: string;
	item_id: string | null;
	account: string;
	from_addr: string;
	to_addrs: string;
	cc_addrs: string | null;
	subject: string;
	body_sha256: string;
	body_preview: string | null;
	dedupe_key: string;
	message_id: string | null;
	reason: string | null;
}

export interface RunRow {
	id: number;
	started_at: string;
	finished_at: string | null;
	trigger: string;
	probes: string | null;
	candidates: number;
	model_calls: number;
	decision: string | null;
	reason: string | null;
	batch_id: string | null;
	error: string | null;
	truncated: number;
	fallback: number;
	exit_code: number | null;
}

/** Previous state fields kept in ack events for audit. */
interface StateSnapshot {
	state: ItemState;
	snooze_until: string | null;
	muted_until: string | null;
	closed_at: string | null;
	close_reason: string | null;
}

export interface StateChange {
	to: ItemState;
	now: Date;
	actor: Actor;
	reason?: string;
	/** `later` → snooze_until, `muted` → muted_until. */
	until?: Date;
	runId?: number;
	/** Event name; defaults to `state`. */
	action?: string;
}

function placeholders(values: readonly unknown[]): string {
	return values.map(() => "?").join(", ");
}

/** The only writer of state.db. Every state change is logged to `events`. */
export class AssistantStore {
	readonly db: DatabaseSync;

	constructor(db: DatabaseSync) {
		this.db = db;
	}

	static open(agentDir: string): AssistantStore {
		return new AssistantStore(openAssistantDb(getStateDbPath(agentDir)));
	}

	close(): void {
		this.db.close();
	}

	transaction<T>(run: () => T): T {
		return transaction(this.db, run, "IMMEDIATE");
	}

	// cursors -----------------------------------------------------------------

	getCursor(key: string): string | undefined {
		const row = this.db.prepare("SELECT value FROM cursors WHERE key = ?").get(key) as { value: string } | undefined;
		return row?.value;
	}

	setCursor(key: string, value: string, now: Date): void {
		this.db
			.prepare(
				"INSERT INTO cursors(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			)
			.run(key, value, toStored(now));
	}

	deleteCursor(key: string): void {
		this.db.prepare("DELETE FROM cursors WHERE key = ?").run(key);
	}

	/** Mark all currently pending inbox items as seen. Newer pending items stay unread. */
	markInboxRead(now: Date): void {
		this.setCursor("inbox_read_at", toStored(now), now);
	}

	/** Pending items newer than the last inbox view; drives the tray blink. */
	pendingUnread(): number {
		const readAt = this.getCursor("inbox_read_at") ?? "";
		const row = this.db
			.prepare(
				`SELECT COUNT(*) AS n FROM items
				 WHERE state IN ('reported', 'working')
				   AND NOT (server = 'ton' AND stream = 'notify' AND json_extract(payload, '$.ref') IS NOT NULL)
				   AND COALESCE(reported_at, first_seen_at) > ?`,
			)
			.get(readAt) as { n: number } | undefined;
		return row?.n ?? 0;
	}

	// events ------------------------------------------------------------------

	event(entry: {
		now: Date;
		actor: Actor;
		action: string;
		itemId?: string;
		runId?: number;
		detail?: Record<string, unknown> | string;
	}): number {
		const detail =
			entry.detail === undefined
				? null
				: typeof entry.detail === "string"
					? entry.detail
					: JSON.stringify(entry.detail);
		const result = this.db
			.prepare("INSERT INTO events(ts, run_id, item_id, actor, action, detail) VALUES (?, ?, ?, ?, ?, ?)")
			.run(toStored(entry.now), entry.runId ?? null, entry.itemId ?? null, entry.actor, entry.action, detail);
		return Number(result.lastInsertRowid);
	}

	eventsForItem(itemId: string): EventRow[] {
		return this.db.prepare("SELECT * FROM events WHERE item_id = ? ORDER BY id").all(itemId) as unknown as EventRow[];
	}

	eventsForRun(runId: number): EventRow[] {
		return this.db.prepare("SELECT * FROM events WHERE run_id = ? ORDER BY id").all(runId) as unknown as EventRow[];
	}

	/** Whether a `due_resurface` was already logged for this exact due_at (one resurface per deadline). */
	dueResurfaced(itemId: string, dueAt: string): boolean {
		const rows = this.db
			.prepare("SELECT detail FROM events WHERE item_id = ? AND action = 'due_resurface'")
			.all(itemId) as unknown as { detail: string | null }[];
		for (const row of rows) {
			try {
				const detail = JSON.parse(row.detail ?? "{}") as { due_at?: unknown };
				if (detail.due_at === dueAt) return true;
			} catch {
				// Corrupt audit rows never block a deadline reminder.
			}
		}
		return false;
	}

	/**
	 * Coding-agent writebacks for one item, written after the given event id. `beforeId` bounds the
	 * window at the next launch, so a feed entry only shows the notes of its own round.
	 */
	notesForItem(itemId: string, afterId: number, beforeId?: number): EventRow[] {
		if (beforeId === undefined) {
			return this.db
				.prepare("SELECT * FROM events WHERE item_id = ? AND action = 'agent_note' AND id > ? ORDER BY id")
				.all(itemId, afterId) as unknown as EventRow[];
		}
		return this.db
			.prepare("SELECT * FROM events WHERE item_id = ? AND action = 'agent_note' AND id > ? AND id < ? ORDER BY id")
			.all(itemId, afterId, beforeId) as unknown as EventRow[];
	}

	/** Soft-delete an activity entry: it leaves the feed, but notes, beats and dedupe still see it. */
	hideEvent(id: number): boolean {
		const result = this.db.prepare("UPDATE events SET hidden = 1 WHERE id = ?").run(id);
		return Number(result.changes) > 0;
	}

	// outbound mail -----------------------------------------------------------

	/** Mail sent since an ISO timestamp, oldest first. Used for duplicate detection and audit. */
	outboundMailSince(sinceIso: string): OutboundMailRow[] {
		return this.db
			.prepare("SELECT * FROM outbound_mail WHERE ts >= ? ORDER BY id")
			.all(sinceIso) as unknown as OutboundMailRow[];
	}

	recentOutboundMail(limit = 50): OutboundMailRow[] {
		const n = Math.max(1, Math.min(200, Math.trunc(limit)));
		return this.db
			.prepare("SELECT * FROM outbound_mail ORDER BY id DESC LIMIT ?")
			.all(n) as unknown as OutboundMailRow[];
	}

	recordOutboundMail(entry: {
		now: Date;
		itemId?: string;
		account: string;
		from: string;
		to: string[];
		cc: string[];
		subject: string;
		bodySha256: string;
		bodyPreview?: string;
		dedupeKey: string;
		messageId: string;
		reason?: string;
	}): number {
		const result = this.db
			.prepare(
				`INSERT INTO outbound_mail(ts, item_id, account, from_addr, to_addrs, cc_addrs, subject, body_sha256, body_preview, dedupe_key, message_id, reason)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				toStored(entry.now),
				entry.itemId ?? null,
				entry.account,
				entry.from,
				JSON.stringify(entry.to),
				entry.cc.length > 0 ? JSON.stringify(entry.cc) : null,
				entry.subject,
				entry.bodySha256,
				entry.bodyPreview?.slice(0, 1000) ?? null,
				entry.dedupeKey,
				entry.messageId,
				entry.reason ?? null,
			);
		return Number(result.lastInsertRowid);
	}

	// items -------------------------------------------------------------------

	getItem(id: string): ItemRow | undefined {
		return this.db.prepare("SELECT * FROM items WHERE id = ?").get(id) as ItemRow | undefined;
	}

	/** Exact id, or a unique prefix / suffix of at least 6 characters. */
	resolveItemId(ref: string): ItemRow | undefined {
		const exact = this.getItem(ref);
		if (exact) return exact;
		if (ref.length < 6) return undefined;
		const rows = this.db
			.prepare("SELECT * FROM items WHERE id LIKE ? OR id LIKE ? LIMIT 2")
			.all(`${ref}%`, `%${ref}`) as unknown as ItemRow[];
		return rows.length === 1 ? rows[0] : undefined;
	}

	findByKey(server: string, stream: string, itemKey: string): ItemRow | undefined {
		return this.db
			.prepare("SELECT * FROM items WHERE server = ? AND stream = ? AND item_key = ?")
			.get(server, stream, itemKey) as ItemRow | undefined;
	}

	findDuplicate(server: string, stream: string, itemKey: string): DuplicateRow | undefined {
		return this.db
			.prepare("SELECT * FROM item_duplicates WHERE server = ? AND stream = ? AND item_key = ?")
			.get(server, stream, itemKey) as DuplicateRow | undefined;
	}

	recordDuplicate(entry: {
		server: string;
		stream: string;
		itemKey: string;
		canonicalId: string;
		title: string;
		context: string;
		observedAt: string;
		now: Date;
	}): void {
		const stamp = toStored(entry.now);
		this.db
			.prepare(
				`INSERT INTO item_duplicates(server, stream, item_key, canonical_id, title, context, observed_at, first_seen_at, last_seen_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(server, stream, item_key) DO UPDATE SET
				   canonical_id = excluded.canonical_id,
				   title = excluded.title,
				   context = excluded.context,
				   observed_at = excluded.observed_at,
				   last_seen_at = excluded.last_seen_at`,
			)
			.run(
				entry.server,
				entry.stream,
				entry.itemKey,
				entry.canonicalId,
				entry.title.slice(0, 500),
				entry.context.slice(0, 500),
				entry.observedAt,
				stamp,
				stamp,
			);
	}

	deleteDuplicate(server: string, stream: string, itemKey: string): void {
		this.db
			.prepare("DELETE FROM item_duplicates WHERE server = ? AND stream = ? AND item_key = ?")
			.run(server, stream, itemKey);
	}

	/** Recent items for same-source event stream counting. */
	occurrenceRows(sinceIso: string): Array<{
		id: string;
		server: string;
		stream: string;
		title: string;
		first_seen_at: string;
		last_seen_at: string;
		closed_at: string | null;
	}> {
		return this.db
			.prepare(
				`SELECT id, server, stream, title, first_seen_at, last_seen_at, closed_at
				   FROM items
				  WHERE state NOT IN ('deleted', 'dropped')
				    AND server NOT IN ('legacy')
				    AND COALESCE(closed_at, last_seen_at) >= ?`,
			)
			.all(sinceIso) as Array<{
			id: string;
			server: string;
			stream: string;
			title: string;
			first_seen_at: string;
			last_seen_at: string;
			closed_at: string | null;
		}>;
	}

	/** How often each experience rule was injected into an auto-task prompt. */
	experienceUsage(): Map<string, { hits: number; lastUsedAt: string }> {
		const result = new Map<string, { hits: number; lastUsedAt: string }>();
		const rows = this.db
			.prepare(
				`SELECT je.value AS id, COUNT(*) AS n, MAX(e.ts) AS last_ts
				   FROM events e, json_each(e.detail, '$.experience_ids') je
				  WHERE e.action = 'auto_context'
				    AND e.detail IS NOT NULL
				    AND json_type(e.detail, '$.experience_ids') = 'array'
				  GROUP BY je.value`,
			)
			.all() as Array<{ id: string; n: number; last_ts: string }>;
		for (const row of rows) {
			if (typeof row.id !== "string" || !row.id) continue;
			result.set(row.id, { hits: Number(row.n) || 0, lastUsedAt: row.last_ts });
		}
		return result;
	}

	/** Items whose newest agent note is a failed verification, with any structured checks. */
	latestVerificationFailures(
		itemIds: readonly string[],
	): Map<string, { message: string; checks: Array<{ item: string; status: string; reason?: string }> }> {
		const result = new Map<
			string,
			{ message: string; checks: Array<{ item: string; status: string; reason?: string }> }
		>();
		for (let index = 0; index < itemIds.length; index += 100) {
			const chunk = itemIds.slice(index, index + 100);
			const rows = this.db
				.prepare(
					`SELECT e.item_id AS id, e.detail AS detail FROM events e
					  WHERE e.action = 'agent_note'
					    AND e.item_id IN (${placeholders(chunk)})
					    AND e.id = (
					      SELECT MAX(x.id) FROM events x
					       WHERE x.item_id = e.item_id AND x.action = 'agent_note'
					    )
					    AND json_extract(e.detail, '$.verified') = 1
					    AND json_extract(e.detail, '$.status') IN ('blocked', 'waiting_user')`,
				)
				.all(...chunk) as Array<{ id: string; detail: string | null }>;
			for (const row of rows) {
				let message = "";
				const checks: Array<{ item: string; status: string; reason?: string }> = [];
				try {
					const detail = JSON.parse(row.detail ?? "{}") as Record<string, unknown>;
					message = typeof detail.message === "string" ? detail.message : "";
					if (Array.isArray(detail.checks)) {
						for (const raw of detail.checks) {
							if (!raw || typeof raw !== "object") continue;
							const entry = raw as Record<string, unknown>;
							const itemText = typeof entry.item === "string" ? entry.item.trim() : "";
							if (!itemText) continue;
							const status = entry.status === "passed" || entry.status === "failed" ? entry.status : "unknown";
							const reason =
								typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim() : undefined;
							checks.push({ item: itemText, status, ...(reason ? { reason } : {}) });
							if (checks.length >= 20) break;
						}
					}
				} catch {
					// Malformed note details are ignored.
				}
				result.set(row.id, { message, checks });
			}
		}
		return result;
	}

	listDuplicatesFor(canonicalIds: readonly string[]): Map<string, DuplicateRow[]> {
		const result = new Map<string, DuplicateRow[]>();
		if (canonicalIds.length === 0) return result;
		for (let index = 0; index < canonicalIds.length; index += 100) {
			const chunk = canonicalIds.slice(index, index + 100);
			const rows = this.db
				.prepare(
					`SELECT * FROM item_duplicates WHERE canonical_id IN (${placeholders(chunk)}) ORDER BY last_seen_at`,
				)
				.all(...chunk) as unknown as DuplicateRow[];
			for (const row of rows) {
				const list = result.get(row.canonical_id) ?? [];
				list.push(row);
				result.set(row.canonical_id, list);
			}
		}
		return result;
	}

	listByKey(server: string, stream: string, itemKey: string, states: readonly ItemState[]): ItemRow[] {
		return this.db
			.prepare(
				`SELECT * FROM items WHERE server = ? AND stream = ? AND item_key = ? AND state IN (${placeholders(states)}) ORDER BY first_seen_at`,
			)
			.all(server, stream, itemKey, ...states) as unknown as ItemRow[];
	}

	listByStates(states: readonly ItemState[], filter: { server?: string; stream?: string } = {}): ItemRow[] {
		const params: SQLInputValue[] = [...states];
		let sql = `SELECT * FROM items WHERE state IN (${placeholders(states)})`;
		if (filter.server) {
			sql += " AND server = ?";
			params.push(filter.server);
		}
		if (filter.stream) {
			sql += " AND stream = ?";
			params.push(filter.stream);
		}
		sql += " ORDER BY urgency, COALESCE(reported_at, first_seen_at) DESC";
		return this.db.prepare(sql).all(...params) as unknown as ItemRow[];
	}

	/** Recently closed items, newest first. `id DESC` keeps paging stable when timestamps tie. */
	listHistory(limit: number, offset = 0, query?: string): ItemRow[] {
		const q = query?.trim();
		if (!q) {
			return this.db
				.prepare(
					`SELECT * FROM items WHERE state IN (${placeholders(CLOSED)}) ORDER BY COALESCE(closed_at, last_seen_at) DESC, id DESC LIMIT ? OFFSET ?`,
				)
				.all(...CLOSED, limit, offset) as unknown as ItemRow[];
		}
		const like = `%${q}%`;
		return this.db
			.prepare(
				`SELECT * FROM items WHERE state IN (${placeholders(CLOSED)})
				   AND (id LIKE ? OR title LIKE ? OR why LIKE ? OR context LIKE ? OR server LIKE ? OR stream LIKE ?)
				 ORDER BY COALESCE(closed_at, last_seen_at) DESC, id DESC LIMIT ? OFFSET ?`,
			)
			.all(...CLOSED, like, like, like, like, like, like, limit, offset) as unknown as ItemRow[];
	}

	insertItem(candidate: Candidate, now: Date, runId?: number): ItemRow {
		const id = `itm_${ulid(now)}`;
		const at = toStored(now);
		this.db
			.prepare(
				`INSERT INTO items(id, server, stream, item_key, title, why, context, urgency, state, suggested, payload, first_seen_at, last_seen_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`,
			)
			.run(
				id,
				candidate.server,
				candidate.stream,
				candidate.itemKey,
				candidate.title,
				"",
				candidate.context,
				candidate.urgencyHint,
				candidate.suggested,
				JSON.stringify({ ...candidate.payload, observedAt: candidate.observedAt }),
				at,
				at,
			);
		this.event({
			now,
			actor: "system",
			action: "created",
			itemId: id,
			runId,
			detail: { server: candidate.server, stream: candidate.stream, key: candidate.itemKey },
		});
		return this.getItem(id)!;
	}

	/** Seen again: refresh the snapshot. Titles stay as triage wrote them once reported. */
	touchItem(item: ItemRow, candidate: Candidate, now: Date): void {
		const keepTitle = item.state !== "new" && item.state !== "dropped" && item.state !== "ignored";
		this.db
			.prepare("UPDATE items SET last_seen_at = ?, payload = ?, context = ?, title = ? WHERE id = ?")
			.run(
				toStored(now),
				JSON.stringify({ ...candidate.payload, observedAt: candidate.observedAt }),
				candidate.context,
				keepTitle ? item.title : candidate.title,
				item.id,
			);
	}

	updateItem(
		id: string,
		fields: Partial<{
			title: string;
			why: string;
			urgency: Urgency;
			suggested: Suggested;
			auto_kind: "agent" | "draft" | null;
			needs_approval: number;
			needs_answer: number;
			reported_at: string | null;
			notified_at: string | null;
			batch_id: string | null;
		}>,
	): void {
		const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
		if (entries.length === 0) return;
		const sql = `UPDATE items SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`;
		this.db.prepare(sql).run(...entries.map(([, value]) => value as SQLInputValue), id);
	}

	/** Move an item to another state, logging the previous fields for audit. */
	setState(id: string, change: StateChange): ItemRow {
		const item = this.getItem(id);
		if (!item) throw new Error(`unknown item ${id}`);
		// Tombstones are terminal. An autoHandle that finishes after the user deleted the card must
		// not revive it (or attach a new state to a row no list shows).
		if (item.state === "deleted") return item;
		const prev: StateSnapshot = {
			state: item.state,
			snooze_until: item.snooze_until,
			muted_until: item.muted_until,
			closed_at: item.closed_at,
			close_reason: item.close_reason,
		};
		const at = toStored(change.now);
		const next: StateSnapshot = {
			state: change.to,
			snooze_until: change.to === "later" && change.until ? toStored(change.until) : null,
			muted_until: change.to === "muted" && change.until ? toStored(change.until) : null,
			closed_at: CLOSED.includes(change.to) ? at : null,
			close_reason: CLOSED.includes(change.to) ? (change.reason ?? null) : null,
		};
		// Interaction flags belong to one occurrence: a new/reopened item starts without a pending
		// question or approval, working owns the item, and a closed item has nothing left to answer.
		const clearInteraction = change.to === "new" || change.to === "working" || CLOSED.includes(change.to);
		this.db
			.prepare(
				`UPDATE items SET state = ?, snooze_until = ?, muted_until = ?, closed_at = ?, close_reason = ?,
				   needs_approval = CASE WHEN ? THEN 0 ELSE needs_approval END,
				   needs_answer = CASE WHEN ? THEN 0 ELSE needs_answer END
				 WHERE id = ?`,
			)
			.run(
				next.state,
				next.snooze_until,
				next.muted_until,
				next.closed_at,
				next.close_reason,
				clearInteraction ? 1 : 0,
				clearInteraction ? 1 : 0,
				id,
			);
		this.event({
			now: change.now,
			actor: change.actor,
			action: change.action ?? "state",
			itemId: id,
			runId: change.runId,
			detail: { from: prev.state, to: change.to, reason: change.reason ?? null, prev },
		});
		return this.getItem(id)!;
	}

	/**
	 * Tombstone the card. The row stays behind so the unique `(server, stream, item_key)` index keeps
	 * swallowing the same source thing; `cleanup()` deliberately never purges it.
	 */
	deleteItem(id: string, now: Date, actor: Actor): ItemRow {
		const item = this.getItem(id);
		if (!item) throw new Error(`unknown item ${id}`);
		this.db
			.prepare(
				"UPDATE items SET state = 'deleted', snooze_until = NULL, muted_until = NULL, closed_at = ?, close_reason = 'deleted', needs_approval = 0, needs_answer = 0 WHERE id = ?",
			)
			.run(toStored(now), id);
		this.event({ now, actor, action: "delete", itemId: id, detail: { from: item.state } });
		return this.getItem(id)!;
	}

	/** Whether the user muted this source item and the mute still runs. */
	mutedUntil(server: string, stream: string, itemKey: string, now: Date): string | undefined {
		const row = this.db
			.prepare(
				"SELECT MAX(muted_until) AS until FROM items WHERE server = ? AND stream = ? AND item_key = ? AND muted_until > ?",
			)
			.get(server, stream, itemKey, toStored(now)) as { until: string | null } | undefined;
		return row?.until ?? undefined;
	}

	/** Non-P0 items shown in a bubble since local midnight. */
	countNotifiedToday(now: Date): number {
		const row = this.db
			.prepare("SELECT COUNT(*) AS n FROM items WHERE notified_at >= ? AND urgency != 'P0'")
			.get(toStored(startOfLocalDay(now))) as { n: number };
		return row.n;
	}

	lastNotifiedAt(): string | undefined {
		const row = this.db.prepare("SELECT MAX(notified_at) AS at FROM items").get() as { at: string | null };
		return row.at ?? undefined;
	}

	counts(): Record<string, number> {
		const rows = this.db.prepare("SELECT state, COUNT(*) AS n FROM items GROUP BY state").all() as unknown as {
			state: string;
			n: number;
		}[];
		const byState = Object.fromEntries(rows.map((row) => [row.state, row.n]));
		return {
			/** Actionable now; drives the tray dot. */
			pending: (byState.reported ?? 0) + (byState.working ?? 0),
			/** Everything the inbox lists: snoozed, muted and triage-ignored items included. */
			open:
				(byState.reported ?? 0) +
				(byState.working ?? 0) +
				(byState.later ?? 0) +
				(byState.muted ?? 0) +
				(byState.ignored ?? 0),
			reported: byState.reported ?? 0,
			working: byState.working ?? 0,
			later: byState.later ?? 0,
			muted: byState.muted ?? 0,
			ignored: byState.ignored ?? 0,
			new: byState.new ?? 0,
		};
	}

	/**
	 * Counts for the user-visible inbox. `ton/notify` rows with a `ref` are flow updates shown
	 * inside a task's card, not separate inbox rows; counting them makes the tray and tab disagree
	 * with the list.
	 */
	visibleCounts(): Record<string, number> {
		const counts = this.counts();
		const hidden = this.db
			.prepare(
				`SELECT state, COUNT(*) AS n FROM items
				 WHERE state IN ('reported', 'working', 'later', 'muted', 'ignored')
				   AND server = 'ton' AND stream = 'notify'
				   AND json_extract(payload, '$.ref') IS NOT NULL
				 GROUP BY state`,
			)
			.all() as Array<{ state: string; n: number }>;
		for (const row of hidden) {
			counts[row.state] = Math.max(0, (counts[row.state] ?? 0) - row.n);
			if (row.state === "reported" || row.state === "working") {
				counts.pending = Math.max(0, (counts.pending ?? 0) - row.n);
			}
			counts.open = Math.max(0, (counts.open ?? 0) - row.n);
		}
		counts.pending_unread = this.pendingUnread();
		return counts;
	}

	/**
	 * Per (server, stream) feedback counts inside the window: `notified` bubbles and `negative`
	 * user corrections (mute, not-mine, or deleting an item that was still actionable). Deleting
	 * already-ignored history is cleanup, not feedback, and must not downrank the source.
	 */
	streamSignals(since: Date): { server: string; stream: string; notified: number; negative: number }[] {
		return this.db
			.prepare(
				`SELECT items.server AS server, items.stream AS stream,
				        SUM(CASE WHEN events.action = 'notified' THEN 1 ELSE 0 END) AS notified,
				        SUM(CASE WHEN (events.action = 'delete'
				                    AND json_extract(events.detail, '$.from') IN ('reported', 'working', 'later', 'muted'))
				                   OR (events.action = 'ack' AND (
				                        json_extract(events.detail, '$.to') = 'muted'
				                     OR json_extract(events.detail, '$.reason') = 'not_mine'))
				                 THEN 1 ELSE 0 END) AS negative
				   FROM events JOIN items ON items.id = events.item_id
				  WHERE events.ts >= ? AND items.server NOT IN ('system', 'legacy')
				  AND NOT (items.server = 'ton' AND items.stream = 'notify')
				  GROUP BY items.server, items.stream
				  ORDER BY negative DESC`,
			)
			.all(toStored(since)) as unknown as { server: string; stream: string; notified: number; negative: number }[];
	}

	// runs --------------------------------------------------------------------

	startRun(now: Date, trigger: string): number {
		const result = this.db.prepare("INSERT INTO runs(started_at, trigger) VALUES (?, ?)").run(toStored(now), trigger);
		return Number(result.lastInsertRowid);
	}

	finishRun(
		id: number,
		fields: {
			finishedAt: Date;
			probes: unknown;
			candidates: number;
			modelCalls: number;
			decision: string;
			reason: string;
			batchId: string | null;
			error: string | null;
			truncated: boolean;
			fallback: boolean;
			exitCode: number;
		},
	): void {
		this.db
			.prepare(
				`UPDATE runs SET finished_at = ?, probes = ?, candidates = ?, model_calls = ?, decision = ?, reason = ?,
				 batch_id = ?, error = ?, truncated = ?, fallback = ?, exit_code = ? WHERE id = ?`,
			)
			.run(
				toStored(fields.finishedAt),
				JSON.stringify(fields.probes),
				fields.candidates,
				fields.modelCalls,
				fields.decision,
				fields.reason,
				fields.batchId,
				fields.error,
				fields.truncated ? 1 : 0,
				fields.fallback ? 1 : 0,
				fields.exitCode,
				id,
			);
	}

	/** The automatic pass runs after the tick has recorded its own calls; add them to the run. */
	addRunModelCalls(id: number, count: number): void {
		this.db.prepare("UPDATE runs SET model_calls = model_calls + ? WHERE id = ?").run(count, id);
	}

	getRun(id: number): RunRow | undefined {
		return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
	}

	/** Hard delete one run row; its events stay (same as the 30-day retention). */
	deleteRun(id: number): boolean {
		const result = this.db.prepare("DELETE FROM runs WHERE id = ?").run(id);
		return Number(result.changes) > 0;
	}

	/**
	 * A run with nothing to show: silent, no error, and no event attributed to it. Those rows exist
	 * for cadence and last_run/last_probes, but listing them turns the log into noise. Keep the
	 * "keep" condition NULL-safe: unfinished runs have decision NULL and must stay visible.
	 */
	listRuns(limit: number, offset = 0, includeEmpty = false): RunRow[] {
		const where = includeEmpty
			? ""
			: `WHERE COALESCE(r.decision, '') <> 'silent' OR r.error IS NOT NULL
				OR EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id)`;
		return this.db
			.prepare(`SELECT r.* FROM runs r ${where} ORDER BY r.id DESC LIMIT ? OFFSET ?`)
			.all(limit, offset) as unknown as RunRow[];
	}

	/** Counts the runs hidden by `listRuns`' default filter, for the one-line summary. */
	emptyRunSummary(): { total: number; last_at: string | null } {
		return this.db
			.prepare(
				`SELECT COUNT(*) AS total, MAX(r.started_at) AS last_at FROM runs r
				 WHERE COALESCE(r.decision, '') = 'silent' AND r.error IS NULL
				   AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id)`,
			)
			.get() as unknown as { total: number; last_at: string | null };
	}

	runsSince(since: Date): RunRow[] {
		return this.db
			.prepare("SELECT * FROM runs WHERE started_at >= ? ORDER BY id")
			.all(toStored(since)) as unknown as RunRow[];
	}

	/** Retention: closed items 30 days, runs 30 days, events 90 days. */
	cleanup(now: Date): void {
		const items = toStored(new Date(now.getTime() - 30 * DAY));
		const events = toStored(new Date(now.getTime() - 90 * DAY));
		this.db
			.prepare(
				`DELETE FROM items WHERE state IN (${placeholders(CLOSED)}) AND COALESCE(closed_at, last_seen_at) < ?`,
			)
			.run(...CLOSED, items);
		this.db.prepare("DELETE FROM runs WHERE started_at < ?").run(items);
		this.db.prepare("DELETE FROM events WHERE ts < ?").run(events);
	}
}
