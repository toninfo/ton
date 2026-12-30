/** Lightweight flags for portrait refresh: dirty marker after self/identity edits and retry backoff. */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";

const RETRY_DELAYS_MS = [30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000];
const GIVE_UP_DELAY_MS = 24 * 60 * 60_000;

interface PortraitFlags {
	schema: 1;
	dirty?: boolean;
	dirty_at?: string;
	dirty_reason?: string;
	failures?: number;
	next_retry_at?: string;
	last_error?: string;
}

export function portraitFlagsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "portrait-flags.json");
}

function loadPortraitFlags(agentDir: string): PortraitFlags {
	const path = portraitFlagsPath(agentDir);
	if (!existsSync(path)) return { schema: 1 };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PortraitFlags>;
		return {
			schema: 1,
			...(raw.dirty === true ? { dirty: true } : {}),
			...(typeof raw.dirty_at === "string" ? { dirty_at: raw.dirty_at } : {}),
			...(typeof raw.dirty_reason === "string" ? { dirty_reason: raw.dirty_reason } : {}),
			...(typeof raw.failures === "number" && Number.isFinite(raw.failures) && raw.failures > 0
				? { failures: Math.floor(raw.failures) }
				: {}),
			...(typeof raw.next_retry_at === "string" ? { next_retry_at: raw.next_retry_at } : {}),
			...(typeof raw.last_error === "string" && raw.last_error ? { last_error: raw.last_error } : {}),
		};
	} catch {
		return { schema: 1 };
	}
}

function savePortraitFlags(agentDir: string, flags: PortraitFlags): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWriteFile(portraitFlagsPath(agentDir), `${JSON.stringify(flags, null, 2)}\n`);
}

export function markPortraitStale(agentDir: string, reason: string, now = new Date()): void {
	const flags = loadPortraitFlags(agentDir);
	flags.dirty = true;
	flags.dirty_at = now.toISOString();
	flags.dirty_reason = reason.slice(0, 100);
	savePortraitFlags(agentDir, flags);
}

export function portraitNeedsRefresh(agentDir: string): boolean {
	return loadPortraitFlags(agentDir).dirty === true;
}

export function clearPortraitStale(agentDir: string): void {
	const flags = loadPortraitFlags(agentDir);
	if (!flags.dirty) return;
	delete flags.dirty;
	delete flags.dirty_at;
	delete flags.dirty_reason;
	savePortraitFlags(agentDir, flags);
}

export function portraitFailureInfo(agentDir: string): {
	failures: number;
	next_retry_at?: string;
	last_error?: string;
} {
	const flags = loadPortraitFlags(agentDir);
	return {
		failures: flags.failures ?? 0,
		...(flags.next_retry_at ? { next_retry_at: flags.next_retry_at } : {}),
		...(flags.last_error ? { last_error: flags.last_error } : {}),
	};
}

export function portraitRetryBlocked(agentDir: string, now = new Date()): boolean {
	const nextAt = loadPortraitFlags(agentDir).next_retry_at;
	if (!nextAt) return false;
	const at = Date.parse(nextAt);
	return Number.isFinite(at) && at > now.getTime();
}

export function markPortraitRefreshFailed(
	agentDir: string,
	error: string,
	now = new Date(),
): { failures: number; next_retry_at: string; gaveUp: boolean } {
	const flags = loadPortraitFlags(agentDir);
	let failures = (flags.failures ?? 0) + 1;
	let delay = RETRY_DELAYS_MS[failures - 1];
	let gaveUp = false;
	if (delay === undefined) {
		failures = 0;
		delay = GIVE_UP_DELAY_MS;
		gaveUp = true;
	}
	const nextRetryAt = new Date(now.getTime() + delay).toISOString();
	savePortraitFlags(agentDir, {
		...flags,
		failures,
		next_retry_at: nextRetryAt,
		last_error: error.slice(0, 300),
	});
	return { failures, next_retry_at: nextRetryAt, gaveUp };
}

export function clearPortraitRefreshFailures(agentDir: string): void {
	const flags = loadPortraitFlags(agentDir);
	if (!flags.failures && !flags.next_retry_at && !flags.last_error) return;
	delete flags.failures;
	delete flags.next_retry_at;
	delete flags.last_error;
	savePortraitFlags(agentDir, flags);
}
