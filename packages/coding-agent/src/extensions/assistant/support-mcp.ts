/**
 * Shui 对外助理 MCP：同事 token、独立会话、共享介绍与审批请求。
 * Tokens are stored as SHA-256 hashes in the local support-mcp.json (0600); plaintext is shown once.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { toStored } from "../time.ts";
import {
	type ApprovalRule,
	findExactApprovalRule,
	loadApprovalRules,
	recordApprovalRuleUse,
} from "./approval-rules.ts";
import { enqueueBubble } from "./bubble-queue.ts";
import { postChatQuestion } from "./chat.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { lanAddresses } from "./lan.ts";
import { getAssistantDir } from "./paths.ts";
import { assistantName, shuiCoreFacts, workAgentName } from "./profile/core.ts";
import { loadSelf } from "./self.ts";
import { AssistantService } from "./service.ts";
import { loadSettings } from "./settings.ts";
import {
	judgeDuplicateSupportRequest,
	judgeSupportApprovalRule,
	judgeSupportRequest,
	type SupportJudgeResult,
} from "./support-judge.ts";
import { assessSupportRequest, loadPrivacyTerms } from "./support-policy.ts";
import { answerSupportQuestion } from "./support-qa.ts";
import type { Candidate } from "./types.ts";
import { clip, str } from "./util.ts";
import { toView } from "./view.ts";

export interface SupportColleague {
	id: string;
	name: string;
	note: string;
	enabled: boolean;
	tokenHash: string;
	tokenPrefix: string;
	createdAt: string;
	lastUsedAt: string | null;
	callsDay: string;
	callsToday: number;
	dailyCalls: number;
}

export interface SupportMcpConfig {
	schema: 1;
	enabled: boolean;
	host: string;
	port: number;
	colleagues: SupportColleague[];
}

/** Bumped when the detached server needs a restart to pick up new request handling. */
export const SUPPORT_MCP_API_VERSION = 7;

export interface SupportRequestRecord {
	id: string;
	colleagueId: string;
	colleagueName: string;
	itemId: string;
	title: string;
	request: string;
	createdAt: string;
}

export function supportMcpConfigPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "support-mcp.json");
}

export function supportMcpPidPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "support-mcp.pid");
}

export function supportMcpLogPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "support-mcp.log");
}

function supportMcpRequestsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "support-mcp-requests.json");
}

function supportMcpChannelsDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "channels");
}

/** 助理「上班」总开关关闭时，对外 MCP 自动禁用且不可启用。 */
export function assistantIsWorking(agentDir: string): boolean {
	try {
		return loadSettings(agentDir).settings.enabled !== false;
	} catch {
		return true;
	}
}

function defaultSupportMcpConfig(): SupportMcpConfig {
	return { schema: 1, enabled: false, host: "0.0.0.0", port: 8787, colleagues: [] };
}

function sanitizeDailyCalls(value: unknown): number {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function sanitizeProfile(value: unknown): SupportColleague[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
		.map((entry) => ({
			id: str(entry.id)?.trim() || `c-${randomBytes(4).toString("hex")}`,
			name: str(entry.name)?.trim().slice(0, 60) || "同事",
			note: str(entry.note)?.trim().slice(0, 200) || "",
			enabled: entry.enabled !== false,
			tokenHash: str(entry.tokenHash) || "",
			tokenPrefix: str(entry.tokenPrefix) || "",
			createdAt: str(entry.createdAt) || new Date().toISOString(),
			lastUsedAt: str(entry.lastUsedAt) || null,
			callsDay: str(entry.callsDay) || "",
			callsToday: Number.isFinite(Number(entry.callsToday)) ? Math.max(0, Math.floor(Number(entry.callsToday))) : 0,
			dailyCalls: sanitizeDailyCalls(entry.dailyCalls),
		}))
		.filter((entry) => entry.id);
}

export function loadSupportMcpConfig(agentDir: string): SupportMcpConfig {
	const path = supportMcpConfigPath(agentDir);
	if (!existsSync(path)) return defaultSupportMcpConfig();
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const port = Number(raw.port);
		return {
			schema: 1,
			enabled: raw.enabled === true,
			host: str(raw.host)?.trim() || "0.0.0.0",
			port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 8787,
			colleagues: sanitizeProfile(raw.colleagues),
		};
	} catch {
		return defaultSupportMcpConfig();
	}
}

export function saveSupportMcpConfig(agentDir: string, config: SupportMcpConfig): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWriteFile(supportMcpConfigPath(agentDir), `${JSON.stringify(config, null, 2)}\n`);
}

