import type { DatabaseSync } from "node:sqlite";

/** Row shape `flow()` turns into a card entry. */
export interface FlowItemRow {
	id: string;
	title: string;
	why: string;
	payload: string;
	first_seen_at: string;
}

/** Notifications that carry a task ref, newest first; the caller reverses them for display. */
export function flowItemsByRef(db: DatabaseSync, ref: string, limit: number): FlowItemRow[] {
	return db
		.prepare(
			`SELECT id, title, why, payload, first_seen_at FROM items
				  WHERE server = 'ton' AND stream = 'notify'
				    AND json_extract(payload, '$.ref') = ?
				  ORDER BY id DESC LIMIT ?`,
		)
		.all(ref, limit) as unknown as FlowItemRow[];
}
