/** Per-item run handles used to stop detached auto agents and terminal coding sessions. */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAssistantDir } from "./paths.ts";

export interface AutoRunHandle {
	item_id: string;
	pid: number;
	child_pid?: number;
	started_at: string;
	kind?: "auto" | "terminal";
}

export function autoRunPath(agentDir: string, itemId: string): string {
	return join(getAssistantDir(agentDir), "auto", `${itemId}.run.json`);
}

function writeAutoRunHandle(agentDir: string, itemId: string, handle: AutoRunHandle): void {
	const path = autoRunPath(agentDir, itemId);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, `${JSON.stringify(handle)}\n`, { mode: 0o600 });
}

export function readAutoRunHandle(agentDir: string, itemId: string): AutoRunHandle | undefined {
	const path = autoRunPath(agentDir, itemId);
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<AutoRunHandle>;
		if (
			typeof parsed.pid !== "number" ||
			!Number.isInteger(parsed.pid) ||
			parsed.pid <= 0 ||
			typeof parsed.started_at !== "string"
		) {
			return undefined;
		}
		return {
			item_id: itemId,
			pid: parsed.pid,
			...(typeof parsed.child_pid === "number" && Number.isInteger(parsed.child_pid) && parsed.child_pid > 0
				? { child_pid: parsed.child_pid }
				: {}),
			started_at: parsed.started_at,
			...(parsed.kind === "terminal" || parsed.kind === "auto" ? { kind: parsed.kind } : {}),
		};
	} catch {
		return undefined;
	}
}

export function registerAutoRunHandle(
	agentDir: string,
	itemId: string,
	now = new Date(),
	kind: "auto" | "terminal" = "auto",
): void {
	writeAutoRunHandle(agentDir, itemId, {
		item_id: itemId,
		pid: process.pid,
		started_at: now.toISOString(),
		kind,
	});
}

export function updateAutoRunChild(agentDir: string, itemId: string, childPid: number): void {
	const current = readAutoRunHandle(agentDir, itemId);
	if (!current || current.pid !== process.pid) return;
	writeAutoRunHandle(agentDir, itemId, { ...current, child_pid: childPid });
}

export function clearAutoRunHandle(agentDir: string, itemId: string, pid = process.pid): void {
	const current = readAutoRunHandle(agentDir, itemId);
	if (!current || current.pid !== pid) return;
	try {
		unlinkSync(autoRunPath(agentDir, itemId));
	} catch {
		// Already removed by the stop command or cleanup.
	}
}
