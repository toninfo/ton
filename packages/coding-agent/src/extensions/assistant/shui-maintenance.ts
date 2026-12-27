/**
 * Shui's background maintenance turns. They share the chat's pi AgentSession setup and persona,
 * but run in a dedicated session with only her own state tools, so background self-decisions do
 * not pollute or block the main chat transcript.
 */

import { join } from "node:path";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import type { createAgentSession } from "../../core/sdk.ts";
import { getAssistantDir } from "./paths.ts";
import { runShuiAgentSession } from "./shui-agent-session.ts";
import { buildShuiMaintenanceSystemPrompt } from "./shui-prompt.ts";
import { shuiReadStateTool } from "./shui-state.ts";

export const SHUI_MAINTENANCE_SESSION_FILENAME = "shui-maintenance.jsonl";
const MAINTENANCE_LOCK = "shui-maintenance-turn";
const MAINTENANCE_LOCK_WAIT_MS = 15_000;
const MAINTENANCE_LOCK_MAX_AGE_MS = 10 * 60_000;
const MAINTENANCE_TIMEOUT_MS = 90_000;

export interface ShuiMaintenanceTurnOptions {
	agentDir: string;
	cwd?: string;
	now?: Date;
	prompt: string;
	taskInstructions: string;
	customTools: readonly ToolDefinition[];
	timeoutMs?: number;
	createSession?: typeof createAgentSession;
	lockWaitMs?: number;
}

export interface ShuiMaintenanceTurnResult {
	reply: string;
}

export type ShuiMaintenanceRunner = (options: ShuiMaintenanceTurnOptions) => Promise<ShuiMaintenanceTurnResult>;

export function shuiMaintenanceSessionPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), SHUI_MAINTENANCE_SESSION_FILENAME);
}

export async function runShuiMaintenanceTurn(options: ShuiMaintenanceTurnOptions): Promise<ShuiMaintenanceTurnResult> {
	const now = options.now ?? new Date();
	const customTools = [shuiReadStateTool(options.agentDir), ...options.customTools];
	const systemPrompt = buildShuiMaintenanceSystemPrompt({
		agentDir: options.agentDir,
		now,
		taskInstructions: options.taskInstructions,
		tools: customTools.map((tool) => ({ name: tool.name, description: tool.description })),
	});
	const result = await runShuiAgentSession({
		agentDir: options.agentDir,
		...(options.cwd ? { cwd: options.cwd } : {}),
		systemPrompt,
		prompt: options.prompt,
		sessionPath: shuiMaintenanceSessionPath(options.agentDir),
		tools: [],
		customTools,
		timeoutMs: options.timeoutMs ?? MAINTENANCE_TIMEOUT_MS,
		lock: {
			name: MAINTENANCE_LOCK,
			waitMs: options.lockWaitMs ?? MAINTENANCE_LOCK_WAIT_MS,
			maxAgeMs: MAINTENANCE_LOCK_MAX_AGE_MS,
		},
		...(options.createSession ? { createSession: options.createSession } : {}),
	});
	return { reply: result.assistantText };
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
	timeoutMs?: number;
	createSession?: typeof createAgentSession;
}): Promise<{ reply: string }> {
	const result = await runShuiAgentSession({
		agentDir: options.agentDir,
		cwd: options.cwd,
		systemPrompt: options.systemPrompt,
		prompt: options.prompt,
		sessionPath: shuiSupportSessionPath(options.agentDir, options.colleagueId),
		tools: [],
		customTools: [],
		timeoutMs: options.timeoutMs ?? 60_000,
		lock: {
			name: `shui-support-${options.colleagueId}`,
			waitMs: 10_000,
			maxAgeMs: 3 * 60_000,
		},
		...(options.createSession ? { createSession: options.createSession } : {}),
	});
	return { reply: result.assistantText };
}