function today(now = new Date()): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function publicSupportColleague(colleague: SupportColleague): Omit<SupportColleague, "tokenHash"> & {
	hasToken: boolean;
} {
	const { tokenHash: _tokenHash, ...rest } = colleague;
	return { ...rest, hasToken: Boolean(colleague.tokenHash) };
}

export function publicSupportMcpConfig(agentDir: string, config = loadSupportMcpConfig(agentDir)) {
	return {
		schema: 1 as const,
		enabled: config.enabled,
		host: config.host,
		port: config.port,
		endpoint: supportEndpoint(config, agentDir),
		colleagues: config.colleagues.map(publicSupportColleague),
	};
}

function generateToken(): string {
	return `shui_${randomBytes(24).toString("base64url")}`;
}

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function tokenPrefix(token: string): string {
	return token.slice(0, 12);
}

function makeId(): string {
	return `c-${randomBytes(4).toString("hex")}`;
}

export function addSupportColleague(
	agentDir: string,
	input: { name: string; note?: string; dailyCalls?: number },
	now = new Date(),
): { colleague: Omit<SupportColleague, "tokenHash"> & { hasToken: boolean }; token: string } {
	const name = input.name.trim().slice(0, 60);
	if (!name) throw new Error("同事名称不能为空");
	const config = loadSupportMcpConfig(agentDir);
	const token = generateToken();
	const colleague: SupportColleague = {
		id: makeId(),
		name,
		note: input.note?.trim().slice(0, 200) || "",
		enabled: true,
		tokenHash: hashToken(token),
		tokenPrefix: tokenPrefix(token),
		createdAt: now.toISOString(),
		lastUsedAt: null,
		callsDay: today(now),
		callsToday: 0,
		dailyCalls: sanitizeDailyCalls(input.dailyCalls),
	};
	config.colleagues.push(colleague);
	saveSupportMcpConfig(agentDir, config);
	return { colleague: publicSupportColleague(colleague), token };
}

export function rotateSupportColleagueToken(
	agentDir: string,
	id: string,
): { colleague: Omit<SupportColleague, "tokenHash"> & { hasToken: boolean }; token: string } {
	const config = loadSupportMcpConfig(agentDir);
	const colleague = config.colleagues.find((entry) => entry.id === id);
	if (!colleague) throw new Error(`找不到同事：${id}`);
	const token = generateToken();
	colleague.tokenHash = hashToken(token);
	colleague.tokenPrefix = tokenPrefix(token);
	colleague.lastUsedAt = null;
	saveSupportMcpConfig(agentDir, config);
	return { colleague: publicSupportColleague(colleague), token };
}

export function updateSupportColleague(
	agentDir: string,
	id: string,
	patch: { name?: string; note?: string; enabled?: boolean; dailyCalls?: number },
): Omit<SupportColleague, "tokenHash"> & { hasToken: boolean } {
	const config = loadSupportMcpConfig(agentDir);
	const colleague = config.colleagues.find((entry) => entry.id === id);
	if (!colleague) throw new Error(`找不到同事：${id}`);
	if (patch.name !== undefined) {
		const name = patch.name.trim().slice(0, 60);
		if (!name) throw new Error("同事名称不能为空");
		colleague.name = name;
	}
	if (patch.note !== undefined) colleague.note = patch.note.trim().slice(0, 200);
	if (patch.enabled !== undefined) colleague.enabled = patch.enabled;
	if (patch.dailyCalls !== undefined) colleague.dailyCalls = sanitizeDailyCalls(patch.dailyCalls);
	saveSupportMcpConfig(agentDir, config);
	return publicSupportColleague(colleague);
}

export function removeSupportColleague(agentDir: string, id: string): boolean {
	const config = loadSupportMcpConfig(agentDir);
	const next = config.colleagues.filter((entry) => entry.id !== id);
	if (next.length === config.colleagues.length) return false;
	config.colleagues = next;
	saveSupportMcpConfig(agentDir, config);
	return true;
}

