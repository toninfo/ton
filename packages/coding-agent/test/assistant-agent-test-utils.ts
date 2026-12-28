import type { ShuiTaskAgentRunner } from "../src/extensions/assistant/shui-task-agent.ts";

export type LegacyCompleter = (system: string, user: string, signal: AbortSignal) => Promise<string> | string;

/**
 * Test adapter: keeps existing JSON/text-returning fake completers working by translating their
 * output into the structured tool call the real pi AgentSession would make.
 */
export function agentRunnerFromCompleter(complete: LegacyCompleter): ShuiTaskAgentRunner {
	return async (options) => {
		const raw = String(await complete(options.systemPrompt, options.prompt, new AbortController().signal));
		const tool = options.customTools?.find(
			(entry) =>
				entry.name === "shui_triage_submit" ||
				entry.name === "shui_profile_submit" ||
				entry.name === "shui_draft_submit",
		);
		if (tool) {
			if (tool.name === "shui_draft_submit") {
				await tool.execute("test-tool", { text: raw } as never, undefined, undefined, {} as never);
			} else {
				try {
					await tool.execute("test-tool", JSON.parse(raw) as never, undefined, undefined, {} as never);
				} catch {
					// Invalid output/timeout: leave the submit tool uncalled so callers treat it as failure.
				}
			}
		}
		return { assistantText: raw };
	};
}

export function neverAgentRunner(): ShuiTaskAgentRunner {
	return async () => {
		throw new Error("model should not be called");
	};
}
