/**
 * Shui's pi AgentSession runtime: one long-lived main session, read-only tools auto-run and
 * state-changing tools wait for an explicit one-shot approval held in the same chat thread.
 */

import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ExtensionAPI } from "../../core/extensions/types.ts";
import { isMcpToolName } from "../../core/mcp-servers.ts";
import type { createAgentSession } from "../../core/sdk.ts";
import { SessionManager } from "../../core/session-manager.ts";
import { createShuiChaseListTool } from "./chase.ts";
import { createShuiDailyBriefTool } from "./daily-brief.ts";
import { createEpisodeTool } from "./episodes.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { sessionProfileOptions } from "./models.ts";
import { createMomentScheduleTool, refreshMoment as defaultRefreshMoment, loadMomentState } from "./moment.ts";
import { createMoodUpdateTool } from "./mood.ts";
import { getAssistantDir } from "./paths.ts";
import { refreshPortrait as defaultRefreshPortrait } from "./portrait.ts";
import { DEFAULT_WORK_AGENT_NAME } from "./profile/names.ts";
import { loadSettings } from "./settings.ts";
import { runShuiAgentSession, type ShuiAgentProgressEvent } from "./shui-agent-session.ts";
import { createShuiFollowupTool } from "./shui-followup.ts";
import { createShuiKnowledgeTools } from "./shui-knowledge.ts";
import { isReadOnlyMcpTool, shuiMcpWriteReason, shuiSkillRoots } from "./shui-mcp.ts";
import { shuiRememberTool } from "./shui-memory.ts";
import { createShuiNotesTools } from "./shui-notes.ts";
import { buildShuiAgentSystemPrompt } from "./shui-prompt.ts";
import { createShuiScheduleTool } from "./shui-schedule-tools.ts";
import { createShuiUpdateSelfTool } from "./shui-self-tools.ts";
import { warmShuiRetrieval } from "./shui-semantic-warm.ts";
import { shuiReadStateTool } from "./shui-state.ts";
import { createShuiTaskTools } from "./shui-task-tools.ts";
import { classifyShuiToolCall } from "./shui-tool-policy.ts";
import { createShuiDelegateTool } from "./shui-work-agent.ts";
import { isRecord, str } from "./util.ts";

export { buildShuiAgentSystemPrompt } from "./shui-prompt.ts";

export const SHUI_SESSION_FILENAME = "shui-session.jsonl";
const SHUI_SYNC_FILENAME = "shui-session-sync.json";
const SHUI_APPROVALS_FILENAME = "chat-tool-approvals.json";
const APPROVAL_TTL_MS = 30 * 60_000;
const APPROVED_EXECUTION_TTL_MS = 10 * 60_000;
const MAX_APPROVALS = 100;
const SHUI_AGENT_TIMEOUT_MS = 5 * 60_000;
const SHUI_AGENT_TOOLS = [
	"read",
	"grep",
	"find",
	"ls",
	"shui_look",
	"shui_read_state",
	"shui_knowledge_search",
	"shui_knowledge_read",
	"shui_resolve_colleague",
	"shui_task_add",
	"shui_task_list",
	"shui_schedule_task",
	"shui_followup",
	"shui_daily_brief",
	"shui_chase_list",
	"shui_update_mood",
	"shui_schedule_moment",
	"shui_remember",
	"shui_write_note",
	"shui_read_notes",
	"shui_record_episode",
] as const;

export type ToolApprovalStatus = "open" | "approved" | "rejected" | "consumed" | "expired";

export interface ToolApprovalRecord {
	schema: 1;
	id: string;
	createdAt: string;
	expiresAt: string;
	status: ToolApprovalStatus;
	toolName: string;
	fingerprint: string;
	summary: string;
	scope: string;
	detail?: string;
	/** Exact input captured from the blocked tool call for one-shot resume after approval. */
	toolInput?: unknown;
	questionMessageId?: string;
	resolvedAt?: string;
}