export function setSupportMcpServer(
	agentDir: string,
	patch: { enabled?: boolean; host?: string; port?: number },
): ReturnType<typeof publicSupportMcpConfig> {
	const config = loadSupportMcpConfig(agentDir);
	if (patch.enabled === true && !assistantIsWorking(agentDir)) {
		throw new Error("助理未上班，不能启用助理 MCP");
	}
	if (patch.enabled !== undefined) config.enabled = patch.enabled;
	if (patch.host !== undefined) {
		const host = patch.host.trim();
		if (!host) throw new Error("监听地址不能为空");
		config.host = host;
	}
	if (patch.port !== undefined) {
		if (!Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535) {
			throw new Error("端口必须是 1-65535 的整数");
		}
		config.port = patch.port;
	}
	saveSupportMcpConfig(agentDir, config);
	return publicSupportMcpConfig(agentDir, config);
}

export function supportEndpoint(
	config = loadSupportMcpConfig(process.env.TON_CODING_AGENT_DIR || process.env.HOME || "."),
	agentDir?: string,
): string {
	const host =
		config.host === "0.0.0.0" || config.host === "::" ? (lanAddresses(agentDir)[0] ?? "127.0.0.1") : config.host;
	return `http://${host}:${config.port}/mcp`;
}

export function supportMcpClientConfig(endpoint: string, token: string) {
	return {
		mcpServers: {
			shui: {
				type: "http",
				url: endpoint,
				headers: { Authorization: `Bearer ${token}` },
			},
		},
	};
}

export function authenticateSupportToken(
	agentDir: string,
	token: string,
	options: { count?: boolean } = {},
): { ok: true; colleague: SupportColleague } | { ok: false; reason: "invalid" | "limit" | "off" } {
	const raw = token.trim();
	if (!raw) return { ok: false, reason: "invalid" };
	if (!assistantIsWorking(agentDir)) return { ok: false, reason: "off" };
	const config = loadSupportMcpConfig(agentDir);
	if (!config.enabled) return { ok: false, reason: "off" };
	const digest = Buffer.from(hashToken(raw), "hex");
	for (const colleague of config.colleagues) {
		if (!colleague.enabled || !colleague.tokenHash) continue;
		const expected = Buffer.from(colleague.tokenHash, "hex");
		if (expected.length !== digest.length || !timingSafeEqual(expected, digest)) continue;
		if (options.count !== false) {
			const day = today();
			if (colleague.callsDay !== day) {
				colleague.callsDay = day;
				colleague.callsToday = 0;
			}
			if (colleague.dailyCalls > 0 && colleague.callsToday >= colleague.dailyCalls) {
				return { ok: false, reason: "limit" };
			}
			colleague.callsToday += 1;
			colleague.lastUsedAt = new Date().toISOString();
			saveSupportMcpConfig(agentDir, config);
		}
		return { ok: true, colleague };
	}
	return { ok: false, reason: "invalid" };
}

function loadSupportRequests(agentDir: string): Record<string, SupportRequestRecord> {
	const path = supportMcpRequestsPath(agentDir);
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { requests?: unknown };
		if (!raw || typeof raw !== "object" || !raw.requests || typeof raw.requests !== "object") return {};
		const out: Record<string, SupportRequestRecord> = {};
		for (const [id, value] of Object.entries(raw.requests as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const row = value as Record<string, unknown>;
			const record: SupportRequestRecord = {
				id,
				colleagueId: str(row.colleagueId) || "",
				colleagueName: str(row.colleagueName) || "",
				itemId: str(row.itemId) || "",
				title: str(row.title) || "",
				request: str(row.request) || "",
				createdAt: str(row.createdAt) || "",
			};
			if (record.colleagueId && record.itemId) out[id] = record;
		}
		return out;
	} catch {
		return {};
	}
}

function saveSupportRequests(agentDir: string, requests: Record<string, SupportRequestRecord>): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWriteFile(supportMcpRequestsPath(agentDir), `${JSON.stringify({ schema: 1, requests }, null, 2)}\n`);
}

function supportRequestBigrams(text: string): Set<string> {
	const compact = text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
	const grams = new Set<string>();
	for (let i = 0; i + 2 <= compact.length; i += 1) grams.add(compact.slice(i, i + 2));
	return grams;
}

/** Same colleague sending the same request in another wording should reuse the active one. */
function similarSupportRequests(
	existing: { title: string; request: string },
	incoming: { title: string; request: string },
): boolean {
	const norm = (value: string) => value.replace(/\s+/g, " ").trim();
	if (norm(existing.request) === norm(incoming.request)) return true;
	if (existing.title.trim() && norm(existing.title) === norm(incoming.title)) return true;
	const a = supportRequestBigrams(`${existing.title}\n${existing.request}`);
	const b = supportRequestBigrams(`${incoming.title}\n${incoming.request}`);
	if (a.size === 0 || b.size === 0) return false;
	let shared = 0;
	for (const gram of a) if (b.has(gram)) shared += 1;
	return shared / Math.min(a.size, b.size) >= 0.55 || shared / (a.size + b.size - shared) >= 0.45;
}

