/**
 * "This is not mine" as a rule, not a one-off.
 *
 * When the user dismisses an item, the same source thing usually comes back: the next scheduled
 * workflow failure of the same repo, the next message of the same group. Dismissal writes a
 * suppression rule keyed by the stable parts of the payload (repo, workflow, peer) and the source
 * layer drops matching candidates before triage. The file is human-editable:
 * `~/.ton/agent/assistant/suppressions.json`.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ulid } from "../time.ts";
import { getAssistantDir } from "./paths.ts";
import { normalizeGitHubRepo } from "./repo-match.ts";

export interface SuppressionRule {
	id: string;
	source: string;
	repo?: string;
	workflow?: string;
	peer?: string;
	keywords?: string[];
	createdAt: string;
	note?: string;
}

interface SuppressionFile {
	version: 1;
	rules: SuppressionRule[];
}

export interface Suppressible {
	server: string;
	title: string;
	context: string;
	payload: Record<string, unknown>;
}

function filePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "suppressions.json");
}

function read(agentDir: string): SuppressionFile {
	const path = filePath(agentDir);
	if (!existsSync(path)) return { version: 1, rules: [] };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as SuppressionFile;
		return { version: 1, rules: Array.isArray(parsed.rules) ? parsed.rules : [] };
	} catch {
		return { version: 1, rules: [] };
	}
}

function write(agentDir: string, file: SuppressionFile): void {
	writeFileSync(filePath(agentDir), `${JSON.stringify(file, null, 2)}\n`);
}

export function listSuppressions(agentDir: string): SuppressionRule[] {
	return read(agentDir).rules;
}

function sameRule(a: SuppressionRule, b: Omit<SuppressionRule, "id" | "createdAt">): boolean {
	return (
		a.source === b.source &&
		(a.repo ?? "") === (b.repo ?? "") &&
		(a.workflow ?? "") === (b.workflow ?? "") &&
		(a.peer ?? "") === (b.peer ?? "")
	);
}

/** Add a rule unless the same source/repo/workflow/peer is already suppressed. */
export function addSuppression(
	agentDir: string,
	rule: Omit<SuppressionRule, "id" | "createdAt">,
): SuppressionRule | undefined {
	const repo = rule.repo ? normalizeGitHubRepo(rule.repo) : "";
	const normalized = { ...rule, repo: repo || undefined };
	const file = read(agentDir);
	const existing = file.rules.find((entry) => sameRule(entry, normalized));
	if (existing) return undefined;
	const created: SuppressionRule = { ...normalized, id: `sup_${ulid()}`, createdAt: new Date().toISOString() };
	file.rules.push(created);
	write(agentDir, file);
	return created;
}

export function removeSuppression(agentDir: string, ref: string): SuppressionRule | undefined {
	const file = read(agentDir);
	const index = file.rules.findIndex((rule) => rule.id === ref || rule.id.endsWith(ref));
	if (index < 0) return undefined;
	const [removed] = file.rules.splice(index, 1);
	write(agentDir, file);
	return removed;
}

function keywordMatch(rule: SuppressionRule, candidate: Suppressible): boolean {
	if (!rule.keywords || rule.keywords.length === 0) return true;
	const haystack = `${candidate.title}\n${candidate.context}`.toLowerCase();
	return rule.keywords.some((word) => word.trim() && haystack.includes(word.trim().toLowerCase()));
}

/** The source layer calls this before triage; matching candidates never reach the inbox. */
export function candidateSuppressed(rules: readonly SuppressionRule[], candidate: Suppressible): boolean {
	const payloadRepo = typeof candidate.payload.repo === "string" ? normalizeGitHubRepo(candidate.payload.repo) : "";
	const payloadWorkflow = typeof candidate.payload.workflow === "string" ? candidate.payload.workflow : "";
	const refs =
		typeof candidate.payload.refs === "object" && candidate.payload.refs !== null
			? (candidate.payload.refs as Record<string, unknown>)
			: undefined;
	const payloadPeer =
		typeof candidate.payload.peer === "string"
			? candidate.payload.peer
			: typeof candidate.payload.wxid === "string"
				? candidate.payload.wxid
				: typeof refs?.peer === "string"
					? refs.peer
					: typeof refs?.session === "string"
						? refs.session
						: "";
	for (const rule of rules) {
		if (rule.source !== candidate.server) continue;
		if (rule.repo && rule.repo !== payloadRepo) continue;
		if (rule.workflow && rule.workflow !== payloadWorkflow) continue;
		if (rule.peer && rule.peer !== payloadPeer) continue;
		if (keywordMatch(rule, candidate)) return true;
	}
	return false;
}

/**
 * Learn from a dismissal. GitHub Actions failures suppress the whole repo (ownership is a repo
 * property, not a workflow one); chat items suppress the peer; anything else falls back to the
 * source label only when the payload names a stable key.
 */
export function ruleFromDismissal(
	source: string,
	title: string,
	payload: Record<string, unknown>,
): Omit<SuppressionRule, "id" | "createdAt"> | undefined {
	const repo = typeof payload.repo === "string" ? normalizeGitHubRepo(payload.repo) : "";
	if (repo) return { source, repo, note: "不是我的事" };
	const refs =
		typeof payload.refs === "object" && payload.refs !== null ? (payload.refs as Record<string, unknown>) : undefined;
	const peer =
		typeof payload.peer === "string"
			? payload.peer
			: typeof payload.wxid === "string"
				? payload.wxid
				: typeof refs?.peer === "string"
					? refs.peer
					: typeof refs?.session === "string"
						? refs.session
						: "";
	if (peer) return { source, peer, note: "不是我的事" };
	if (source === "ton-mail" && title) return { source, keywords: [title], note: "不是我的事" };
	return undefined;
}
