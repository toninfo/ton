import type { DatabaseSync } from "node:sqlite";
import type { EventRow } from "../store.ts";

export interface ActivityFeedOptions {
	/** Page cursor: only events with a lower id. */
	before: number | null;
	/** Stored timestamp floor (`filters.hours`); null means no time filter. */
	cutoff: string | null;
	kind?: "agent" | "draft";
	trigger?: "auto" | "manual";
	/** `%query%` matched against the event detail and the item title/why. */
	like: string | null;
	/** Raw query, matched exactly against the item id. */
	query?: string | null;
	limit: number;
}

/**
 * Feed rows: launches (auto or manual) with legacy duplicate manual rows hidden. Older builds let
 * autoHandle's runAction write both `auto_handle` and `act_open_zentao` at the same timestamp;
 * hiding the redundant manual row keeps every automatic launch listed once. Entries the user
 * deleted (`hidden`) leave the feed, but hidden auto_handle rows still suppress their same-ts twin.
 */
export function listActivityFeed(db: DatabaseSync, options: ActivityFeedOptions): EventRow[] {
	const where: string[] = [
		"e.hidden = 0",
		// A deleted item is a tombstone: its work history should not keep offering actions.
		"(e.item_id IS NULL OR NOT EXISTS (SELECT 1 FROM items di WHERE di.id = e.item_id AND di.state = 'deleted'))",
		"(? IS NULL OR e.id < ?)",
		"(? IS NULL OR e.ts >= ?)",
		"(e.action = 'auto_handle' OR (e.action = 'act_open_zentao' AND NOT EXISTS (" +
			"SELECT 1 FROM events a WHERE a.action = 'auto_handle' AND a.item_id = e.item_id AND a.ts = e.ts)))",
	];
	const args: (string | number | null)[] = [options.before, options.before, options.cutoff, options.cutoff];
	if (options.kind === "draft") {
		where.push("e.action = 'auto_handle' AND json_extract(e.detail, '$.kind') = 'draft'");
	} else if (options.kind === "agent") {
		where.push(
			"(e.action = 'act_open_zentao' OR (e.action = 'auto_handle'" +
				" AND coalesce(json_extract(e.detail, '$.kind'), 'agent') <> 'draft'))",
		);
	}
	if (options.trigger === "auto") where.push("e.action = 'auto_handle'");
	else if (options.trigger === "manual") where.push("e.action = 'act_open_zentao'");
	if (options.like) {
		where.push(
			"(e.item_id = ? OR e.detail LIKE ? OR EXISTS (SELECT 1 FROM items i WHERE i.id = e.item_id AND (i.title LIKE ? OR i.why LIKE ?)))",
		);
		args.push(options.query ?? "", options.like, options.like, options.like);
	}
	args.push(options.limit);
	return db
		.prepare(`SELECT * FROM events e WHERE ${where.join(" AND ")} ORDER BY e.id DESC LIMIT ?`)
		.all(...args) as unknown as EventRow[];
}

/** Visible automatic anchors in the 24h summary window, oldest first. */
export function activitySummaryEvents(db: DatabaseSync, cutoff: string): EventRow[] {
	return db
		.prepare(
			`SELECT * FROM events e WHERE action = 'auto_handle' AND hidden = 0 AND ts >= ?
				   AND (item_id IS NULL OR NOT EXISTS (
				        SELECT 1 FROM items di WHERE di.id = e.item_id AND di.state = 'deleted'))
				 ORDER BY id`,
		)
		.all(cutoff) as unknown as EventRow[];
}

/** First launch after this event: the notes and beats of an entry's own round stop here. */
export function nextLaunchBoundary(
	db: DatabaseSync,
	itemId: string,
	afterId: number,
): { id: number | null } | undefined {
	return db
		.prepare(
			`SELECT MIN(id) AS id FROM events WHERE item_id = ? AND id > ?
				   AND action IN ('auto_handle', 'act_open_zentao')`,
		)
		.get(itemId, afterId) as { id: number | null } | undefined;
}

/** Newest heartbeat inside one launch round (`beforeId` bounds it at the next launch). */
export function latestBeatInWindow(
	db: DatabaseSync,
	itemId: string,
	afterId: number,
	beforeId?: number,
): { ts: string } | undefined {
	return db
		.prepare(
			`SELECT ts FROM events WHERE item_id = ? AND action = 'agent_beat' AND id > ?${beforeId === undefined ? "" : " AND id < ?"} ORDER BY id DESC LIMIT 1`,
		)
		.get(...(beforeId === undefined ? [itemId, afterId] : [itemId, afterId, beforeId])) as { ts: string } | undefined;
}

/** Newest verification verdict inside one launch round. */
export function latestVerifiedInWindow(
	db: DatabaseSync,
	itemId: string,
	afterId: number,
	beforeId?: number,
): { ts: string; detail: string | null } | undefined {
	return db
		.prepare(
			`SELECT ts, detail FROM events WHERE item_id = ? AND action = 'agent_verified' AND id > ?${beforeId === undefined ? "" : " AND id < ?"} ORDER BY id DESC LIMIT 1`,
		)
		.get(...(beforeId === undefined ? [itemId, afterId] : [itemId, afterId, beforeId])) as
		| { ts: string; detail: string | null }
		| undefined;
}

/** Visible feed anchors of an item: its launches, minus legacy duplicate manual rows. */
export function visibleActivityAnchors(db: DatabaseSync, itemId: string): { id: number }[] {
	return db
		.prepare(
			`SELECT e.id FROM events e
				  WHERE e.item_id = ? AND e.hidden = 0
				    AND (e.action = 'auto_handle'
				      OR (e.action = 'act_open_zentao' AND NOT EXISTS (
				           SELECT 1 FROM events a
				            WHERE a.action = 'auto_handle' AND a.item_id = e.item_id AND a.ts = e.ts)))`,
		)
		.all(itemId) as { id: number }[];
}

/** One feed event plus how many automatic twins share its timestamp. */
export function eventWithTwins(
	db: DatabaseSync,
	id: number,
): (EventRow & { hidden: number; twins: number }) | undefined {
	return db
		.prepare(
			`SELECT e.*, (SELECT COUNT(*) FROM events a
				   WHERE a.action = 'auto_handle' AND a.item_id = e.item_id AND a.ts = e.ts) AS twins
				 FROM events e WHERE e.id = ?`,
		)
		.get(id) as (EventRow & { hidden: number; twins: number }) | undefined;
}
