import { describe, expect, it } from "vitest";
import { parseAgentUsage } from "../src/extensions/assistant/agent-usage.ts";

describe("external agent usage", () => {
	it("recomputes a DeepSeek cost that Claude Code could not price", () => {
		const result = {
			type: "result",
			session_id: "session-1",
			total_cost_usd: 3.9763239999999995,
			usage: {
				input_tokens: 289_658,
				output_tokens: 9_202,
				cache_read_input_tokens: 4_595_968,
				cache_creation_input_tokens: 0,
			},
			modelUsage: { "deepseek-v4-flash": {} },
		};
		const [entry] = parseAgentUsage("claude", `${JSON.stringify(result)}\n`);
		expect(entry?.provider).toBe("deepseek");
		expect(entry?.model).toBe("deepseek-flash");
		// 289658*0.3 + 9202*1.2 + 4595968*0.006, per million tokens.
		expect(entry?.usage.cost.total).toBeCloseTo(0.1255156, 6);
	});

	it("keeps the agent-reported cost for models the catalog does not know", () => {
		const result = {
			type: "result",
			session_id: "session-2",
			total_cost_usd: 1.25,
			usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0 },
			modelUsage: { "some-unknown-model": {} },
		};
		const [entry] = parseAgentUsage("claude", `${JSON.stringify(result)}\n`);
		expect(entry?.usage.cost.total).toBe(1.25);
	});
});
