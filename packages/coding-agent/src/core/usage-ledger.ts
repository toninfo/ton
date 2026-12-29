/**
 * Usage ledger for model calls that do not live in a session file.
 *
 * Assistant triage calls, `--no-session` print runs and external coding agents all spend tokens
 * without writing a session JSONL. They append a `type: "usage"` record here so the usage report
 * and the daily token caps see the same spend as normal sessions.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Usage } from "@ton/pi-ai";

export type UsageSource = "triage" | "print" | "agent" | "automation";

export interface UsageLedgerEntry {
	provider: string;
	model: string;
	usage: Usage;
	source: UsageSource;
	/** Coding agent id for external runs (`claude`, `codex`, ...). */
	agent?: string;
	itemId?: string;
	timestamp?: string;
	id?: string;
}

export function usageLedgerDir(agentDir: string): string {
	return join(agentDir, "usage");
}

export function usageLedgerPath(agentDir: string): string {
	return join(usageLedgerDir(agentDir), "usage.jsonl");
}

/** Append one usage record; callers treat failures as non-fatal. */
export function recordUsage(agentDir: string, entry: UsageLedgerEntry): void {
	mkdirSync(usageLedgerDir(agentDir), { recursive: true, mode: 0o700 });
	const record = {
		type: "usage",
		id: entry.id ?? randomUUID(),
		timestamp: entry.timestamp ?? new Date().toISOString(),
		provider: entry.provider,
		model: entry.model,
		usage: entry.usage,
		source: entry.source,
		...(entry.agent ? { agent: entry.agent } : {}),
		...(entry.itemId ? { item_id: entry.itemId } : {}),
	};
	appendFileSync(usageLedgerPath(agentDir), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}
