import type { DatabaseSync } from "node:sqlite";

/** Bubbles per local day since the stored cutoff, oldest day first. */
export function notificationsPerDay(db: DatabaseSync, since: string): { day: string; n: number }[] {
	return db
		.prepare(
			"SELECT substr(ts, 1, 10) AS day, COUNT(*) AS n FROM events WHERE action = 'notified' AND ts >= ? GROUP BY day ORDER BY day",
		)
		.all(since) as unknown as { day: string; n: number }[];
}

/** Ack events per resulting state. */
export function ackStatesSince(db: DatabaseSync, since: string): { state: string; n: number }[] {
	return db
		.prepare(
			"SELECT json_extract(detail, '$.to') AS state, COUNT(*) AS n FROM events WHERE action = 'ack' AND ts >= ? GROUP BY state",
		)
		.all(since) as unknown as { state: string; n: number }[];
}

/** Muted `server/stream` kinds, most muted first. */
export function mutedKindsSince(db: DatabaseSync, since: string): { kind: string; n: number }[] {
	return db
		.prepare(
			`SELECT items.server || '/' || items.stream AS kind, COUNT(*) AS n FROM events JOIN items ON items.id = events.item_id
				 WHERE events.action = 'ack' AND json_extract(events.detail, '$.to') = 'muted' AND events.ts >= ?
				 GROUP BY kind ORDER BY n DESC`,
		)
		.all(since) as unknown as { kind: string; n: number }[];
}
