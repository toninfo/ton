import type { DatabaseSync } from "node:sqlite";
import type { EventRow } from "../store.ts";

/** Highest event id; the mood cursor starts here so the historical backlog is not replayed. */
export function maxEventId(db: DatabaseSync): { id: number | null } {
	return db.prepare("SELECT MAX(id) AS id FROM events").get() as { id: number | null };
}

/** User/model events (plus automatic launches and notes) newer than the cursor, newest first. */
export function moodEventsSince(db: DatabaseSync, afterId: number): EventRow[] {
	return db
		.prepare(
			`SELECT id, ts, run_id, item_id, actor, action, detail FROM events
				 WHERE id > ?
				   AND (actor IN ('user', 'model') OR action IN ('auto_handle', 'agent_note'))
				   AND action <> 'triage_reject'
				 ORDER BY id DESC LIMIT 20`,
		)
		.all(afterId) as unknown as EventRow[];
}
