import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	adjustExperienceConfidence,
	consolidateExperience,
	listExperience,
	loadExperienceArchive,
	penalizeExperienceForFeedback,
	recordExperience,
	reinforceExperienceForOutcome,
	renderExperienceForPrompt,
	renderExperienceForPromptDetailed,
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

	it("returns injected experience ids and reinforces them from outcomes", () => {
		const agentDir = tempAgentDir();
		const first = recordExperience(agentDir, {
			text: "部署前先看构建日志",
			source: "manual",
			confidence: 0.6,
			now: new Date("2026-12-30T00:00:00Z"),
		});
		const second = recordExperience(agentDir, {
			text: "群消息非 @我 不报",
			scope: { peer: "群_1" },
			source: "not_mine",
			confidence: 0.5,
			now: new Date("2026-12-30T00:00:01Z"),
		});
		const rendered = renderExperienceForPromptDetailed(agentDir, 8, 1200, "部署构建日志");
		expect(rendered.text).toContain("部署前先看构建日志");
		expect(rendered.ids).toContain(first.id);
		expect(
			reinforceExperienceForOutcome(agentDir, {
				ids: [first.id],
				success: true,
				evidence: "verify:done:item-1",
				now: new Date("2026-12-30T01:00:00Z"),
			}),
		).toBe(1);
		expect(listExperience(agentDir).find((entry) => entry.id === first.id)?.confidence).toBeCloseTo(0.68);
		expect(
			reinforceExperienceForOutcome(agentDir, {
				ids: [first.id],
				success: false,
				evidence: "verify:blocked:item-2",
				now: new Date("2026-12-30T02:00:00Z"),
			}),
		).toBe(1);
		const failed = listExperience(agentDir).find((entry) => entry.id === first.id);
		expect(failed?.confidence).toBeCloseTo(0.56);
		expect(failed?.evidence.some((item) => item.includes("verify:blocked:item-2"))).toBe(true);
		// Without injected ids the best lexical match is penalized instead.
		expect(
			reinforceExperienceForOutcome(agentDir, {
				text: "群消息默认不报",
				success: false,
				now: new Date("2026-12-30T03:00:00Z"),
			}),
		).toBe(1);
		expect(listExperience(agentDir).find((entry) => entry.id === second.id)?.confidence).toBeCloseTo(0.38);
	});

	it("merges near-duplicate scoped rules and archives stale low-confidence ones", () => {
		const agentDir = tempAgentDir();
		const now = new Date("2026-12-30T00:00:00Z");
		const older = new Date("2026-11-01T00:00:00Z");
		const first = recordExperience(agentDir, {
			text: "部署前先查日志",
			scope: { peer: "群_1" },
			evidence: ["e1"],
			source: "manual",
			confidence: 0.6,
			now: older,
		});
		const second = recordExperience(agentDir, {
			text: "部署前先查日志再动手",
			scope: { peer: "群_1" },
			evidence: ["e2"],
			source: "manual",
			confidence: 0.8,
			now: older,
		});
		const otherScope = recordExperience(agentDir, {
			text: "部署前先查日志",
			scope: { peer: "群_2" },
			source: "manual",
			confidence: 0.5,
			now: older,
		});
		const stale = recordExperience(agentDir, {
			text: "已经没用的低置信规则",
			source: "manual",
			confidence: 0.2,
			now: older,
		});
		const fresh = recordExperience(agentDir, {
			text: "新记下的低置信规则",
			source: "manual",
			confidence: 0.2,
			now: new Date("2026-12-25T00:00:00Z"),
		});
		recordExperience(agentDir, {
			text: "低到不该进 prompt 的规则",
			source: "manual",
			confidence: 0.05,
			now,
		});
		const result = consolidateExperience(agentDir, now);
		expect(result).toEqual({ merged: 1, archived: 1, remaining: 4 });
		const active = listExperience(agentDir);
		const merged = active.find((entry) => entry.id === second.id);
		expect(first.id).not.toBe(second.id);
		expect(merged?.hits).toBe(2);
		expect(merged?.evidence).toEqual(["e1", "e2"]);
		expect(merged?.confidence).toBeCloseTo(0.8);
		expect(active.some((entry) => entry.id === otherScope.id)).toBe(true);
		expect(active.some((entry) => entry.id === stale.id)).toBe(false);
		expect(active.some((entry) => entry.id === fresh.id)).toBe(true);
		const archived = loadExperienceArchive(agentDir);
		expect(archived.some((entry) => entry.id === stale.id)).toBe(true);
		expect(renderExperienceForPrompt(agentDir)).not.toContain("低到不该进 prompt 的规则");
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