export interface CreateSupportRequestOptions {
	/** Tests inject this; production starts the detached auto runner. */
	spawnAuto?: (itemId: string) => void;
	/** Tests inject this; production asks the configured judge model. */
	judge?: (
		title: string,
		request: string,
		sensitiveTerms: readonly string[],
	) => Promise<SupportJudgeResult | undefined>;
	/** Tests inject this; production answers simple questions with Shui's lightweight session. */
	answer?: (input: { title: string; request: string }) => Promise<string | undefined>;
	/** Tests inject this; production asks the judge whether the request duplicates an active one. */
	duplicateJudge?: (input: {
		title: string;
		request: string;
		active: SupportRequestRecord[];
	}) => Promise<{ duplicateOf?: string } | undefined>;
	/** Tests inject this; production asks the judge whether a saved always-allow rule covers the request. */
	ruleJudge?: (
		incoming: { title: string; request: string; colleagueName: string },
		rules: readonly ApprovalRule[],
	) => Promise<{ ruleId?: string } | undefined>;
}

export async function createSupportRequest(
	agentDir: string,
	colleague: SupportColleague,
	input: { title?: string; request: string },
	now = new Date(),
	options: CreateSupportRequestOptions = {},
): Promise<{
	request_id: string;
	item_id: string;
	status: "pending_approval" | "running" | "done";
	title: string;
	reply?: string;
}> {
	const request = input.request.trim().slice(0, 4000);
	if (!request) throw new Error("request 不能为空");
	const id = `req-${randomBytes(5).toString("hex")}`;
	const title = (input.title?.trim() || request.split(/\r?\n/)[0] || "同事请求").slice(0, 40);
	const itemKey = `shui-support:${id}`;
	const service = new AssistantService({
		agentDir,
		cwd: homedir(),
		...(options.spawnAuto ? { spawnAuto: options.spawnAuto } : {}),
	});
	try {
		const requests = loadSupportRequests(agentDir);
		const activeCandidates: SupportRequestRecord[] = [];
		for (const existing of Object.values(requests)) {
			if (existing.colleagueId !== colleague.id) continue;
			const createdMs = Date.parse(existing.createdAt);
			if (!Number.isFinite(createdMs) || now.getTime() - createdMs > 30 * 60_000) continue;
			const status = supportRequestStatusForItem(service, existing);
			if (
				status.status !== "pending_approval" &&
				status.status !== "approved" &&
				status.status !== "running" &&
				status.status !== "waiting_user"
			) {
				continue;
			}
			if (similarSupportRequests(existing, { title, request })) {
				return {
					request_id: existing.id,
					item_id: existing.itemId,
					status: status.status === "pending_approval" ? "pending_approval" : "running",
					title: existing.title,
				};
			}
			activeCandidates.push(existing);
		}
		if (activeCandidates.length > 0) {
			const duplicateJudge =
				options.duplicateJudge ??
				((input: { title: string; request: string; active: SupportRequestRecord[] }) =>
					judgeDuplicateSupportRequest(agentDir, input, input.active));
			let duplicateOf = "";
			try {
				const result = await duplicateJudge({ title, request, active: activeCandidates });
				duplicateOf = result?.duplicateOf ?? "";
			} catch {
				duplicateOf = "";
			}
			const existing = activeCandidates.find((item) => item.id === duplicateOf);
			if (existing) {
				const status = supportRequestStatusForItem(service, existing);
				return {
					request_id: existing.id,
					item_id: existing.itemId,
					status: status.status === "pending_approval" ? "pending_approval" : "running",
					title: existing.title,
				};
			}
		}
		const terms = loadPrivacyTerms(agentDir);
		const deterministic = assessSupportRequest(title, request, terms);
		let risk: { needsApproval: boolean; reason?: string } = deterministic.needsApproval
			? deterministic
			: { needsApproval: service.settings.fullAuto !== true };
		let route: "answer" | "task" = "task";
		if (!deterministic.needsApproval) {
			const judge =
				options.judge ??
				((t: string, r: string, list: readonly string[]) => judgeSupportRequest(agentDir, t, r, list));
			let judged: SupportJudgeResult | undefined;
			try {
				judged = await judge(title, request, terms);
			} catch {
				judged = undefined;
			}
			if (!judged) {
				risk = {
					needsApproval: true,
					...(service.settings.fullAuto === true ? { reason: "判官无法判断是否安全，先请主人确认" } : {}),
				};
			} else if (judged.needsApproval) {
				risk = { needsApproval: true, reason: `判官：${judged.reason ?? "疑似隐私或高风险操作"}` };
			} else if (judged.route === "answer") {
				route = "answer";
				risk = { needsApproval: false };
			} else {
				risk = { needsApproval: service.settings.fullAuto !== true };
			}
		}
		if (route === "answer" && !risk.needsApproval) {
			const answer = options.answer
				? await options.answer({ title, request }).catch(() => undefined)
				: await answerSupportQuestion({
						agentDir,
						cwd: homedir(),
						colleagueId: colleague.id,
						colleagueName: colleague.name,
						question: request,
					}).catch(() => undefined);
			if (answer?.trim()) {
				return { request_id: "", item_id: "", status: "done", reply: answer.trim(), title };
			}
			// Lightweight Q&A failed; fall back to normal task flow.
			risk = { needsApproval: service.settings.fullAuto !== true };
		}
		const initialRiskReason = "reason" in risk && typeof risk.reason === "string" ? risk.reason : "";
		let matchedRule: ApprovalRule | undefined;
		if (risk.needsApproval) {
			const rules = loadApprovalRules(agentDir).filter((rule) => rule.source === "shui-support");
			if (rules.length > 0) {
				const incoming = { title, request, colleagueName: colleague.name };
				matchedRule = findExactApprovalRule(rules, { request });
				if (!matchedRule) {
					try {
						const verdict = options.ruleJudge
							? await options.ruleJudge(incoming, rules)
							: await judgeSupportApprovalRule(agentDir, incoming, rules);
						matchedRule = rules.find((rule) => rule.id === verdict?.ruleId);
					} catch {
						matchedRule = undefined;
					}
				}
				if (matchedRule) {
					recordApprovalRuleUse(agentDir, matchedRule.id, now);
					risk = { needsApproval: false };
					route = "task";
				}
			}
		}
		const riskReason = initialRiskReason || (matchedRule ? `已按放行规则自动执行：${matchedRule.description}` : "");
		const candidate: Candidate = {
			id: itemKey,
			server: "ton",
			stream: "notify",
			itemKey,
			title: clip(`同事${colleague.name}请求：${title}`, 60),
			context: clip(`同事 ${colleague.name} · 助理 MCP`, 80),
			urgencyHint: "P2",
			observedAt: toStored(now),
			suggested: "none",
			payload: {
				why: clip(request, 300),
				type: "notify",
				body: clip(request, 2000),
				source: "shui-support",
				kind: "approval",
				request_id: id,
				request_title: clip(title, 200),
				request_text: clip(request, 2000),
				colleague_id: colleague.id,
				colleague_name: colleague.name,
				origin: "shui-support",
				...(riskReason ? { approval_reason: clip(riskReason, 300) } : {}),
				...(matchedRule
					? {
							approval_rule_id: matchedRule.id,
							approval_rule_title: clip(matchedRule.description, 200),
						}
					: {}),
			},
		};
		const inserted = service.store.insertItem(candidate, now);
		service.store.updateItem(inserted.id, { why: clip(request, 300), reported_at: toStored(now) });
		service.store.setState(inserted.id, { to: "reported", now, actor: "system", reason: "shui-support" });
		let autoStarted = false;
		if (!risk.needsApproval) {
			service.store.updateItem(inserted.id, { auto_kind: "agent" });
			try {
				await service.dispatchSupportAuto(
					inserted.id,
					now,
					matchedRule
						? {
								message: `按放行规则自动执行同事请求（${matchedRule.id}）`,
								reason: "support_approval_rule",
							}
						: undefined,
				);
				autoStarted = true;
			} catch {
				// The detached runner could not start; fall back to the owner approval path below.
				service.store.updateItem(inserted.id, { auto_kind: null });
			}
		}
		if (!autoStarted) {
			service.note(
				inserted.id,
				{
					status: "waiting_user",
					message: `同事${colleague.name}请求：${title}`,
					evidence: request.slice(0, 2000),
					approval: true,
				},
				now,
			);
			await postChatQuestion(agentDir, {
				text: `同事 ${colleague.name} 通过助理 MCP 提交了请求：${title}\n\n${request}\n\n${riskReason ? `${riskReason}。\n\n` : ""}回复「同意」开始执行，回复「拒绝」放弃。`,
				itemId: inserted.id,
				itemTitle: clip(`同事${colleague.name}请求：${title}`, 120),
				now,
				supportRequestId: id,
				approval: true,
			});
			const view = toView(service.store.getItem(inserted.id) ?? inserted);
			// Present the approval card immediately when the assistant is on duty and mark it delivered,
			// so the next tick's notify policy does not queue the same card a second time.
			if (service.settings.enabled) {
				enqueueBubble(agentDir, view);
				service.store.updateItem(inserted.id, { notified_at: toStored(now) });
				service.store.event({
					now,
					actor: "system",
					action: "notified",
					itemId: inserted.id,
					detail: { bubble: true },
				});
			}
		}
		requests[id] = {
			id,
			colleagueId: colleague.id,
			colleagueName: colleague.name,
			itemId: inserted.id,
			title,
			request,
			createdAt: now.toISOString(),
		};
		saveSupportRequests(agentDir, requests);
		return {
			request_id: id,
			item_id: inserted.id,
			status: autoStarted ? "running" : "pending_approval",
			title,
		};
	} finally {
		await service.close();
	}
}

