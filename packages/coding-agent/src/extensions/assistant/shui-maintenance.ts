/**
 * Shui's background maintenance turns. They share the chat's pi AgentSession setup and persona,
 * but run in a dedicated session with only her own state tools, so background self-decisions do
 * not pollute or block the main chat transcript.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import type { createAgentSession } from "../../core/sdk.ts";
import { rotateFileIfLarge } from "./fs-atomic.ts";
import { type AgentProfileRole, sessionProfileOptions } from "./models.ts";
import { getAssistantDir } from "./paths.ts";
import { runShuiAgentSession } from "./shui-agent-session.ts";
import { createShuiKnowledgeTools } from "./shui-knowledge.ts";
import { buildShuiMaintenanceSystemPrompt } from "./shui-prompt.ts";
import { warmShuiRetrieval } from "./shui-semantic-warm.ts";
import { shuiReadStateTool } from "./shui-state.ts";

export const SHUI_MAINTENANCE_SESSION_FILENAME = "shui-maintenance.jsonl";
export const SHUI_MAINTENANCE_LOG_FILENAME = "shui-maintenance-log.jsonl";
const MAINTENANCE_LOCK = "shui-maintenance-turn";
const MAINTENANCE_LOCK_WAIT_MS = 60_000;
const MAINTENANCE_LOCK_MAX_AGE_MS = 10 * 60_000;
const MAINTENANCE_TIMEOUT_MS = 90_000;
const MAINTENANCE_LOG_ROTATE_BYTES = 4 * 1024 * 1024;

export interface MaintenanceToolCall {
	name: string;
	ok: boolean;
	args?: string;
	result?: string;
	error?: string;
}

export interface MaintenanceLogEntry {
	schema: 1;
	at: string;
	task: string;
	ok: boolean;
	duration_ms: number;
	tools: MaintenanceToolCall[];
	reply?: string;
	error?: string;
}

export interface ShuiMaintenanceTurnOptions {
	agentDir: string;
	cwd?: string;
	now?: Date;
	/** Short task label for logs: mood, self-review, moment, moment-reply, portrait-direction, ... */
	task: string;
	/** Optional explicit model-profile role; defaults to the task label mapping. */
	profileRole?: AgentProfileRole;
	prompt: string;
	taskInstructions: string;
	customTools: readonly ToolDefinition[];
	timeoutMs?: number;
	createSession?: typeof createAgentSession;
	lockWaitMs?: number;
}

const TASK_PROFILE_ROLES: Record<string, AgentProfileRole> = {
	"self-review": "self-review",
	"feedback-review": "feedback",
	"conversation-review": "feedback",
	mood: "mood",
	moment: "moment",
	"moment-reply": "moment",
	"memory-consolidation": "memory",
};

/** Map a maintenance task label to its dedicated profile (unknown tasks use maintenance). */
export function maintenanceTaskProfileRole(task: string): AgentProfileRole {
	return TASK_PROFILE_ROLES[task] ?? "maintenance";
}

export interface ShuiMaintenanceTurnResult {
	reply: string;
}

export type ShuiMaintenanceRunner = (options: ShuiMaintenanceTurnOptions) => Promise<ShuiMaintenanceTurnResult>;

function clipText(value: string, max: number): string {
	return [...value].slice(0, max).join("");
}

function summarizeArgs(params: unknown): string {
	try {
		return clipText(JSON.stringify(params ?? {}), 600);
	} catch {
		return "";
	}
}

function resultText(result: unknown): string {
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
		.join(" ");
}

function instrumentTool(tool: ToolDefinition, calls: MaintenanceToolCall[]): ToolDefinition {
	return {
		...tool,
		execute: async (toolCallId, params, signal, onUpdate, ctx) => {
			const args = summarizeArgs(params);
			try {
				const result = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
				calls.push({
					name: tool.name,
					ok: true,
					args,
					result: clipText(resultText(result), 300),
				});
				return result;
			} catch (error) {
				calls.push({
					name: tool.name,
					ok: false,
					args,
					error: clipText(error instanceof Error ? error.message : String(error), 300),
				});
				throw error;
			}
		},
	} as ToolDefinition;
}

export function shuiMaintenanceLogPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), SHUI_MAINTENANCE_LOG_FILENAME);
}