interface ToolApprovalState {
	schema: 1;
	approvals: ToolApprovalRecord[];
}

export function shuiSessionPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), SHUI_SESSION_FILENAME);
}

function shuiSyncPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), SHUI_SYNC_FILENAME);
}

function loadSeenChatIds(agentDir: string): Set<string> {
	try {
		const raw = JSON.parse(readFileSync(shuiSyncPath(agentDir), "utf8")) as unknown;
		if (isRecord(raw) && Array.isArray(raw.seenIds)) {
			return new Set(raw.seenIds.filter((id): id is string => typeof id === "string" && id.length > 0));
		}
	} catch {
		// Missing or malformed sync state starts empty.
	}
	return new Set();
}

function saveSeenChatIds(agentDir: string, ids: Iterable<string>): void {
	const list = [...new Set(ids)].filter(Boolean);
	atomicWriteFile(shuiSyncPath(agentDir), `${JSON.stringify({ schema: 1, seenIds: list.slice(-500) }, null, 2)}\n`);
}

/** Record chat messages that are already represented in the pi session (avoids re-syncing). */
export function markShuiChatSeen(agentDir: string, ids: readonly string[]): void {
	const seen = loadSeenChatIds(agentDir);
	for (const id of ids) if (id) seen.add(id);
	saveSeenChatIds(agentDir, seen);
}

/** Remove the long-lived Shui session and pending tool approvals (used by `chat clear`). */
export function resetShuiAgentState(agentDir: string): void {
	for (const path of [shuiSessionPath(agentDir), shuiApprovalsPath(agentDir), shuiSyncPath(agentDir)]) {
		try {
			unlinkSync(path);
		} catch {
			// Already gone.
		}
	}
}

function shuiApprovalsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), SHUI_APPROVALS_FILENAME);
}

