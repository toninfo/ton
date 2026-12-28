/**
 * One-shot pi AgentSession runner for structured background tasks (triage, draft reply, profile
 * extraction). Each call uses a fresh in-memory session and only the submit tool it passes, so no
 * direct text-model completion is used anywhere in the assistant.
 */

import type { ToolDefinition } from "../../core/extensions/types.ts";
import type { createAgentSession } from "../../core/sdk.ts";
import { type AgentProfileRole, sessionProfileOptions } from "./models.ts";
import { runShuiAgentSession } from "./shui-agent-session.ts";

export interface ShuiTaskAgentOptions {
	agentDir: string;
	cwd?: string;
	systemPrompt: string;
	prompt: string;
	customTools?: readonly ToolDefinition[];
	/** Legacy explicit model ref; role profile overrides it when configured. */
	modelRef?: string;
	role?: AgentProfileRole;
	thinkingLevel?: string;
	maxTokens?: number;
	timeoutMs?: number;
	task?: string;
	createSession?: typeof createAgentSession;
}

export interface ShuiTaskAgentResult {
	assistantText: string;
	model?: string;
}

export type ShuiTaskAgentRunner = (options: ShuiTaskAgentOptions) => Promise<ShuiTaskAgentResult>;

export async function runShuiTaskAgent(options: ShuiTaskAgentOptions): Promise<ShuiTaskAgentResult> {
	const profile = options.role
		? sessionProfileOptions(options.agentDir, options.role, options.modelRef ?? "")
		: options.modelRef
			? { modelRef: options.modelRef }
			: {};
	const modelRef = profile.modelRef ?? options.modelRef;
	const thinkingLevel = profile.thinkingLevel ?? options.thinkingLevel;
	const maxTokens = profile.maxTokens ?? options.maxTokens;
	const timeoutMs = profile.timeoutMs ?? options.timeoutMs;
	const result = await runShuiAgentSession({
		agentDir: options.agentDir,
		...(options.cwd ? { cwd: options.cwd } : {}),
		systemPrompt: options.systemPrompt,
		prompt: options.prompt,
		inMemory: true,
		customTools: options.customTools ?? [],
		...(modelRef ? { modelRef } : {}),
		...(thinkingLevel ? { thinkingLevel } : {}),
		...(maxTokens ? { maxTokens } : {}),
		task: options.task ?? options.role ?? "task",
		kind: "task",
		timeoutMs: Math.max(10_000, timeoutMs ?? 60_000),
		...(options.createSession ? { createSession: options.createSession } : {}),
	});
	return {
		assistantText: result.assistantText,
		...(result.model ? { model: result.model } : {}),
	};
}