function appendMaintenanceLog(agentDir: string, entry: MaintenanceLogEntry): void {
	try {
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		const path = shuiMaintenanceLogPath(agentDir);
		rotateFileIfLarge(path, MAINTENANCE_LOG_ROTATE_BYTES);
		appendFileSync(path, `${JSON.stringify(entry)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
	} catch {
		// Logging must never break a background turn.
	}
}

export function readShuiMaintenanceLog(agentDir: string, limit = 20): MaintenanceLogEntry[] {
	const path = shuiMaintenanceLogPath(agentDir);
	if (!existsSync(path)) return [];
	let lines: string[];
	try {
		lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
	} catch {
		return [];
	}
	const entries: MaintenanceLogEntry[] = [];
	for (const line of lines.slice(-Math.max(1, Math.min(limit, 200))).reverse()) {
		try {
			const raw = JSON.parse(line) as Partial<MaintenanceLogEntry>;
			if (!raw || typeof raw !== "object" || typeof raw.at !== "string") continue;
			entries.push({
				schema: 1,
				at: raw.at,
				task: typeof raw.task === "string" ? raw.task : "unknown",
				ok: raw.ok === true,
				duration_ms: typeof raw.duration_ms === "number" ? raw.duration_ms : 0,
				tools: Array.isArray(raw.tools) ? raw.tools : [],
				...(typeof raw.reply === "string" && raw.reply ? { reply: raw.reply } : {}),
				...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
			});
		} catch {
			// Ignore malformed log lines.
		}
	}
	return entries;
}

function sanitizeTaskName(task: string): string {
	const safe = task.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
	return safe || "default";
}

export function shuiMaintenanceSessionPath(agentDir: string, task?: string): string {
	if (!task) return join(getAssistantDir(agentDir), SHUI_MAINTENANCE_SESSION_FILENAME);
	return join(getAssistantDir(agentDir), `shui-maintenance-${sanitizeTaskName(task)}.jsonl`);
}

export async function runShuiMaintenanceTurn(options: ShuiMaintenanceTurnOptions): Promise<ShuiMaintenanceTurnResult> {
	const started = Date.now();
	const now = options.now ?? new Date();
	const toolList = [
		shuiReadStateTool(options.agentDir),
		...createShuiKnowledgeTools(options.agentDir, options.cwd),
		...options.customTools,
	];
	const calls: MaintenanceToolCall[] = [];
	const instrumentedTools = toolList.map((tool) => instrumentTool(tool, calls));
	await warmShuiRetrieval(options.agentDir, options.prompt);
	const systemPrompt = buildShuiMaintenanceSystemPrompt({
		agentDir: options.agentDir,
		now,
		taskInstructions: options.taskInstructions,
		tools: toolList.map((tool) => ({ name: tool.name, description: tool.description })),
		compact: true,
		query: options.prompt,
	});
	const profileRole = options.profileRole ?? maintenanceTaskProfileRole(options.task);
	const profile = sessionProfileOptions(options.agentDir, profileRole);
	try {
		const result = await runShuiAgentSession({
			agentDir: options.agentDir,
			...(options.cwd ? { cwd: options.cwd } : {}),
			systemPrompt,
			prompt: options.prompt,
			sessionPath: shuiMaintenanceSessionPath(options.agentDir, options.task),
			tools: [],
			customTools: instrumentedTools,
			task: options.task,
			kind: "maintenance",
			...(profile.modelRef ? { modelRef: profile.modelRef } : {}),
			...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
			...(profile.maxTokens ? { maxTokens: profile.maxTokens } : {}),
			timeoutMs: profile.timeoutMs ?? options.timeoutMs ?? MAINTENANCE_TIMEOUT_MS,
			lock: {
				name: MAINTENANCE_LOCK,
				waitMs: options.lockWaitMs ?? MAINTENANCE_LOCK_WAIT_MS,
				maxAgeMs: MAINTENANCE_LOCK_MAX_AGE_MS,
			},
			...(options.createSession ? { createSession: options.createSession } : {}),
		});
		appendMaintenanceLog(options.agentDir, {
			schema: 1,
			at: new Date().toISOString(),
			task: options.task,
			ok: true,
			duration_ms: Date.now() - started,
			tools: calls,
			...(result.assistantText ? { reply: clipText(result.assistantText, 500) } : {}),
		});
		return { reply: result.assistantText };
	} catch (error) {
		appendMaintenanceLog(options.agentDir, {
			schema: 1,
			at: new Date().toISOString(),
			task: options.task,
			ok: false,
			duration_ms: Date.now() - started,
			tools: calls,
			error: clipText(error instanceof Error ? error.message : String(error), 500),
		});
		throw error;
	}
}

export function shuiSupportSessionPath(agentDir: string, colleagueId: string): string {
	const safe = colleagueId.replace(/[^a-zA-Z0-9._-]/g, "_") || "colleague";
	return join(getAssistantDir(agentDir), "support-sessions", `shui-support-${safe}.jsonl`);
}

export async function runShuiSupportTurn(options: {
	agentDir: string;
	cwd: string;
	colleagueId: string;
	systemPrompt: string;
	prompt: string;
	customTools?: readonly ToolDefinition[];
	timeoutMs?: number;
	createSession?: typeof createAgentSession;
}): Promise<{ reply: string }> {
	const profile = sessionProfileOptions(options.agentDir, "chat");
	const result = await runShuiAgentSession({
		agentDir: options.agentDir,
		cwd: options.cwd,
		systemPrompt: options.systemPrompt,
		prompt: options.prompt,
		sessionPath: shuiSupportSessionPath(options.agentDir, options.colleagueId),
		tools: [],
		customTools: options.customTools ?? [],
		task: "support",
		kind: "support",
		...(profile.modelRef ? { modelRef: profile.modelRef } : {}),
		...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
		...(profile.maxTokens ? { maxTokens: profile.maxTokens } : {}),
		timeoutMs: profile.timeoutMs ?? options.timeoutMs ?? 60_000,
		lock: {
			name: `shui-support-${options.colleagueId}`,
			waitMs: 10_000,
			maxAgeMs: 3 * 60_000,
		},
		...(options.createSession ? { createSession: options.createSession } : {}),
	});
	return { reply: result.assistantText };
}
