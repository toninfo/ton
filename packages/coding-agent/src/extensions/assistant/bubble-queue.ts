/**
 * Key-node bubbles for auto-handled work.
 *
 * The desktop scheduler only bubbles cards produced by its own tick. A detached coding agent runs
 * later and cannot call into the desktop, so it drops a small JSON file here; the desktop polls this
 * directory and presents each entry through the same bubble window. Files are removed after they
 * are presented (or after they go stale), so a restart never replays old progress.
 */

import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ulid } from "../time.ts";
import { getAssistantDir } from "./paths.ts";

const MAX_AGE_MS = 6 * 3600_000;
const MAX_FILES = 20;

export function getBubbleDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "bubbles");
}

/** Drop files older than six hours and keep the newest `MAX_FILES`, so a stuck queue stays bounded. */
export function pruneBubbleQueue(agentDir: string): void {
	const dir = getBubbleDir(agentDir);
	if (!existsSync(dir)) return;
	let entries: string[];
	try {
		entries = readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return;
	}
	const now = Date.now();
	const alive: { name: string; mtime: number }[] = [];
	for (const name of entries) {
		const path = join(dir, name);
		try {
			const stat = statSync(path);
			if (now - stat.mtimeMs > MAX_AGE_MS) unlinkSync(path);
			else alive.push({ name, mtime: stat.mtimeMs });
		} catch {
			// Removed by the desktop while we were scanning.
		}
	}
	alive.sort((a, b) => b.mtime - a.mtime);
	for (const entry of alive.slice(MAX_FILES)) {
		try {
			unlinkSync(join(dir, entry.name));
		} catch {
			// Already gone.
		}
	}
}

/** Queue one bubble card; the item must be a real inbox view so the card's buttons keep working. */
export function enqueueBubble(agentDir: string, item: unknown): string {
	const dir = getBubbleDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	pruneBubbleQueue(agentDir);
	const name = `${Date.now()}-${ulid()}.json`;
	const path = join(dir, name);
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(item, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, path);
	return path;
}
