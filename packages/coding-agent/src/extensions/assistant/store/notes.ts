import type { DatabaseSync } from "node:sqlite";

/** The newest agent_note that asked for approval; the one an `approve` click confirms. */
export function latestPendingApprovalNote(
	db: DatabaseSync,
	itemId: string,
): { id: number; detail: string | null } | undefined {
	return db
		.prepare(
			`SELECT id, detail FROM events WHERE item_id = ? AND action = 'agent_note'
				   AND json_extract(detail, '$.status') = 'waiting_user'
				   AND json_extract(detail, '$.approval') = 1
				 ORDER BY id DESC LIMIT 1`,
		)
		.get(itemId) as { id: number; detail: string | null } | undefined;
}