function newApprovalId(now: Date): string {
	return `pa-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function parseApproval(raw: unknown): ToolApprovalRecord | undefined {
	if (!isRecord(raw)) return undefined;
	const id = str(raw.id).trim();
	const toolName = str(raw.toolName).trim();
	const fingerprint = str(raw.fingerprint).trim();
	const summary = str(raw.summary).trim();
	const scope = str(raw.scope).trim();
	const status = raw.status;
	if (
		!id ||
		!toolName ||
		!fingerprint ||
		!summary ||
		!scope ||
		(status !== "open" &&
			status !== "approved" &&
			status !== "rejected" &&
			status !== "consumed" &&
			status !== "expired")
	) {
		return undefined;
	}
	return {
		schema: 1,
		id: id.slice(0, 120),
		createdAt: str(raw.createdAt) || new Date().toISOString(),
		expiresAt: str(raw.expiresAt) || new Date(Date.now() + APPROVAL_TTL_MS).toISOString(),
		status,
		toolName: toolName.slice(0, 80),
		fingerprint: fingerprint.slice(0, 128),
		summary: summary.slice(0, 1000),
		scope: scope.slice(0, 500),
		...(str(raw.detail) ? { detail: str(raw.detail).slice(0, 2000) } : {}),
		...(raw.toolInput !== undefined && raw.toolInput !== null ? { toolInput: raw.toolInput } : {}),
		...(str(raw.questionMessageId) ? { questionMessageId: str(raw.questionMessageId).slice(0, 160) } : {}),
		...(str(raw.resolvedAt) ? { resolvedAt: str(raw.resolvedAt) } : {}),
	};
}

function saveApprovals(agentDir: string, approvals: ToolApprovalRecord[]): void {
	const state: ToolApprovalState = { schema: 1, approvals: approvals.slice(-MAX_APPROVALS) };
	atomicWriteFile(shuiApprovalsPath(agentDir), `${JSON.stringify(state, null, 2)}\n`);
}

function expireApprovals(agentDir: string, now: Date): ToolApprovalRecord[] {
	const path = shuiApprovalsPath(agentDir);
	if (!existsSync(path)) return [];
	let records: ToolApprovalRecord[] = [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (isRecord(raw) && Array.isArray(raw.approvals)) {
			records = raw.approvals.map(parseApproval).filter((entry): entry is ToolApprovalRecord => entry !== undefined);
		}
	} catch {
		return [];
	}
	let changed = false;
	for (const record of records) {
		if ((record.status === "open" || record.status === "approved") && Date.parse(record.expiresAt) <= now.getTime()) {
			record.status = "expired";
			record.resolvedAt = now.toISOString();
			changed = true;
		}
	}
	if (changed) saveApprovals(agentDir, records);
	return records;
}

export function loadToolApprovals(agentDir: string, now = new Date()): ToolApprovalRecord[] {
	return expireApprovals(agentDir, now);
}

export function openToolApprovals(agentDir: string, now = new Date()): ToolApprovalRecord[] {
	return expireApprovals(agentDir, now).filter((entry) => entry.status === "open");
}

export function createOrGetPendingApproval(
	agentDir: string,
	input: {
		toolName: string;
		fingerprint: string;
		summary: string;
		scope: string;
		detail?: string;
		toolInput?: unknown;
	},
	now: Date,
): ToolApprovalRecord {
	const records = expireApprovals(agentDir, now);
	const existing = records.find(
		(entry) =>
			entry.status === "open" && entry.fingerprint === input.fingerprint && entry.toolName === input.toolName,
	);
	if (existing) return existing;
	const record: ToolApprovalRecord = {
		schema: 1,
		id: newApprovalId(now),
		createdAt: now.toISOString(),
		expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(),
		status: "open",
		toolName: input.toolName.slice(0, 80),
		fingerprint: input.fingerprint.slice(0, 128),
		summary: input.summary.slice(0, 1000),
		scope: input.scope.slice(0, 500),
		...(input.detail ? { detail: input.detail.slice(0, 2000) } : {}),
		...(input.toolInput !== undefined ? { toolInput: input.toolInput } : {}),
	};
	records.push(record);
	saveApprovals(agentDir, records);
	return record;
}

export function attachApprovalQuestion(
	agentDir: string,
	id: string,
	questionMessageId: string,
	now = new Date(),
): void {
	const records = expireApprovals(agentDir, now);
	const record = records.find((entry) => entry.id === id);
	if (!record || record.questionMessageId === questionMessageId) return;
	record.questionMessageId = questionMessageId.slice(0, 160);
	saveApprovals(agentDir, records);
}

export function approveToolApproval(agentDir: string, id: string, now: Date): ToolApprovalRecord | undefined {
	const records = expireApprovals(agentDir, now);
	const record = records.find((entry) => entry.id === id);
	if (!record || record.status !== "open") return undefined;
	record.status = "approved";
	record.resolvedAt = now.toISOString();
	record.expiresAt = new Date(now.getTime() + APPROVED_EXECUTION_TTL_MS).toISOString();
	saveApprovals(agentDir, records);
	return record;
}

export function expireApprovedApprovalIfUnused(
	agentDir: string,
	id: string,
	now: Date,
): ToolApprovalRecord | undefined {
	const records = expireApprovals(agentDir, now);
	const record = records.find((entry) => entry.id === id);
	if (!record || record.status !== "approved") return undefined;
	record.status = "expired";
	record.resolvedAt = now.toISOString();
	saveApprovals(agentDir, records);
	return record;
}

export function rejectToolApproval(agentDir: string, id: string, now: Date): ToolApprovalRecord | undefined {
	const records = expireApprovals(agentDir, now);
	const record = records.find((entry) => entry.id === id);
	if (!record || record.status !== "open") return undefined;
	record.status = "rejected";
	record.resolvedAt = now.toISOString();
	saveApprovals(agentDir, records);
	return record;
}

export function consumeApprovedToolApproval(
	agentDir: string,
	input: { toolName: string; fingerprint: string },
	now: Date,
): ToolApprovalRecord | undefined {
	const records = expireApprovals(agentDir, now);
	const record = records.find(
		(entry) =>
			entry.status === "approved" && entry.fingerprint === input.fingerprint && entry.toolName === input.toolName,
	);
	if (!record) return undefined;
	record.status = "consumed";
	record.resolvedAt = now.toISOString();
	saveApprovals(agentDir, records);
	return record;
}

function clippedPreview(value: unknown, max: number): string {
	const text = typeof value === "string" ? value : "";
	if (!text) return "";
	return text.length > max ? `${text.slice(0, max)}\n…（已截断）` : text;
}

function approvalInputPreview(record: ToolApprovalRecord): string {
	if (!isRecord(record.toolInput)) return "";
	const input = record.toolInput;
	if (record.toolName === "bash") {
		const command = clippedPreview(input.command, 900);
		return command ? `命令：\n${command}` : "";
	}
	if (record.toolName === "write") {
		const path = str(input.path).trim() || record.scope;
		const content = clippedPreview(input.content, 700);
		return `路径：${path}${content ? `\n写入内容预览：\n${content}` : ""}`;
	}
	if (record.toolName === "edit") {
		const path = str(input.path).trim() || record.scope;
		const rawEdits = Array.isArray(input.edits) ? input.edits.filter((entry) => isRecord(entry)) : [];
		const edits =
			rawEdits.length > 0 ? rawEdits : input.oldText !== undefined || input.newText !== undefined ? [input] : [];
		const blocks = edits.slice(0, 2).map((entry, index) => {
			const oldText = clippedPreview(entry.oldText, 300);
			const newText = clippedPreview(entry.newText, 300);
			const title = edits.length > 1 ? `第 ${index + 1} 处修改：` : "";
			return `${title}${oldText ? `\n原内容：\n${oldText}` : ""}${newText ? `\n新内容：\n${newText}` : ""}`;
		});
		const more = edits.length > 2 ? `\n… 另 ${edits.length - 2} 处修改` : "";
		return `路径：${path}${blocks.join("")}${more}`;
	}
	return "";
}

export function approvalQuestionText(record: ToolApprovalRecord): string {
	const detail = record.detail?.trim();
	const preview = approvalInputPreview(record);
	const heading =
		preview && record.toolName === "bash"
			? "执行命令"
			: preview && record.toolName === "write"
				? "写入文件"
				: preview && record.toolName === "edit"
					? "修改文件"
					: record.summary;
	const showDetail = detail && detail !== record.summary && !preview ? `\n${detail.slice(0, 600)}` : "";
	const showPreview = preview ? `\n${preview}` : "";
	return `需要你确认：${heading}${showDetail}${showPreview}\n回复「同意」执行，回复「拒绝」取消。`;
}

export interface ShuiSeedMessage {
	id?: string;
	author: "user" | "shui";
	text: string;
	at?: string;
	kind?: string;
}

function appendSeedMessage(sessionManager: SessionManager, message: ShuiSeedMessage): void {
	const text = message.text.trim().slice(0, 1200);
	if (!text) return;
	const timestamp = Date.parse(message.at ?? "") || Date.now();
	if (message.author === "user") {
		sessionManager.appendMessage({
			role: "user",
			content: text,
			timestamp,
		} as never);
	} else {
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "history",
			model: "history",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp,
		} as never);
	}
}

function shouldSyncChatMessage(message: ShuiSeedMessage): boolean {
	if (!message.text.trim()) return false;
	if (message.kind === "task_result" && (message.text.includes("unrecognized_model") || message.text.length > 1200)) {
		return false;
	}
	return true;
}

/**
 * Keep the pi session aligned with messages appended from other entry points (inbox questions,
 * item results, away notices, item answers) without duplicating our own prompt/response.
 */
function syncChatContext(sessionManager: SessionManager, agentDir: string, messages: readonly ShuiSeedMessage[]): void {
	const existing = sessionManager.buildSessionContext().messages;
	const seen = loadSeenChatIds(agentDir);
	const syncFileExists = existsSync(shuiSyncPath(agentDir));
	if (existing.length === 0) {
		for (const message of messages.filter(shouldSyncChatMessage).slice(-12)) {
			appendSeedMessage(sessionManager, message);
		}
	} else if (syncFileExists) {
		for (const message of messages) {
			if (!message.id || seen.has(message.id)) continue;
			if (shouldSyncChatMessage(message)) appendSeedMessage(sessionManager, message);
		}
	}
	for (const message of messages) if (message.id) seen.add(message.id);
	saveSeenChatIds(agentDir, seen);
}

function createLookTool(
	agentDir: string,
	cwd: string,
	portraitRefresh: typeof defaultRefreshPortrait = defaultRefreshPortrait,
	momentRefresh: typeof defaultRefreshMoment = defaultRefreshMoment,
) {
	return defineTool({
		name: "shui_look",
		label: "更新形象",
		description:
			"更新 Shui 的形象照和此刻照片。你想换造型/更新形象时，或对方明确要求换衣服、发型、眼镜、造型、照片时调用。",
		parameters: Type.Object({
			direction: Type.String({ description: "对方要求的完整造型、场景和配饰描述" }),
		}),
		execute: async (_toolCallId, params) => {
			const look = String(params.direction ?? "")
				.trim()
				.slice(0, 1200);
			if (!look) {
				return { content: [{ type: "text" as const, text: "缺少造型要求。" }], details: {} };
			}
			const now = new Date();
			const duty = loadMomentState(agentDir)?.duty ?? "on";
			const safePortrait = async () => {
				try {
					return await portraitRefresh(agentDir, {
						now,
						reason: "chat-look",
						direction: look,
						fresh: true,
						timeoutMs: 180_000,
					});
				} catch (error) {
					return { ok: false, error: error instanceof Error ? error.message : String(error) };
				}
			};
			const safeMoment = async () => {
				try {
					return await momentRefresh({
						agentDir,
						cwd,
						now,
						duty,
						look,
						force: true,
						timeoutMs: 180_000,
					});
				} catch (error) {
					return { ok: false, error: error instanceof Error ? error.message : String(error) };
				}
			};
			const [portrait, moment] = await Promise.all([safePortrait(), safeMoment()]);
			if (portrait.ok && moment.ok) {
				const outfit = moment.state?.outfit?.trim();
				return {
					content: [
						{
							type: "text" as const,
							text: outfit
								? `换好了，已经换成「${outfit}」这一身，头像和此刻照片都更新了。`
								: "换好了，形象照和此刻照片都更新了。",
						},
					],
					details: {},
				};
			}
			const reasons = [
				portrait.ok ? "" : portrait.error || "形象照更新失败",
				moment.ok ? "" : moment.error || "此刻照片更新失败",
			]
				.filter(Boolean)
				.join("；");
			return {
				content: [{ type: "text" as const, text: `换装没完全成功：${reasons || "未知错误"}` }],
				details: {},
			};
		},
	});
}

export interface ShuiAgentTurnOptions {
	agentDir: string;
	cwd?: string;
	prompt: string;
	now?: Date;
	seedMessages?: readonly ShuiSeedMessage[];
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Approved operation whose exact original input should be executed once before the reply turn. */
	approvedTool?: ToolApprovalRecord;
	onProgress?: (event: ShuiAgentProgressEvent) => void;
	/** Test seams. */
	createSession?: typeof createAgentSession;
	portraitRefresh?: typeof defaultRefreshPortrait;
	momentRefresh?: typeof defaultRefreshMoment;
}

export interface ShuiAgentTurnResult {
	reply: string;
	pendingApproval?: ToolApprovalRecord;
	reusedApprovalQuestion?: boolean;
	/** Tool names invoked during this turn (used to avoid duplicate deferred follow-ups). */
	tools?: string[];
}

function captureToolInput(input: unknown): unknown | undefined {
	try {
		const serialized = JSON.stringify(input);
		if (!serialized || Buffer.byteLength(serialized) > 100_000) return undefined;
		return JSON.parse(serialized) as unknown;
	} catch {
		return undefined;
	}
}

function toolResultText(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) =>
			block && typeof block === "object" && (block as { type?: string }).type === "text"
				? String((block as { text?: unknown }).text ?? "")
				: "",
		)
		.filter(Boolean)
		.join("\n")
		.trim();
}

export async function runShuiAgentTurn(options: ShuiAgentTurnOptions): Promise<ShuiAgentTurnResult> {
	const agentDir = options.agentDir;
	const cwd = options.cwd?.trim() || homedir();
	const now = options.now ?? new Date();
	let fullAuto = false;
	let workName = DEFAULT_WORK_AGENT_NAME;
	try {
		const configured = loadSettings(agentDir).settings;
		fullAuto = configured.fullAuto === true;
		workName = configured.workAgentName?.trim() || workName;
	} catch {
		fullAuto = false;
	}
	const turnState: {
		pendingApproval?: ToolApprovalRecord;
		reusedQuestion?: boolean;
		newApprovalCreated?: boolean;
		resumed?: {
			toolName: string;
			fingerprint: string;
			summary: string;
			outcome: string;
			succeeded: boolean;
		};
	} = {};

	const gateExtension = (pi: ExtensionAPI) => {
		pi.on("tool_call", async (event) => {
			if (isMcpToolName(event.toolName) && !isReadOnlyMcpTool(event.toolName)) {
				return { block: true, terminate: false, reason: shuiMcpWriteReason(workName) };
			}
			const decision = classifyShuiToolCall(event.toolName, event.input, { fullAuto, workAgentName: workName });
			if (decision.safe) return undefined;
			if (
				turnState.resumed &&
				event.toolName === turnState.resumed.toolName &&
				decision.fingerprint === turnState.resumed.fingerprint
			) {
				return {
					block: true,
					terminate: true,
					reason: "刚刚确认的操作已经执行过，不要重复调用同一操作。",
				};
			}
			const callNow = new Date();
			const ticket = {
				toolName: event.toolName,
				fingerprint: decision.fingerprint,
				summary: decision.summary,
				scope: decision.scope,
				...(decision.detail ? { detail: decision.detail } : {}),
			};
			const approved = consumeApprovedToolApproval(agentDir, ticket, callNow);
			if (approved) return undefined;
			let record = turnState.pendingApproval;
			if (!record) {
				const before = loadToolApprovals(agentDir, callNow).find(
					(entry) =>
						entry.status === "open" &&
						entry.toolName === ticket.toolName &&
						entry.fingerprint === ticket.fingerprint,
				);
				const toolInput = captureToolInput(event.input);
				record = createOrGetPendingApproval(
					agentDir,
					{ ...ticket, ...(toolInput !== undefined ? { toolInput } : {}) },
					callNow,
				);
				turnState.pendingApproval = record;
				turnState.newApprovalCreated = !before;
				turnState.reusedQuestion = Boolean(record.questionMessageId);
			}
			return {
				block: true,
				terminate: true,
				reason: `已请求用户确认（${record.id}）：${record.summary}。在对方确认前不要重复调用这个工具，也不要继续做需要确认的操作。`,
			};
		});
	};

	await warmShuiRetrieval(agentDir, options.prompt);
	const systemPrompt = buildShuiAgentSystemPrompt({
		agentDir,
		now,
		openApprovals: fullAuto ? [] : openToolApprovals(agentDir, now),
		query: options.prompt,
		fullAuto,
	});
	const profile = sessionProfileOptions(agentDir, "chat");
	const approvedResume = options.approvedTool?.toolInput !== undefined ? options.approvedTool : undefined;
	const turnTimeoutMs = profile.timeoutMs ?? options.timeoutMs ?? SHUI_AGENT_TIMEOUT_MS;
	const result = await runShuiAgentSession({
		agentDir,
		cwd,
		systemPrompt,
		prompt: options.prompt,
		sessionPath: shuiSessionPath(agentDir),
		tools: [...SHUI_AGENT_TOOLS, "codemode"],
		mcp: true,
		skillPaths: shuiSkillRoots(agentDir),
		task: "chat",
		kind: "chat",
		...(profile.modelRef ? { modelRef: profile.modelRef } : {}),
		...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
		...(profile.maxTokens ? { maxTokens: profile.maxTokens } : {}),
		timeoutMs: turnTimeoutMs,
		...(options.signal ? { signal: options.signal } : {}),
		onProgress: (event) => {
			if ((event.type === "text" || event.type === "status") && event.text)
				options.onProgress?.({ type: event.type, text: event.text });
			else if (event.type === "tool_start") options.onProgress?.({ type: "tool_start", toolName: event.toolName });
			else if (event.type === "tool_end")
				options.onProgress?.({ type: "tool_end", toolName: event.toolName, ok: event.ok });
		},
		customTools: [
			createLookTool(
				agentDir,
				cwd,
				options.portraitRefresh ?? defaultRefreshPortrait,
				options.momentRefresh ?? defaultRefreshMoment,
			),
			shuiReadStateTool(agentDir),
			...createShuiKnowledgeTools(agentDir, cwd),
			...createShuiTaskTools(agentDir),
			createShuiDelegateTool(agentDir, {
				now,
				cwd,
				fullAuto,
			}),
			createShuiScheduleTool(agentDir, { now, cwd }),
			createShuiFollowupTool(agentDir, { now, cwd }),
			createShuiDailyBriefTool(agentDir, { now }),
			createShuiChaseListTool(agentDir, { now }),
			createMoodUpdateTool(agentDir),
			createMomentScheduleTool(agentDir),
			shuiRememberTool(agentDir),
			...createShuiNotesTools(agentDir, { now }),
			createEpisodeTool(agentDir, { now }),
			createShuiUpdateSelfTool(agentDir),
		],
		extensionFactories: [{ name: "shui-tool-gate", factory: gateExtension, hidden: true }],
		...(approvedResume
			? {
					beforePrompt: async (session) => {
						const record = approvedResume;
						const consumed = consumeApprovedToolApproval(
							agentDir,
							{ toolName: record.toolName, fingerprint: record.fingerprint },
							now,
						);
						if (!consumed) throw new Error("这条待确认操作已失效或已经执行过了");
						const definition = session.getToolDefinition(record.toolName);
						if (!definition) throw new Error(`找不到工具：${record.toolName}`);
						turnState.resumed = {
							toolName: record.toolName,
							fingerprint: record.fingerprint,
							summary: record.summary,
							outcome: "操作已执行完成。",
							succeeded: true,
						};
						options.onProgress?.({ type: "tool_start", toolName: record.toolName });
						let outcome = "";
						let succeeded = true;
						let previousApprovedDelegate: string | undefined;
						if (record.toolName === "shui_delegate_task") {
							previousApprovedDelegate = process.env.TON_APPROVED_DELEGATE;
							process.env.TON_APPROVED_DELEGATE = "1";
						}
						try {
							const ctx = {
								cwd,
								model: session.model,
								sessionManager: session.sessionManager,
								thinkingLevel: session.thinkingLevel,
							} as never;
							const timeoutSignal = AbortSignal.timeout(
								Math.max(10_000, profile.timeoutMs ?? options.timeoutMs ?? 120_000),
							);
							let toolSignal = timeoutSignal;
							if (options.signal) {
								const combined = new AbortController();
								if (options.signal.aborted) combined.abort();
								else options.signal.addEventListener("abort", () => combined.abort(), { once: true });
								timeoutSignal.addEventListener("abort", () => combined.abort(), { once: true });
								toolSignal = combined.signal;
							}
							const result = await definition.execute(
								`approved-${record.id}`,
								record.toolInput as never,
								toolSignal,
								undefined,
								ctx,
							);
							outcome = toolResultText(result) || "操作已执行完成。";
						} catch (error) {
							succeeded = false;
							outcome = `执行失败：${error instanceof Error ? error.message : String(error)}`;
						} finally {
							if (record.toolName === "shui_delegate_task") {
								if (previousApprovedDelegate === undefined) delete process.env.TON_APPROVED_DELEGATE;
								else process.env.TON_APPROVED_DELEGATE = previousApprovedDelegate;
							}
						}
						options.onProgress?.({ type: "tool_end", toolName: record.toolName, ok: succeeded });
						if (turnState.resumed) {
							turnState.resumed.outcome = outcome;
							turnState.resumed.succeeded = succeeded;
						}
						return `[系统] 用户已批准并已执行操作 ${record.id}（${record.summary}）。\n执行结果：\n${outcome.slice(0, 4000)}\n\n请基于这个结果继续完成用户的原始请求：\n- 还需要低风险或已授权的后续就直接做完；\n- 如果是另一个需要确认的高风险操作，系统会再次拦截并发起确认，不要重复调用刚才已执行的操作；\n- 如果执行失败是因为参数或格式问题，可以修正后再试；\n- 最后用一两句话向对方汇报实际执行结果和进展，不要只回复「好了」。`;
					},
				}
			: {}),
		...(options.seedMessages?.length
			? {
					prepareSession: (sessionManager) => {
						syncChatContext(sessionManager, agentDir, options.seedMessages ?? []);
					},
				}
			: {}),
		...(options.createSession ? { createSession: options.createSession } : {}),
	});
	if (turnState.pendingApproval) {
		const pendingText = approvalQuestionText(turnState.pendingApproval);
		const resumed = turnState.resumed;
		const prefix = resumed
			? resumed.succeeded
				? `已执行：${resumed.summary.slice(0, 260)}\n${resumed.outcome.slice(0, 800)}\n\n`
				: `${resumed.outcome.slice(0, 800)}\n\n`
			: "";
		return {
			reply: `${prefix}${pendingText}`,
			pendingApproval: turnState.pendingApproval,
			reusedApprovalQuestion: Boolean(turnState.reusedQuestion),
		};
	}
	const tools = result.tools;
	const generated = result.assistantText.trim();
	const genericDone = /^(?:好了|完成了|已处理|搞定了?|ok|好的?)[。.!！]?$/i.test(generated);
	if (turnState.resumed && (!generated || genericDone)) {
		const resumed = turnState.resumed;
		const outcome = resumed.outcome.trim().slice(0, 1200) || (resumed.succeeded ? "操作已执行完成。" : "执行失败。");
		const reply = resumed.succeeded
			? `已执行：${resumed.summary.slice(0, 260)}\n${outcome}`
			: outcome.startsWith("执行失败")
				? outcome
				: `执行失败：${outcome}`;
		return { reply, ...(tools ? { tools } : {}) };
	}
	const reply = generated ? generated.slice(0, 6000) : "没有拿到模型的回复，请再试一次。";
	return { reply, ...(tools ? { tools } : {}) };
}

/** Add a passive system note into the pi session after a rejected approval, without an LLM call. */
export function appendShuiAgentNote(agentDir: string, cwd: string, text: string): void {
	const note = text.trim();
	if (!note) return;
	const sessionManager = SessionManager.open(shuiSessionPath(agentDir), undefined, cwd);
	sessionManager.appendMessage({
		role: "user",
		content: `[系统记录] ${note}`,
		timestamp: Date.now(),
	} as never);
}

export { classifyShuiToolCall } from "./shui-tool-policy.ts";