export type SupportRequestStatusValue =
	| "pending_approval"
	| "approved"
	| "running"
	| "done"
	| "rejected"
	| "failed"
	| "blocked"
	| "waiting_user";

export interface SupportRequestStatus {
	request_id: string;
	status: SupportRequestStatusValue;
	title: string;
	message: string;
}

function supportRequestStatusForItem(service: AssistantService, record: SupportRequestRecord): SupportRequestStatus {
	const requestId = record.id;
	const item = service.store.getItem(record.itemId);
	if (!item) return { request_id: requestId, status: "rejected", title: record.title, message: "请求事项已不存在" };
	const events = service.store.eventsForItem(item.id);
	let approvedIndex = -1;
	let rejectedIndex = -1;
	for (let i = events.length - 1; i >= 0 && (approvedIndex < 0 || rejectedIndex < 0); i -= 1) {
		const action = events[i]?.action;
		if (action === "approval" && approvedIndex < 0) approvedIndex = i;
		if (action === "approval_rejected" && rejectedIndex < 0) rejectedIndex = i;
	}
	const rejected = item.close_reason === "approval_rejected" || (rejectedIndex >= 0 && rejectedIndex > approvedIndex);
	const approvedEvent = approvedIndex >= 0;
	let resultMessage = "";
	let resultStatus = "";
	// Only notes after the latest approval describe the execution result; the initial approval
	// request itself is also stored as a waiting_user agent note and must not mask the running state.
	for (let i = events.length - 1; i > approvedIndex && i >= 0; i -= 1) {
		const event = events[i];
		if (!event || event.action !== "agent_note") continue;
		try {
			const detail = JSON.parse(event.detail ?? "{}") as Record<string, unknown>;
			const status = str(detail.status) || "";
			const message = str(detail.message) || "";
			if (status && message && detail.approval !== true) {
				resultStatus = status;
				resultMessage = message;
				break;
			}
		} catch {
			// Ignore malformed detail rows.
		}
	}
	if (item.needs_approval === 1) {
		return { request_id: requestId, status: "pending_approval", title: record.title, message: "等待主人审批" };
	}
	if (rejected) {
		return {
			request_id: requestId,
			status: "rejected",
			title: record.title,
			message: resultMessage || "主人已拒绝",
		};
	}
	if (resultStatus === "failed")
		return { request_id: requestId, status: "failed", title: record.title, message: resultMessage };
	if (resultStatus === "blocked")
		return { request_id: requestId, status: "blocked", title: record.title, message: resultMessage };
	if (resultStatus === "waiting_user")
		return { request_id: requestId, status: "waiting_user", title: record.title, message: resultMessage };
	if (resultStatus === "done")
		return {
			request_id: requestId,
			status: "done",
			title: record.title,
			message: resultMessage || "已完成",
		};
	if (item.state === "deleted" || item.close_reason === "deleted")
		return { request_id: requestId, status: "rejected", title: record.title, message: "请求已删除" };
	if (resultStatus === "progress" || resultStatus === "verifying")
		return {
			request_id: requestId,
			status: "running",
			title: record.title,
			message: resultMessage || (resultStatus === "verifying" ? "正在验证" : "正在执行"),
		};
	if (item.state === "done")
		return {
			request_id: requestId,
			status: "failed",
			title: record.title,
			message: `事项已关闭，但没有收到执行结果说明；请重新提交请求或让${workAgentName(service.agentDir)}回写结果`,
		};
	if (item.state === "working")
		return { request_id: requestId, status: "running", title: record.title, message: resultMessage || "正在执行" };
	if (approvedEvent)
		return {
			request_id: requestId,
			status: "approved",
			title: record.title,
			message: resultMessage || "已批准，准备执行",
		};
	return { request_id: requestId, status: "pending_approval", title: record.title, message: "等待主人审批" };
}

