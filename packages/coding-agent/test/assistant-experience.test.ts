import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	adjustExperienceConfidence,
	listExperience,
	penalizeExperienceForFeedback,
	recordExperience,
	renderExperienceForPrompt,
} from "../src/extensions/assistant/experience.ts";

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-experience-"));
}

describe("assistant experience memory", () => {
	it("dedupes identical text and scope, incrementing hits", () => {
		const agentDir = tempAgentDir();
		const first = recordExperience(agentDir, {
			text: "来自某个群的消息默认不报",
			scope: { server: "ton-memory", peer: "群_1" },
			source: "not_mine",
		});
		const second = recordExperience(agentDir, {
			text: "来自某个群的消息默认不报",
			scope: { server: "ton-memory", peer: "群_1" },
			evidence: ["item-2"],
			source: "not_mine",
		});
		expect(second.id).toBe(first.id);
		expect(second.hits).toBe(2);
		expect(listExperience(agentDir)).toHaveLength(1);
	});

	it("adjusts confidence on repeats and relevant user corrections", () => {
		const agentDir = tempAgentDir();
		const first = recordExperience(agentDir, {
			text: "来自某个群的消息默认不报",
			scope: { peer: "群_1" },
			source: "manual",
			confidence: 0.5,
		});
		const repeated = recordExperience(agentDir, {
			text: "来自某个群的消息默认不报",
			scope: { peer: "群_1" },
			source: "manual",
		});
		expect(repeated.confidence).toBeCloseTo(0.55);
		expect(penalizeExperienceForFeedback(agentDir, "群消息默认不报不对", new Date("2026-12-30T00:00:00Z"))).toBe(1);
		const adjusted = listExperience(agentDir)[0];
		expect(adjusted?.confidence).toBeCloseTo(0.4);
		expect(adjusted?.evidence.some((item) => item.startsWith("feedback:"))).toBe(true);
		const boosted = adjustExperienceConfidence(agentDir, first.id, 0.2, "verified", new Date("2026-12-30T01:00:00Z"));
		expect(boosted?.confidence).toBeCloseTo(0.6);
	});

	it("renders the latest rules with their scope for prompts", () => {
		const agentDir = tempAgentDir();
		recordExperience(agentDir, { text: "第一条", source: "manual" });
		recordExperience(agentDir, {
			text: "群消息非 @我 不报",
			scope: { server: "ton-memory", stream: "tasks", peer: "群_1" },
			source: "not_mine",
		});
		const rendered = renderExperienceForPrompt(agentDir);
		expect(rendered).toContain("群消息非 @我 不报");
		expect(rendered).toContain("peer=群_1");
		expect(rendered.indexOf("群消息非 @我 不报")).toBeLessThan(rendered.indexOf("第一条"));
	});
});
