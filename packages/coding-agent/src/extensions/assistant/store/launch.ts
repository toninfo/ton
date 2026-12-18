import type { DatabaseSync } from "node:sqlite";
import type { EventRow } from "../store.ts";

/**
 * Id of the newest reopen event. Earlier launches, notes and beats belong to a resolved occurrence
 * and must not be inherited by the new one.
 */
export function latestReopenEventId(db: DatabaseSync, itemId: string): number {
	const row = db.prepare("SELECT MAX(id) AS id FROM events WHERE item_id = ? AND action = 'reopen'").get(itemId) as
		| { id: number | null }
		| undefined;
	return row?.id ?? 0;
}

/** The newest launched dispatch of the item's current occurrence (automatic pass or manual click). */
export function latestLaunchedEvent(db: DatabaseSync, itemId: string): EventRow | undefined {
	const boundary = latestReopenEventId(db, itemId);
	return db
		.prepare(
			`SELECT * FROM events WHERE item_id = ? AND id > ?
				   AND action IN ('auto_handle', 'act_open_zentao')
				   AND json_extract(detail, '$.result') = 'launched'
				 ORDER BY id DESC LIMIT 1`,
		)
		.get(itemId, boundary) as EventRow | undefined;
}

/** Id of the newest launched dispatch in the current occurrence, for callers that need a window bound. */
export function latestLaunchedEventId(db: DatabaseSync, itemId: string): { id: number } | undefined {
	const boundary = latestReopenEventId(db, itemId);
	return db
		.prepare(
			`SELECT id FROM events WHERE item_id = ? AND id > ?
				   AND action IN ('auto_handle', 'act_open_zentao')
				   AND json_extract(detail, '$.result') = 'launched'
				 ORDER BY id DESC LIMIT 1`,
		)
		.get(itemId, boundary) as { id: number } | undefined;
}

/** The newest launch event of any outcome in the current occurrence, for beats and exit-code notes. */
export function latestLaunchEvent(db: DatabaseSync, itemId: string): EventRow | undefined {
	const boundary = latestReopenEventId(db, itemId);
	return db
		.prepare(
			"SELECT * FROM events WHERE item_id = ? AND id > ? AND action IN ('auto_handle', 'act_open_zentao') ORDER BY id DESC LIMIT 1",
		)
		.get(itemId, boundary) as EventRow | undefined;
}

/** The newest automatic-pass event in the current occurrence, for linking a writeback to its run. */
export function latestAutoHandleEvent(db: DatabaseSync, itemId: string): EventRow | undefined {
	const boundary = latestReopenEventId(db, itemId);
	return db
		.prepare("SELECT * FROM events WHERE item_id = ? AND id > ? AND action = 'auto_handle' ORDER BY id DESC LIMIT 1")
		.get(itemId, boundary) as EventRow | undefined;
}

/** Latest heartbeat timestamp after the launch event, if the wrapper has beaten. */
export function latestBeatAt(db: DatabaseSync, itemId: string, afterId: number): { at: string | null } | undefined {
	return db
		.prepare("SELECT MAX(ts) AS at FROM events WHERE item_id = ? AND action = 'agent_beat' AND id > ?")
		.get(itemId, afterId) as { at: string | null } | undefined;
}
