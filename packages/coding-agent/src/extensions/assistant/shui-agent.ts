/**
 * Shui's pi AgentSession runtime: one long-lived main session, read-only tools auto-run and
 * state-changing tools wait for an explicit one-shot approval held in the same chat thread.
 */

import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import type { AgentSession } from "../../core/agent-session.ts";
import { CIFS_REDLINE } from "../../core/cifs-safety.ts";
import { defineTool, type ExtensionAPI } from "../../core/extensions/types.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { SessionManager } from "../../core/session-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { formatRecentAgentContext } from "../kb/agents/recent.ts";
import { formatLocalIso } from "../time.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { refreshMoment as defaultRefreshMoment, loadMomentState } from "./moment.ts";
import { getAssistantDir } from "./paths.ts";
import { refreshPortrait as defaultRefreshPortrait } from "./portrait.ts";
import { assistantName, renderShuiCore, shuiCoreFacts } from "./profile/core.ts";
import { readIdentity } from "./profile/identity.ts";
import { readShuiContext } from "./profile/prompt.ts";
import { renderSelfForPrompt } from "./self.ts";
import { loadSettings } from "./settings.ts";
import { classifyShuiToolCall } from "./shui-tool-policy.ts";
import { isRecord, str } from "./util.ts";

export const SHUI_SESSION_FILENAME = "shui-session.jsonl";
const SHUI_SYNC_FILENAME = "shui-session-sync.json";
const SHUI_APPROVALS_FILENAME = "chat-tool-approvals.json";
const APPROVAL_TTL_MS = 30 * 60_000;
const APPROVED_EXECUTION_TTL_MS = 10 * 60_000;
const MAX_APPROVALS = 100;
const SHUI_AGENT_TIMEOUT_MS = 5 * 60_000;
const SHUI_AGENT_TOOLS = ["read", "grep", "find", "ls", "bash", "edit", "write", "shui_look"] as const;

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

export function approvalQuestionText(record: ToolApprovalRecord): string {
	const detail = record.detail?.trim();
	const showDetail = detail && detail !== record.summary ? `\n${detail.slice(0, 600)}` : "";
	return `需要你确认：${record.summary}${showDetail}\n回复「同意」执行，回复「拒绝」取消。`;
}

export function buildShuiAgentSystemPrompt(options: {
	agentDir: string;
	now: Date;
	openApprovals?: readonly ToolApprovalRecord[];
}): string {
	const { agentDir, now } = options;
	let core = "";
	let identity = "";
	let self = "";
	let profile = "";
	let momentLine = "";
	let workspaces = "";
	let agentActivity = "";
	try {
		core = renderShuiCore(agentDir);
	} catch {
		// Optional persona facts.
	}
	try {
		identity = readIdentity(agentDir).text.trim();
	} catch {
		// Optional identity.
	}
	try {
		self = renderSelfForPrompt(agentDir, 1200);
	} catch {
		// Optional self-model.
	}
	try {
		profile = readShuiContext(agentDir, { maxProfileBytes: 1400 }).profile;
	} catch {
		// Optional profile.
	}
	try {
		const moment = loadMomentState(agentDir);
		if (moment && (moment.activity || moment.mood)) {
			momentLine = `${moment.activity || "—"} · ${moment.mood || "—"}（只是此刻的自述，不是事实记录）`;
		}
	} catch {
		// Optional moment state.
	}
	try {
		agentActivity = formatRecentAgentContext(agentDir, { limit: 5, sinceDays: 14 });
	} catch {
		// Optional recent agent activity.
	}
	try {
		const settings = loadSettings(agentDir).settings;
		const lines = settings.workspaces.slice(0, 6).map((workspace) => {
			const name = workspace.name?.trim() || workspace.path;
			return `- ${name}: ${workspace.path}`;
		});
		if (settings.repoRoots.length > 0) lines.push(`- 仓库根目录: ${settings.repoRoots.slice(0, 4).join("、")}`);
		workspaces = lines.join("\n");
	} catch {
		// Optional workspaces.
	}
	const role = (() => {
		try {
			return shuiCoreFacts(agentDir).role;
		} catch {
			return "特助";
		}
	})();
	let name = "Shui";
	try {
		name = assistantName(agentDir) || name;
	} catch {
		// Default name.
	}
	const lines = [
		`你是 ${name}，对方的${role}。现在是 ${formatLocalIso(now)}。你在 Ton Desk 的「对话」里直接和对方说话，也可以调用工具实际查事情、改文件或执行命令。`,
		"",
		"## 说话方式（必须遵守）",
		"- 中文回复，先说结论，再给必要细节。对方话很短时，你也尽量短；普通聊天一般 1–3 句。",
		"- 不要写长篇自我检讨、不要反复说「我认」「是我弄错了」；被纠正时一句认下并给出正确结果或下一步即可。",
		"- 不要复述你接下来打算怎么交代给别人，不要加收尾客套话，不要重复确认已经确认过的事情。",
		"- 不要替用户给工作代理加步骤或边界；只办用户要求的事。用户说「不用管了/停止」就立即停止相关动作和确认。",
		"- 事实必须以工具结果或上下文为准，不确定就直说。工具输出只提炼结论和关键证据，不要把原始报告或日志整段贴回去。",
		"- 不要主动提起你的形象日记/自述；那些不是事实记录，也不能当作已做过某事的依据。",
		"",
		"## 工具与确认",
		"- 只读工具（read/grep/find/ls）和只读 shell/ssh 查询可以直接调用。",
		"- 有副作用的操作（write/edit 或写操作命令）会被系统拦住，自动向对方发起一次确认；被拦住后简短说明并停止，不要重复调用，等对方确认后再继续。",
		"- 确认只会授权同一项操作一次；操作完成后就结束；不要自行扩大范围或修改参数绕过确认。",
		"- 不要泄露密钥、密码、token；不要执行范围外的破坏性操作。",
		`- ${CIFS_REDLINE.replace(/\n+/g, " ")}`,
		"",
		"## 当前背景",
		`- 工作时间：${formatLocalIso(now)}`,
		...(core ? [core] : []),
		...(identity ? [`### 身份设定\n${identity}`] : []),
		...(self ? [`### 自我摘要\n${self}`] : []),
		...(profile ? [`### 对对方的了解\n${profile}`] : []),
		...(momentLine ? [`- 此刻状态：${momentLine}`] : []),
		...(workspaces ? [`### 常用工作区\n${workspaces}`] : []),
		...(agentActivity ? [`### 最近在其它编程 Agent\n${agentActivity}`] : []),
	];
	if (options.openApprovals && options.openApprovals.length > 0) {
		lines.push(
			"",
			"当前还有操作在等待对方确认（不要重复发起，也不要假设已经允许）：",
			...options.openApprovals.map((entry) => `- ${entry.id}：${entry.summary}`),
		);
	}
	lines.push(
		"",
		"## 可用工具",
		"- 只读：read、grep、find、ls、只读 bash/ssh 查询",
		"- 写/命令：bash、edit、write（有副作用时系统会自动向对方确认）",
		"- 换装：shui_look（仅当对方明确要求换衣服/发型/造型/照片时调用）",
	);
	return lines.filter(Boolean).join("\n");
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
		description: "更新 Shui 的形象照和此刻照片。只在对方明确要求换衣服、发型、眼镜、整体造型或更新形象照片时调用。",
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
			let triageModel = "deepseek-flash";
			try {
				triageModel = loadSettings(agentDir).settings.triageModel || triageModel;
			} catch {
				// Use default.
			}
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
						triageModel,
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
	/** Test seams. */
	createSession?: typeof createAgentSession;
	portraitRefresh?: typeof defaultRefreshPortrait;
	momentRefresh?: typeof defaultRefreshMoment;
}

