/**
 * One tick's source layer: run every discovered source plus the native KB, then merge into a
 * candidate list sorted by urgency (so `maxCandidates` truncation keeps the important ones).
 */

import type { McpCaller } from "../mcp.ts";
import { listSuppressions, matchSuppression, recordSuppressionUses } from "../suppress.ts";
import type { AssistantSettings, Candidate, SourceSnapshot } from "../types.ts";
import type { Discovery } from "./discover.ts";
import { probeSources } from "./discover.ts";
import { probeKb } from "./kb.ts";
import { probeMail } from "./mail.ts";
import { probeMemory } from "./memory.ts";
import { probeWechat } from "./wechat.ts";

/** `ton`'s own items (health, triage notes); they never come from a probe. */
export const SYSTEM_SERVER = "ton";
export const SYSTEM_STREAM = "system";

/** Probe all sources concurrently. KB never throws; MCP failures become `ok: false` snapshots. */
export async function runSources(
	caller: McpCaller,
	discovery: Discovery,
	settings: AssistantSettings,
	agentDir: string,
	now: Date,
): Promise<SourceSnapshot[]> {
	const failed = (server: string, kind: SourceSnapshot["kind"], error: unknown): SourceSnapshot => ({
		server,
		kind,
		ok: false,
		error: error instanceof Error ? error.message : String(error),
		ms: 0,
		scope: [],
		candidates: [],
	});
	const [snapshots, kb, memory, wechat, mail] = await Promise.all([
		probeSources(caller, discovery, settings, now, settings.maxProbeMs).catch(
			(error) => [failed("mcp", "contract", error)] as SourceSnapshot[],
		),
		Promise.resolve()
			.then(() => probeKb(agentDir, now))
			.catch((error) => failed("ton-kb", "kb", error)),
		probeMemory(agentDir, now).catch((error) => failed("ton-memory", "memory", error)),
		Promise.resolve()
			.then(() => probeWechat(agentDir, now))
			.catch((error) => failed("ton-wechat", "wechat", error)),
		Promise.resolve()
			.then(() => probeMail(agentDir, now, settings))
			.catch((error) => failed("ton-kb", "mail", error)),
	]);
	const rules = listSuppressions(agentDir);
	if (rules.length === 0) return [...snapshots, kb, memory, wechat, mail];
	const hits: { id: string; key: string }[] = [];
	const filtered = [...snapshots, kb, memory, wechat, mail].map((snapshot) => {
		if (snapshot.candidates.length === 0) return snapshot;
		const kept = [];
		for (const candidate of snapshot.candidates) {
			const rule = matchSuppression(rules, candidate);
			if (rule) {
				hits.push({ id: rule.id, key: `${candidate.server}\u0000${candidate.stream}\u0000${candidate.itemKey}` });
				continue;
			}
			kept.push(candidate);
		}
		return kept.length === snapshot.candidates.length ? snapshot : { ...snapshot, candidates: kept };
	});
	recordSuppressionUses(agentDir, hits, now);
	return filtered;
}

function sortKey(candidate: { urgencyHint: string }): string {
	return candidate.urgencyHint;
}

export function sortCandidates<T extends { urgencyHint: string; observedAt: string }>(list: T[]): T[] {
	return list.sort((a, b) =>
		sortKey(a) === sortKey(b) ? b.observedAt.localeCompare(a.observedAt) : sortKey(a).localeCompare(sortKey(b)),
	);
}

/** Merge candidates of all successful snapshots plus synthetic ones, assign `c1..cN` ids. */
export function mergeCandidates(snapshots: readonly SourceSnapshot[], extra: readonly Candidate[] = []): Candidate[] {
	const seen = new Set<string>();
	const merged: Candidate[] = [];
	for (const snapshot of snapshots) {
		if (!snapshot.ok) continue;
		for (const candidate of snapshot.candidates) {
			const key = `${candidate.server}\u0000${candidate.stream}\u0000${candidate.itemKey}`;
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push(candidate);
		}
	}
	for (const candidate of extra) {
		const key = `${candidate.server}\u0000${candidate.stream}\u0000${candidate.itemKey}`;
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(candidate);
	}
	const sorted = sortCandidates(merged);
	sorted.forEach((candidate, index) => {
		candidate.id = `c${index + 1}`;
	});
	return sorted;
}

/** The stored payload's `observedAt`, used to decide whether a closed row should reopen. */
export function payloadObservedAt(payload: Record<string, unknown>): string {
	const value = payload.observedAt;
	return typeof value === "string" ? value : "";
}
