import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { getAssistantDir } from "../assistant/paths.ts";

const STATE_VERSION = 1;
const RUN_KEEP = 200;

export interface FileCursor {
	inode: number;
	offset: number;
}

export interface WatchSignature {
	lastAttempt: string;
	lastResult: "ok" | "nofix" | "need_user" | "failed";
}

export interface WatchRun {
	at: string;
	action: "attempt" | "ok" | "nofix" | "need_user" | "failed" | "skipped";
	signature: string;
	detail: string;
}

export interface WatchState {
	version: number;
	lastScan: string | null;
	files: Record<string, FileCursor>;
	signatures: Record<string, WatchSignature>;
	runs: WatchRun[];
}

export function getWatchDir(agentDir: string): string {
	const dir = join(getAssistantDir(agentDir), "watch");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

export function getWatchStatePath(agentDir: string): string {
	return join(getWatchDir(agentDir), "state.json");
}

export function loadWatchState(agentDir: string): WatchState {
	try {
		const parsed = JSON.parse(readFileSync(getWatchStatePath(agentDir), "utf8")) as Partial<WatchState>;
		return {
			version: STATE_VERSION,
			lastScan: parsed.lastScan ?? null,
			files: parsed.files ?? {},
			signatures: parsed.signatures ?? {},
			runs: Array.isArray(parsed.runs) ? parsed.runs.slice(-RUN_KEEP) : [],
		};
	} catch {
		return { version: STATE_VERSION, lastScan: null, files: {}, signatures: {}, runs: [] };
	}
}

export function saveWatchState(agentDir: string, state: WatchState): void {
	const path = getWatchStatePath(agentDir);
	const temp = `${path}.tmp`;
	writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

export function noteRun(state: WatchState, run: WatchRun): void {
	state.runs.push(run);
	if (state.runs.length > RUN_KEEP) state.runs = state.runs.slice(-RUN_KEEP);
}

export function expandWatchPath(path: string): string {
	const expanded = path.startsWith("~") ? join(homedir(), path.slice(1)) : path;
	return isAbsolute(expanded) ? expanded : resolve(expanded);
}

/** Strip digits/hex so the same recurring error hashes to one signature. */
export function signatureOf(text: string): string {
	const normalized = text
		.toLowerCase()
		.replace(/[0-9a-f]{8,}/g, "#")
		.replace(/\d+/g, "#")
		.replace(/\s+/g, " ")
		.trim();
	return createHash("sha1").update(normalized).digest("hex").slice(0, 12);
}

export function watchLogPath(agentDir: string, signature: string, now: Date): string {
	const dir = join(getWatchDir(agentDir), "runs");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	return join(dir, `${stamp}-${signature}.log`);
}

export function watchExcerptPath(agentDir: string, signature: string, now: Date): string {
	const dir = join(getWatchDir(agentDir), "pending");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	return join(dir, `${stamp}-${signature}.txt`);
}

export function fileExists(path: string): boolean {
	return existsSync(path);
}