export async function supportRequestStatus(
	agentDir: string,
	colleagueId: string,
	requestId: string,
): Promise<SupportRequestStatus | null> {
	const requests = loadSupportRequests(agentDir);
	const record = requests[requestId];
	if (!record || record.colleagueId !== colleagueId) return null;
	const service = new AssistantService({ agentDir, cwd: homedir() });
	try {
		return supportRequestStatusForItem(service, record);
	} finally {
		await service.close();
	}
}

export interface SupportTraceEntry {
	id: string;
	kind: "request" | "ask";
	at: string;
	colleagueId: string;
	colleagueName: string;
	title?: string;
	body: string;
	reply?: string;
	requestId?: string;
	itemId?: string;
	status?: SupportRequestStatusValue;
	result?: string;
}

export interface SupportTraceResult {
	schema: 1;
	entries: SupportTraceEntry[];
	total: number;
}

/** Owner-side audit trail: support-MCP requests (with state) and per-colleague ask transcripts. */
export async function supportTraces(
	agentDir: string,
	options: { colleagueId?: string; limit?: number } = {},
): Promise<SupportTraceResult> {
	const requests = loadSupportRequests(agentDir);
	const config = loadSupportMcpConfig(agentDir);
	const names = new Map<string, string>();
	const configured = new Set<string>();
	for (const colleague of config.colleagues) {
		names.set(colleague.id, colleague.name);
		configured.add(colleague.id);
	}
	const colleagueId = options.colleagueId?.trim() || undefined;
	const entries: SupportTraceEntry[] = [];

	const base = supportMcpChannelsDir(agentDir);
	if (existsSync(base)) {
		let dirs: string[] = [];
		try {
			dirs = readdirSync(base, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name);
		} catch {
			dirs = [];
		}
		for (const dir of dirs) {
			// Removed tokens are hidden from the UI; their files stay on disk (and return if re-added).
			if (!configured.has(dir)) continue;
			if (colleagueId && dir !== colleagueId) continue;
			const messages = loadSupportChat(agentDir, dir);
			const colleagueName = names.get(dir) ?? dir;
			let pending: { index: number; message: SupportChatMessage } | undefined;
			for (let i = 0; i < messages.length; i += 1) {
				const message = messages[i];
				if (!message) continue;
				if (message.role === "user") {
					if (pending) {
						entries.push({
							id: `ask:${dir}:${pending.index}`,
							kind: "ask",
							at: pending.message.at || "",
							colleagueId: dir,
							colleagueName,
							body: pending.message.text,
						});
					}
					pending = { index: i, message };
				} else if (pending) {
					entries.push({
						id: `ask:${dir}:${pending.index}`,
						kind: "ask",
						at: pending.message.at || "",
						colleagueId: dir,
						colleagueName,
						body: pending.message.text,
						reply: message.text,
					});
					pending = undefined;
				}
			}
			if (pending) {
				entries.push({
					id: `ask:${dir}:${pending.index}`,
					kind: "ask",
					at: pending.message.at || "",
					colleagueId: dir,
					colleagueName,
					body: pending.message.text,
				});
			}
		}
	}

	const requestRecords = Object.values(requests).filter(
		(record) => configured.has(record.colleagueId) && (!colleagueId || record.colleagueId === colleagueId),
	);
	if (requestRecords.length > 0) {
		const service = new AssistantService({ agentDir, cwd: homedir() });
		try {
			for (const record of requestRecords) {
				let status: SupportRequestStatus | undefined;
				try {
					status = supportRequestStatusForItem(service, record);
				} catch {
					status = undefined;
				}
				entries.push({
					id: `request:${record.id}`,
					kind: "request",
					at: record.createdAt,
					colleagueId: record.colleagueId,
					colleagueName: names.get(record.colleagueId) ?? record.colleagueName,
					title: record.title || "请求",
					body: record.request,
					requestId: record.id,
					itemId: record.itemId,
					status: status?.status ?? "pending_approval",
					result: status?.message ?? "",
				});
			}
		} finally {
			await service.close();
		}
	}

	entries.sort((a, b) => {
		const ta = Date.parse(a.at);
		const tb = Date.parse(b.at);
		if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
		return b.at.localeCompare(a.at);
	});
	const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
	return { schema: 1, entries: entries.slice(0, limit), total: entries.length };
}

