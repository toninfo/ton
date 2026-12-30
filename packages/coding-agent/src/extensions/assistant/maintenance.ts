/**
 * Daily storage upkeep, separate from the tick's hot path. Retention cleanup ran at the end of
 * every tick before; that made a slow DELETE part of the notification latency and never reclaimed
 * SQLite pages. This runs at most once a day (or on demand via `assistant maintenance`):
 *
 *   cleanup → PRAGMA optimize → WAL checkpoint(TRUNCATE) → VACUUM when the free-page ratio is high
 *
 * VACUUM is rate-limited separately because it rewrites the file and is not safe to run every day.
 */

import { cleanupMomentImages, type MomentImageCleanupResult } from "./moment.ts";
import type { AssistantStore } from "./store.ts";

const MAINTENANCE_KEY = "last_maintenance_at";
const VACUUM_KEY = "last_vacuum_at";
const DAY_MS = 24 * 60 * 60_000;
const VACUUM_GAP_MS = 7 * DAY_MS;
/** Only compact files where at least this share of pages is free and the file is non-trivial. */
const VACUUM_FREE_RATIO = 0.2;
const VACUUM_MIN_BYTES = 20 * 1024 * 1024;

export interface MaintenanceResult {
	ran: boolean;
	reason?: string;
	optimized: boolean;
	checkpointed: boolean;
	vacuumed: boolean;
	freePages: number;
	totalPages: number;
	pageSize: number;
	moment_images?: MomentImageCleanupResult;
}

function numberPragma(store: AssistantStore, name: string): number {
	const row = store.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
	return typeof row?.[name] === "number" ? (row[name] as number) : 0;
}

export function runMaintenance(
	store: AssistantStore,
	now: Date,
	options: { force?: boolean; vacuum?: boolean; agentDir?: string; momentLargeRetentionDays?: number } = {},
): MaintenanceResult {
	const last = store.getCursor(MAINTENANCE_KEY);
	if (!options.force && last && now.getTime() - Date.parse(last) < DAY_MS) {
		return {
			ran: false,
			reason: "not due",
			optimized: false,
			checkpointed: false,
			vacuumed: false,
			freePages: 0,
			totalPages: 0,
			pageSize: 0,
		};
	}
	store.cleanup(now);
	store.db.exec("PRAGMA optimize;");
	store.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
	const freePages = numberPragma(store, "freelist_count");
	const totalPages = numberPragma(store, "page_count");
	const pageSize = numberPragma(store, "page_size");
	const lastVacuum = store.getCursor(VACUUM_KEY);
	const vacuumDue = !lastVacuum || now.getTime() - Date.parse(lastVacuum) >= VACUUM_GAP_MS;
	const ratio = totalPages > 0 ? freePages / totalPages : 0;
	const bigEnough = totalPages * pageSize >= VACUUM_MIN_BYTES;
	let vacuumed = false;
	if (options.vacuum !== false && vacuumDue && bigEnough && (options.force || ratio >= VACUUM_FREE_RATIO)) {
		try {
			store.db.exec("VACUUM;");
			store.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
			store.setCursor(VACUUM_KEY, now.toISOString(), now);
			vacuumed = true;
		} catch {
			// A concurrent reader can block VACUUM; next maintenance retries.
		}
	}
	const momentImages = options.agentDir
		? cleanupMomentImages(options.agentDir, now, {
				...(options.momentLargeRetentionDays ? { largeRetentionDays: options.momentLargeRetentionDays } : {}),
			})
		: undefined;
	store.setCursor(MAINTENANCE_KEY, now.toISOString(), now);
	return {
		ran: true,
		optimized: true,
		checkpointed: true,
		vacuumed,
		freePages,
		totalPages,
		pageSize,
		...(momentImages ? { moment_images: momentImages } : {}),
	};
}
