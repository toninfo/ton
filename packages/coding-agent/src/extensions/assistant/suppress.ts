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
	itemId?: string;
	hits?: number;
	lastUsedAt?: string;
	recent_keys?: string[];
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

const SUPPRESSION_SOURCE_LABELS: Record<string, string> = {
	"ton-memory": "承诺",
	"ton-wechat": "微信",
	"ton-mail": "邮件",
	"github-actions": "GitHub Actions",
};

function suppressionSourceLabel(source: string): string {
	return SUPPRESSION_SOURCE_LABELS[source] ?? source;
}

function humanPeer(peer: string): string {
	const base = peer.split("__")[0] ?? peer;
	const chatroom = /^群_(.+)@chatroom$/.exec(base);
	if (chatroom) return `群 ${chatroom[1]}`;
	const wxid = /^wxid_(.+)$/.exec(base);
	if (wxid) return `联系人 ${wxid[1].slice(0, 8)}…`;
	return base;
}

/** Plain-language label for the memory tab and CLI listing. */
export function describeSuppression(rule: SuppressionRule): string {
	const source = suppressionSourceLabel(rule.source);
	if (rule.peer) return `${source} · 「${humanPeer(rule.peer)}」的消息默认忽略`;
	if (rule.repo) {
		const repo = rule.repo;
		const workflow = rule.workflow ? ` · ${rule.workflow}` : "";
		return `${source} · ${repo}${workflow} 默认忽略`;
	}
	if (rule.keywords?.length) {
		return `${source} · 包含「${rule.keywords.slice(0, 3).join("、")}」默认忽略`;
	}
	return `${source} 默认忽略`;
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
	now = new Date(),
): SuppressionRule | undefined {
	const repo = rule.repo ? normalizeGitHubRepo(rule.repo) : "";
	const normalized = { ...rule, repo: repo || undefined };
	const file = read(agentDir);
	const existing = file.rules.find((entry) => sameRule(entry, normalized));
	if (existing) return undefined;
	const created: SuppressionRule = { ...normalized, id: `sup_${ulid(now)}`, createdAt: now.toISOString() };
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

/** The suppression rule a candidate matches, if any. */
export function matchSuppression(
	rules: readonly SuppressionRule[],
	candidate: Suppressible,
): SuppressionRule | undefined {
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
		if (keywordMatch(rule, candidate)) return rule;
	}
	return undefined;
}

/** The source layer calls this before triage; matching candidates never reach the inbox. */
export function candidateSuppressed(rules: readonly SuppressionRule[], candidate: Suppressible): boolean {
	return matchSuppression(rules, candidate) !== undefined;
}

/** Record which rules suppressed a candidate; each source key counts once per rule window. */
export function recordSuppressionUses(
	agentDir: string,
	matches: readonly { id: string; key: string }[],
	now = new Date(),
): void {
	if (matches.length === 0) return;
	const file = read(agentDir);
	const byId = new Map(file.rules.map((rule) => [rule.id, rule]));
	let changed = false;
	for (const match of matches) {
		const rule = byId.get(match.id);
		if (!rule) continue;
		const recent = Array.isArray(rule.recent_keys) ? rule.recent_keys : [];
		if (recent.includes(match.key)) continue;
		rule.recent_keys = [...recent, match.key].slice(-50);
		rule.hits = (rule.hits ?? 0) + 1;
		rule.lastUsedAt = now.toISOString();
		changed = true;
	}
	if (changed) write(agentDir, file);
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