export const SUPPORT_WAIT_DEFAULT_SECONDS = 30;
export const SUPPORT_WAIT_MAX_SECONDS = 300;

/** Clamp `wait_seconds` from an MCP call; absent/invalid falls back to the default. */
export function supportWaitSeconds(value: unknown): number {
	if (value === undefined || value === null || value === "") return SUPPORT_WAIT_DEFAULT_SECONDS;
	const n = Number(value);
	if (!Number.isFinite(n)) return SUPPORT_WAIT_DEFAULT_SECONDS;
	return Math.min(SUPPORT_WAIT_MAX_SECONDS, Math.max(0, Math.floor(n)));
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const SUPPORT_SETTLED_STATUSES: ReadonlySet<SupportRequestStatusValue> = new Set([
	"done",
	"failed",
	"blocked",
	"rejected",
]);

/** True once the request reached a final outcome; approval, queueing, running and waiting all keep waiting. */
export function supportRequestSettled(status: SupportRequestStatus | null | undefined): boolean {
	return !status || SUPPORT_SETTLED_STATUSES.has(status.status);
}

/** Poll until the request reaches a final outcome or the wait window ends. */
export async function waitSupportRequestStatus(
	agentDir: string,
	colleagueId: string,
	requestId: string,
	options: { waitSeconds?: number; pollMs?: number } = {},
): Promise<Awaited<ReturnType<typeof supportRequestStatus>>> {
	const seconds = options.waitSeconds ?? SUPPORT_WAIT_DEFAULT_SECONDS;
	const pollMs = Math.max(100, options.pollMs ?? 500);
	let current = await supportRequestStatus(agentDir, colleagueId, requestId);
	if (supportRequestSettled(current) || seconds <= 0) return current;
	const deadline = Date.now() + seconds * 1000;
	while (Date.now() < deadline) {
		await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
		current = await supportRequestStatus(agentDir, colleagueId, requestId);
		if (supportRequestSettled(current)) return current;
	}
	return current;
}

function supportChannelDir(agentDir: string, colleagueId: string): string {
	return join(supportMcpChannelsDir(agentDir), colleagueId.replace(/[^a-zA-Z0-9._-]/g, "_"));
}

interface SupportChatMessage {
	role: "user" | "assistant";
	at: string;
	text: string;
}

function loadSupportChat(agentDir: string, colleagueId: string): SupportChatMessage[] {
	const path = join(supportChannelDir(agentDir, colleagueId), "chat.json");
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { messages?: unknown };
		if (!Array.isArray(raw.messages)) return [];
		return raw.messages.filter(
			(entry): entry is SupportChatMessage =>
				Boolean(entry) &&
				typeof entry === "object" &&
				(entry as SupportChatMessage).role !== undefined &&
				((entry as SupportChatMessage).role === "user" || (entry as SupportChatMessage).role === "assistant") &&
				typeof (entry as SupportChatMessage).text === "string",
		);
	} catch {
		return [];
	}
}

export function supportPublicProfile(agentDir: string) {
	const facts = shuiCoreFacts(agentDir);
	const self = loadSelf(agentDir);
	return {
		name: assistantName(agentDir),
		role: facts.role,
		intro: self?.intro?.trim().slice(0, 600) || "",
		capabilities: [
			"shui_request：向 Shui 提问或提交任务/操作（查资料、问答、写操作、发消息、查实时数据、改配置等统一入口）；Full Auto 时普通请求自动执行并把结果写入状态，仅疑似涉及主人隐私或高风险操作才请主人审批；未开启 Full Auto 时全部需主人审批；支持 wait_seconds 阻塞等待（默认 30 秒，最大 300 秒，建议尽量设长）；若返回非终态或 timed_out=true，应继续调用 shui_wait 轮询，不要结束本轮等待主人通知",
			"shui_wait：继续等待/轮询已提交请求，可重复调用；每次 wait_seconds 可设 60–300 秒；超时仍非终态时应继续调用",
			"shui_check：立即查询请求状态与结果，不等待（恢复上下文时使用，不替代持续轮询）",
		],
	};
}