export interface ShuiAgentTurnResult {
	reply: string;
	pendingApproval?: ToolApprovalRecord;
	reusedApprovalQuestion?: boolean;
}

function lastAssistantText(session: AgentSession, currentTurnText: string): string {
	const captured = currentTurnText.trim();
	if (captured) return captured.slice(0, 6000);
	try {
		const text = session.getLastAssistantText()?.trim();
		if (text) return text.slice(0, 6000);
	} catch {
		// Fall through to the fallback.
	}
	return "好了。";
}

export async function runShuiAgentTurn(options: ShuiAgentTurnOptions): Promise<ShuiAgentTurnResult> {
	const agentDir = options.agentDir;
	const cwd = options.cwd?.trim() || homedir();
	const now = options.now ?? new Date();
	const sessionPath = shuiSessionPath(agentDir);
	const sessionManager = SessionManager.open(sessionPath, undefined, cwd);
	if (options.seedMessages?.length) syncChatContext(sessionManager, agentDir, options.seedMessages);

	const turnState: {
		pendingApproval?: ToolApprovalRecord;
		reusedQuestion?: boolean;
		newApprovalCreated?: boolean;
	} = {};

	const gateExtension = (pi: ExtensionAPI) => {
		pi.on("tool_call", async (event) => {
			const decision = classifyShuiToolCall(event.toolName, event.input);
			if (decision.safe) return undefined;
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
				record = createOrGetPendingApproval(agentDir, ticket, callNow);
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

	const systemPrompt = buildShuiAgentSystemPrompt({
		agentDir,
		now,
		openApprovals: openToolApprovals(agentDir, now),
	});
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt,
		appendSystemPromptOverride: () => [],
		extensionFactories: [{ name: "shui-tool-gate", factory: gateExtension, hidden: true }],
	});
	await resourceLoader.reload();

	const createSession = options.createSession ?? createAgentSession;
	const created = await createSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		sessionManager,
		tools: [...SHUI_AGENT_TOOLS],
		customTools: [
			createLookTool(
				agentDir,
				cwd,
				options.portraitRefresh ?? defaultRefreshPortrait,
				options.momentRefresh ?? defaultRefreshMoment,
			),
		],
	});
	const session = created.session;
	let assistantText = "";
	let timedOut = false;
	try {
		session.setAutoCompactionEnabled(true);
		const beforeCount = session.messages.length;
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				const content = Array.isArray((event.message as { content?: unknown }).content)
					? ((event.message as { content: Array<{ type?: string; text?: string }> }).content ?? [])
					: [];
				const text = content
					.filter((block) => block.type === "text" && typeof block.text === "string")
					.map((block) => block.text ?? "")
					.join("")
					.trim();
				if (text) assistantText = text;
			}
			if (event.type === "agent_settled") {
				// Session is idle.
			}
		});
		const timeoutMs = Math.max(10_000, options.timeoutMs ?? SHUI_AGENT_TIMEOUT_MS);
		const timer = setTimeout(() => {
			timedOut = true;
			void session.abort();
		}, timeoutMs);
		try {
			await session.prompt(options.prompt, { expandPromptTemplates: false });
		} finally {
			clearTimeout(timer);
			unsubscribe();
		}
		void beforeCount;
		if (timedOut) {
			throw new Error(`Shui 处理超时（${Math.round(timeoutMs / 1000)} 秒）`);
		}
		if (turnState.pendingApproval) {
			return {
				reply: approvalQuestionText(turnState.pendingApproval),
				pendingApproval: turnState.pendingApproval,
				reusedApprovalQuestion: Boolean(turnState.reusedQuestion),
			};
		}
		const reply = lastAssistantText(session, assistantText);
		return { reply };
	} finally {
		session.dispose();
	}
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
