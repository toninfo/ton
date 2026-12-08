/** Generic log sentinel: read new bytes from configured logs, find error-looking lines, and hand
 * one excerpt to a detached ton prompt. No per-source or per-error-type branches. */

import { spawn } from "node:child_process";
import { closeSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { tonCommand } from "../../utils/ton-command.ts";
import type { AssistantSettings } from "../assistant/types.ts";
import {
	expandWatchPath,
	fileExists,
	loadWatchState,
	noteRun,
	saveWatchState,
	signatureOf,
	type WatchState,
	watchExcerptPath,
} from "./state.ts";

const MAX_READ = 128 * 1024;
const INITIAL_TAIL = 64 * 1024;
const MAX_EXCERPT = 16 * 1024;
const MAX_MATCHES = 40;
const CONTEXT_LINES = 2;
const MIN_SCAN_MINUTES = 15;
const MAX_PER_HOUR = 3;
const MAX_PER_DAY = 10;
const DEDUPE_HOURS = 24;

const ERROR_LINE =
	/\b(error|fatal|panic|exception|traceback|failed|failure|timeout|timed out|refused|denied|not found|no such file)\b/i;

function redact(line: string): string {
	return line.replace(/((?:token|password|secret|authorization|clientsecret)["']?\s*[=:]\s*)\S+/gi, "$1***");
}

function readNew(path: string, state: WatchState): string {
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(path);
	} catch {
		return "";
	}
	const cursor = state.files[path];
	if (!cursor || cursor.inode !== stat.ino || stat.size < cursor.offset) {
		// First sight: start at the end, so installing the watcher does not replay history. After
		// rotation, read a bounded tail so errors from the new file are not lost.
		const start = cursor ? Math.max(0, stat.size - INITIAL_TAIL) : stat.size;
		state.files[path] = { inode: stat.ino, offset: stat.size };
		if (start >= stat.size) return "";
		const length = Math.min(stat.size - start, MAX_READ);
		const buffer = Buffer.alloc(length);
		const fd = openSync(path, "r");
		try {
			readSync(fd, buffer, 0, length, start);
		} finally {
			closeSync(fd);
		}
		return buffer.toString("utf8");
	}
	if (stat.size <= cursor.offset) return "";
	const length = Math.min(stat.size - cursor.offset, MAX_READ);
	const buffer = Buffer.alloc(length);
	const fd = openSync(path, "r");
	try {
		readSync(fd, buffer, 0, length, cursor.offset);
	} finally {
		closeSync(fd);
	}
	cursor.offset += length;
	return buffer.toString("utf8");
}

/** Keep matching lines with a little context, bounded in count and bytes. */
function excerptOf(chunks: { path: string; text: string }[]): { text: string; signature: string } | undefined {
	const parts: string[] = [];
	const matched: string[] = [];
	for (const chunk of chunks) {
		if (!chunk.text) continue;
		const lines = chunk.text.split(/\r?\n/);
		const picked = new Set<number>();
		lines.forEach((line, index) => {
			if (!ERROR_LINE.test(line)) return;
			for (let offset = -CONTEXT_LINES; offset <= CONTEXT_LINES; offset++) {
				const at = index + offset;
				if (at >= 0 && at < lines.length) picked.add(at);
			}
		});
		if (picked.size === 0) continue;
		const selected = [...picked].sort((a, b) => a - b).slice(0, MAX_MATCHES);
		for (const index of selected) {
			const raw = lines[index] ?? "";
			const line = redact(raw);
			if (!line.trim()) continue;
			if (ERROR_LINE.test(raw)) matched.push(line.trim());
			parts.push(`${chunk.path}:${index + 1}: ${line}`);
		}
	}
	if (matched.length === 0) return undefined;
	const text = parts.join("\n").slice(0, MAX_EXCERPT);
	return { text, signature: signatureOf(matched.join("\n").slice(0, 8000)) };
}

function recentAttempts(state: WatchState, now: Date, hours: number): number {
	const since = now.getTime() - hours * 3_600_000;
	return state.runs.filter((run) => run.action === "attempt" && Date.parse(run.at) >= since).length;
}

function dispatch(agentDir: string, signature: string, excerptPath: string): boolean {
	const [command, ...prefix] = tonCommand();
	const child = spawn(command, [...prefix, "watch", "fix", "--signature", signature, "--excerpt", excerptPath], {
		cwd: agentDir,
		stdio: "ignore",
		detached: process.platform !== "win32",
		windowsHide: true,
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.on("error", () => {});
	child.unref();
	return true;
}

export interface ScanResult {
	enabled: boolean;
	scanned: { path: string; bytes: number }[];
	matched: number;
	dispatched?: { signature: string; excerpt: string };
	skipped?: string;
}

/** One scan pass. `force` ignores the 15-minute interval (tests/manual). */
export function scanLogs(
	agentDir: string,
	settings: AssistantSettings,
	now = new Date(),
	force = false,
	dispatchFix: (agentDir: string, signature: string, excerptPath: string) => boolean = dispatch,
): ScanResult {
	if (!settings.logWatch.enabled) return { enabled: false, scanned: [], matched: 0, skipped: "disabled" };
	const state = loadWatchState(agentDir);
	if (!force && state.lastScan && now.getTime() - Date.parse(state.lastScan) < MIN_SCAN_MINUTES * 60_000) {
		return { enabled: true, scanned: [], matched: 0, skipped: "interval" };
	}
	if (recentAttempts(state, now, 1) >= MAX_PER_HOUR) {
		state.lastScan = now.toISOString();
		saveWatchState(agentDir, state);
		return { enabled: true, scanned: [], matched: 0, skipped: "hourly budget" };
	}
	if (recentAttempts(state, now, 24) >= MAX_PER_DAY) {
		state.lastScan = now.toISOString();
		saveWatchState(agentDir, state);
		return { enabled: true, scanned: [], matched: 0, skipped: "daily budget" };
	}
	const scanned: ScanResult["scanned"] = [];
	const chunks: { path: string; text: string }[] = [];
	for (const raw of settings.logWatch.paths) {
		const path = expandWatchPath(raw);
		if (!fileExists(path)) continue;
		const text = readNew(path, state);
		scanned.push({ path, bytes: text.length });
		chunks.push({ path, text });
	}
	state.lastScan = now.toISOString();
	const excerpt = excerptOf(chunks);
	if (!excerpt) {
		saveWatchState(agentDir, state);
		return { enabled: true, scanned, matched: 0 };
	}
	const previous = state.signatures[excerpt.signature];
	if (previous && now.getTime() - Date.parse(previous.lastAttempt) < DEDUPE_HOURS * 3_600_000) {
		saveWatchState(agentDir, state);
		return { enabled: true, scanned, matched: 1, skipped: "duplicate signature" };
	}
	const excerptPath = watchExcerptPath(agentDir, excerpt.signature, now);
	writeFileSync(excerptPath, excerpt.text, { mode: 0o600 });
	state.signatures[excerpt.signature] = { lastAttempt: now.toISOString(), lastResult: "failed" };
	noteRun(state, {
		at: now.toISOString(),
		action: "attempt",
		signature: excerpt.signature,
		detail: excerpt.text.split("\n")[0]?.slice(0, 200) ?? "",
	});
	saveWatchState(agentDir, state);
	dispatchFix(agentDir, excerpt.signature, excerptPath);
	return { enabled: true, scanned, matched: 1, dispatched: { signature: excerpt.signature, excerpt: excerptPath } };
}
