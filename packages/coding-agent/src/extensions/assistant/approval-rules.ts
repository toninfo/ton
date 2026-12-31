/**
 * Owner-approved "always allow this kind of request" rules.
 *
 * Clicking the always-allow action on an approval card records a rule from the pending request.
 * Colleague requests consult these rules before asking for approval again; background auto tasks
 * receive them as prompt context so matching operations can proceed without another approval.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import { clip, isRecord, str } from "./util.ts";

export type ApprovalRuleSource = "shui-support" | "agent-approval";

export interface ApprovalRule {
	id: string;
	createdAt: string;
	source: ApprovalRuleSource;
	title: string;
	description: string;
	exampleTitle?: string;
	exampleRequest?: string;
	colleagueId?: string;
	colleagueName?: string;
	reason?: string;
	itemId?: string;
	createdBy?: string;
	hits?: number;
	lastUsedAt?: string;
}

interface ApprovalRuleFile {
	schema: 1;
	rules: ApprovalRule[];
}

const MAX_RULES = 200;

export function approvalRulesPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "approval-rules.json");
}

function sanitizeRule(raw: unknown): ApprovalRule | undefined {
	if (!isRecord(raw)) return undefined;
	const source = raw.source === "shui-support" || raw.source === "agent-approval" ? raw.source : undefined;
	const id = clip(str(raw.id).trim(), 80);
	const title = clip(str(raw.title).trim(), 200);
	if (!source || !id || !title) return undefined;
	const description = clip(str(raw.description).trim() || title, 500);
	const exampleTitle = clip(str(raw.exampleTitle).trim(), 200);
	const exampleRequest = clip(str(raw.exampleRequest).trim(), 2000);
	const colleagueId = clip(str(raw.colleagueId).trim(), 120);
	const colleagueName = clip(str(raw.colleagueName).trim(), 120);
	const reason = clip(str(raw.reason).trim(), 300);
	const itemId = clip(str(raw.itemId).trim(), 120);
	const createdBy = clip(str(raw.createdBy).trim(), 40);
	const hits =
		typeof raw.hits === "number" && Number.isFinite(raw.hits) && raw.hits > 0 ? Math.floor(raw.hits) : undefined;
	const lastUsedAt = clip(str(raw.lastUsedAt).trim(), 80);
	return {
		id,
		createdAt: str(raw.createdAt).trim() || new Date().toISOString(),
		source,
		title,
		description,
		...(exampleTitle ? { exampleTitle } : {}),
		...(exampleRequest ? { exampleRequest } : {}),
		...(colleagueId ? { colleagueId } : {}),
		...(colleagueName ? { colleagueName } : {}),
		...(reason ? { reason } : {}),
		...(itemId ? { itemId } : {}),
		...(createdBy ? { createdBy } : {}),
		...(hits ? { hits } : {}),
		...(lastUsedAt ? { lastUsedAt } : {}),
	};
}

export function loadApprovalRules(agentDir: string): ApprovalRule[] {
	const path = approvalRulesPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(parsed) || !Array.isArray(parsed.rules)) return [];
		return parsed.rules
			.map(sanitizeRule)
			.filter((rule): rule is ApprovalRule => rule !== undefined)
			.slice(-MAX_RULES);
	} catch {
		return [];
	}
}

function saveApprovalRules(agentDir: string, rules: ApprovalRule[]): void {
	const state: ApprovalRuleFile = { schema: 1, rules: rules.slice(-MAX_RULES) };
	atomicWriteFile(approvalRulesPath(agentDir), `${JSON.stringify(state, null, 2)}\n`);
}

function normalizeRuleText(value: string): string {
	return value.toLowerCase().replace(/\s+/g, " ").trim();
}

export interface ApprovalRuleDraft {
	source: ApprovalRuleSource;
	title: string;
	description: string;
	exampleTitle?: string;
	exampleRequest?: string;
	colleagueId?: string;
	colleagueName?: string;
	reason?: string;
	itemId?: string;
	createdBy?: string;
}

/** Add a rule, reusing an existing rule with the same example request or description. */
export function addApprovalRule(agentDir: string, draft: ApprovalRuleDraft, now = new Date()): ApprovalRule {
	const rules = loadApprovalRules(agentDir);
	const title = clip(draft.title.trim(), 200) || "已放行的请求";
	const description = clip(draft.description.trim() || title, 500);
	const exampleTitle = clip((draft.exampleTitle ?? "").trim(), 200);
	const exampleRequest = clip((draft.exampleRequest ?? "").trim(), 2000);
	const existing = rules.find(
		(rule) =>
			rule.source === draft.source &&
			((exampleRequest &&
				rule.exampleRequest &&
				normalizeRuleText(rule.exampleRequest) === normalizeRuleText(exampleRequest)) ||
				normalizeRuleText(rule.description) === normalizeRuleText(description)),
	);
	if (existing) return existing;
	const rule: ApprovalRule = {
		id: `rule-${randomBytes(4).toString("hex")}`,
		createdAt: now.toISOString(),
		source: draft.source,
		title,
		description,
		...(exampleTitle ? { exampleTitle } : {}),
		...(exampleRequest ? { exampleRequest } : {}),
		...(draft.colleagueId?.trim() ? { colleagueId: clip(draft.colleagueId.trim(), 120) } : {}),
		...(draft.colleagueName?.trim() ? { colleagueName: clip(draft.colleagueName.trim(), 120) } : {}),
		...(draft.reason?.trim() ? { reason: clip(draft.reason.trim(), 300) } : {}),
		...(draft.itemId?.trim() ? { itemId: clip(draft.itemId.trim(), 120) } : {}),
		...(draft.createdBy?.trim() ? { createdBy: clip(draft.createdBy.trim(), 40) } : {}),
	};
	saveApprovalRules(agentDir, [...rules, rule]);
	return rule;
}

