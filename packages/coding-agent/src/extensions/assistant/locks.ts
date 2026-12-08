/**
 * One auto-handled task per workspace at a time.
 *
 * Two coding agents editing the same checkout race on files, tests and `git push`; CI runs on the
 * same branch then cancel each other. A lock file per workspace path serializes them. Locks carry
 * the owner pid: a wrapper killed with `kill -9` leaves a file behind, and the next caller clears it
 * once the pid is gone or the age exceeds the longest run.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAssistantDir } from "./paths.ts";

/** 30 minute agent budget + 15 minute margin. */
const MAX_AGE_MS = 45 * 60_000;
const POLL_MS = 3000;

export interface LockInfo {
	pid: number;
	itemId: string;
	workspace: string;
	createdAt: string;
}

export interface HeldLock extends LockInfo {
	path: string;
	release(): void;
}

function lockDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "locks");
}

function lockPath(agentDir: string, workspace: string): string {
	const key = createHash("sha1").update(workspace).digest("hex").slice(0, 16);
	return join(lockDir(agentDir), `${key}.json`);
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to another user.
		return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
	}
}

/** Read the lock if it is still valid; remove stale files and return undefined. */
export function inspectWorkspaceLock(agentDir: string, workspace: string): LockInfo | undefined {
	const path = lockPath(agentDir, workspace);
	if (!existsSync(path)) return undefined;
	let info: LockInfo;
	try {
		info = JSON.parse(readFileSync(path, "utf8")) as LockInfo;
	} catch {
		unlinkSync(path);
		return undefined;
	}
	const created = Date.parse(info.createdAt);
	const stale =
		!Number.isInteger(info.pid) || !alive(info.pid) || !Number.isFinite(created) || Date.now() - created > MAX_AGE_MS;
	if (stale) {
		try {
			unlinkSync(path);
		} catch {
			// Another caller may have removed it first.
		}
		return undefined;
	}
	return info;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Generic single-flight lock (name → file), sharing the pid/stale rules above. */
export interface NamedLockInfo {
	pid: number;
	name: string;
	meta?: Record<string, unknown>;
	createdAt: string;
}

export interface HeldNamedLock extends NamedLockInfo {
	path: string;
	release(): void;
}

function namedLockPath(agentDir: string, name: string): string {
	const key = createHash("sha1").update(`named:${name}`).digest("hex").slice(0, 16);
	return join(lockDir(agentDir), `${key}.json`);
}

function readNamedLock(path: string, maxAgeMs: number): NamedLockInfo | undefined {
	if (!existsSync(path)) return undefined;
	let info: NamedLockInfo;
	try {
		info = JSON.parse(readFileSync(path, "utf8")) as NamedLockInfo;
	} catch {
		unlinkSync(path);
		return undefined;
	}
	const created = Date.parse(info.createdAt);
	const stale =
		!Number.isInteger(info.pid) || !alive(info.pid) || !Number.isFinite(created) || Date.now() - created > maxAgeMs;
	if (stale) {
		try {
			unlinkSync(path);
		} catch {
			// Another caller may have removed it first.
		}
		return undefined;
	}
	return info;
}

export function inspectNamedLock(agentDir: string, name: string, maxAgeMs = MAX_AGE_MS): NamedLockInfo | undefined {
	return readNamedLock(namedLockPath(agentDir, name), maxAgeMs);
}

/**
 * Acquire a named lock. `waitMs = 0` is the profile analyzer's behavior: one attempt, then skip.
 * `maxAgeMs` must exceed the holder's worst-case runtime so a slow run is not stolen.
 */
export async function acquireNamedLock(
	agentDir: string,
	name: string,
	meta: Record<string, unknown> = {},
	waitMs = 0,
	maxAgeMs = MAX_AGE_MS,
): Promise<HeldNamedLock | undefined> {
	mkdirSync(lockDir(agentDir), { recursive: true, mode: 0o700 });
	const path = namedLockPath(agentDir, name);
	const deadline = Date.now() + waitMs;
	for (;;) {
		const info: NamedLockInfo = { pid: process.pid, name, meta, createdAt: new Date().toISOString() };
		try {
			writeFileSync(path, `${JSON.stringify(info)}\n`, { flag: "wx", mode: 0o600 });
			return {
				...info,
				path,
				release() {
					try {
						const current = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
						if (current.pid === process.pid) unlinkSync(path);
					} catch {
						// Already gone or replaced; never delete someone else's lock.
					}
				},
			};
		} catch (error) {
			if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) {
				return undefined;
			}
			const holder = readNamedLock(path, maxAgeMs);
			if (!holder) continue;
			if (Date.now() >= deadline) return undefined;
			await sleep(POLL_MS);
		}
	}
}

/**
 * Acquire the workspace lock, waiting for a running holder up to `waitMs`. Returns undefined when
 * the wait expires; the caller should leave the item reported so the next tick tries again.
 */
export async function acquireWorkspaceLock(
	agentDir: string,
	workspace: string,
	itemId: string,
	waitMs = 5 * 60_000,
): Promise<HeldLock | undefined> {
	mkdirSync(lockDir(agentDir), { recursive: true, mode: 0o700 });
	const path = lockPath(agentDir, workspace);
	const deadline = Date.now() + waitMs;
	for (;;) {
		const info: LockInfo = { pid: process.pid, itemId, workspace, createdAt: new Date().toISOString() };
		try {
			writeFileSync(path, `${JSON.stringify(info)}\n`, { flag: "wx", mode: 0o600 });
			return {
				...info,
				path,
				release() {
					try {
						const current = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
						if (current.pid === process.pid) unlinkSync(path);
					} catch {
						// Already gone or replaced; never delete someone else's lock.
					}
				},
			};
		} catch (error) {
			if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) {
				return undefined;
			}
			const holder = inspectWorkspaceLock(agentDir, workspace);
			if (!holder) continue;
			if (Date.now() >= deadline) return undefined;
			await sleep(POLL_MS);
		}
	}
}
