/** Detect manual core.md edits, refresh the portrait, and check identity.md fixed facts. */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../fs-atomic.ts";
import { getAssistantDir } from "../paths.ts";
import { markPortraitStale } from "../portrait-flags.ts";
import { readShuiCore } from "./core.ts";
import { identityFixedFactViolation, readIdentity } from "./identity.ts";

export interface CoreSyncState {
	schema: 1;
	hash?: string;
	updated_at?: string;
	conflicts?: string[];
}

export function coreStatePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "core-state.json");
}

export function readCoreState(agentDir: string): CoreSyncState | undefined {
	const path = coreStatePath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CoreSyncState>;
		return {
			schema: 1,
			...(typeof parsed.hash === "string" && parsed.hash ? { hash: parsed.hash } : {}),
			...(typeof parsed.updated_at === "string" ? { updated_at: parsed.updated_at } : {}),
			...(Array.isArray(parsed.conflicts)
				? { conflicts: parsed.conflicts.filter((entry): entry is string => typeof entry === "string") }
				: {}),
		};
	} catch {
		return undefined;
	}
}

function saveCoreState(agentDir: string, state: CoreSyncState): void {
	atomicWriteFile(coreStatePath(agentDir), `${JSON.stringify(state, null, 2)}\n`);
}

export function coreIdentityConflicts(agentDir: string): string[] {
	const conflict = identityFixedFactViolation(agentDir, readIdentity(agentDir).text);
	return conflict ? [conflict] : [];
}

export function syncCoreState(
	agentDir: string,
	now = new Date(),
): { changed: boolean; conflicts: string[]; hash: string } {
	const text = readShuiCore(agentDir).text;
	const hash = createHash("sha256").update(text).digest("hex");
	const previous = readCoreState(agentDir);
	const changed = Boolean(previous?.hash && previous.hash !== hash);
	const conflicts = coreIdentityConflicts(agentDir);
	if (changed) markPortraitStale(agentDir, "core", now);
	const conflictsChanged = JSON.stringify(previous?.conflicts ?? []) !== JSON.stringify(conflicts);
	if (!previous || previous.hash !== hash || conflictsChanged) {
		saveCoreState(agentDir, {
			schema: 1,
			hash,
			updated_at: now.toISOString(),
			...(conflicts.length > 0 ? { conflicts } : {}),
		});
	}
	return { changed, conflicts, hash };
}
