/**
 * One-shot pi AgentSession runner for structured background tasks (triage, draft reply, profile
 * extraction). Each call uses a fresh in-memory session and only the submit tool it passes, so no
 * direct text-model completion is used anywhere in the assistant.
 */

import type { ToolDefinition } from "../../core/extensions/types.ts";
import type { createAgentSession } from "../../core/sdk.ts";
import { runShuiAgentSession } from "./shui-agent-session.ts";

export interface ShuiTaskAgentOptions {
	agentDir: string;
	cwd?: string;
	systemPrompt: string;
	prompt: string;
	customTools?: readonly ToolDefinition[];
	modelRef?: string;
	timeoutMs?: number;
	createSession?: typeof createAgentSession;
}

export interface ShuiTaskAgentResult {
	assistantText: string;
	model?: string;
}

export type ShuiTaskAgentRunner = (options: ShuiTaskAgentOptions) => Promise<ShuiTaskAgentResult>;

export async function runShuiTaskAgent(options: ShuiTaskAgentOptions): Promise<ShuiTaskAgentResult> {
	const result = await runShuiAgentSession({
		agentDir: options.agentDir,
		...(options.cwd ? { cwd: options.cwd } : {}),
		systemPrompt: options.systemPrompt,
		prompt: options.prompt,
		inMemory: true,
		customTools: options.customTools ?? [],
		...(options.modelRef ? { modelRef: options.modelRef } : {}),
		timeoutMs: Math.max(10_000, options.timeoutMs ?? 60_000),
		...(options.createSession ? { createSession: options.createSession } : {}),
	});
	return {
		assistantText: result.assistantText,
		...(result.model ? { model: result.model } : {}),
	};
}