export function recordApprovalRuleUse(agentDir: string, id: string, now = new Date()): ApprovalRule | undefined {
	const rules = loadApprovalRules(agentDir);
	const rule = rules.find((entry) => entry.id === id);
	if (!rule) return undefined;
	rule.hits = (rule.hits ?? 0) + 1;
	rule.lastUsedAt = now.toISOString();
	saveApprovalRules(agentDir, rules);
	return rule;
}

export function removeApprovalRule(agentDir: string, id: string): boolean {
	const rules = loadApprovalRules(agentDir);
	const next = rules.filter((rule) => rule.id !== id);
	if (next.length === rules.length) return false;
	saveApprovalRules(agentDir, next);
	return true;
}

/** Exact normalized request match, checked before asking the judge for a semantic comparison. */
export function findExactApprovalRule(
	rules: readonly ApprovalRule[],
	input: { request: string },
): ApprovalRule | undefined {
	const request = normalizeRuleText(input.request);
	if (!request) return undefined;
	return rules.find((rule) => rule.exampleRequest && normalizeRuleText(rule.exampleRequest) === request);
}

/** Rules rendered for background auto agents; empty when no rules exist. */
export function renderApprovalRulesForPrompt(agentDir: string): string {
	const rules = loadApprovalRules(agentDir);
	if (rules.length === 0) return "";
	const lines: string[] = [];
	let used = 0;
	for (const rule of rules.slice(-20)) {
		const example = rule.exampleRequest ? `（示例：${clip(rule.exampleRequest.replace(/\s+/g, " "), 180)}）` : "";
		const line = `- [${rule.id}] ${rule.description}${example}`;
		if (used + line.length > 2000) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.join("\n");
}

interface SupportRequestRecordLite {
	title?: string;
	request?: string;
	colleagueId?: string;
	colleagueName?: string;
}

function readSupportRequestRecord(agentDir: string, requestId: string): SupportRequestRecordLite | undefined {
	const path = join(getAssistantDir(agentDir), "support-mcp-requests.json");
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(parsed) || !isRecord(parsed.requests)) return undefined;
		const row = parsed.requests[requestId];
		if (!isRecord(row)) return undefined;
		return {
			title: str(row.title).trim() || undefined,
			request: str(row.request).trim() || undefined,
			colleagueId: str(row.colleagueId).trim() || undefined,
			colleagueName: str(row.colleagueName).trim() || undefined,
		};
	} catch {
		return undefined;
	}
}

function parsePayloadText(payload: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(payload) as unknown;
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export interface ApprovalRuleItem {
	id: string;
	title: string;
	payload: string;
}

/** Build a rule draft from the pending approval of an item (colleague request or generic approval). */
export function approvalRuleDraftFromItem(
	agentDir: string,
	item: ApprovalRuleItem,
	noteDetail: Record<string, unknown>,
	actor?: string,
): ApprovalRuleDraft {
	const payload = parsePayloadText(item.payload);
	const origin = str(payload.origin);
	if (origin === "shui-support") {
		const requestId = str(payload.request_id);
		const record = requestId ? readSupportRequestRecord(agentDir, requestId) : undefined;
		const colleagueId = str(payload.colleague_id) || record?.colleagueId || "";
		const colleagueName = str(payload.colleague_name) || record?.colleagueName || "";
		const requestTitle = str(payload.request_title) || record?.title || item.title;
		const requestText =
			str(payload.request_text) ||
			record?.request ||
			str(noteDetail.evidence) ||
			str(payload.body) ||
			str(payload.why) ||
			item.title;
		const reason = str(payload.approval_reason);
		return {
			source: "shui-support",
			title: clip(requestTitle, 200),
			description: clip(
				`同事${colleagueName ? ` ${colleagueName} ` : ""}的请求：${requestTitle}${reason ? `（原审批原因：${reason}）` : ""}`,
				500,
			),
			exampleTitle: clip(requestTitle, 200),
			exampleRequest: clip(requestText, 2000),
			...(colleagueId ? { colleagueId } : {}),
			...(colleagueName ? { colleagueName } : {}),
			...(reason ? { reason } : {}),
			itemId: item.id,
			...(actor ? { createdBy: actor } : {}),
		};
	}
	const message = str(noteDetail.message).trim() || item.title;
	const evidence = str(noteDetail.evidence).trim();
	return {
		source: "agent-approval",
		title: clip(item.title, 200),
		description: clip(message, 500),
		exampleTitle: clip(item.title, 200),
		exampleRequest: clip([message, evidence].filter(Boolean).join("\n") || item.title, 2000),
		itemId: item.id,
		...(actor ? { createdBy: actor } : {}),
	};
}
