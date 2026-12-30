import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listExperience, recordExperience } from "../src/extensions/assistant/experience.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";
import { parseVerdict, verifyAgentItem } from "../src/extensions/assistant/verify.ts";

function setup() {
	const agentDir = mkdtempSync(join(tmpdir(), "ton-verify-"));
	const store = AssistantStore.open(agentDir);
	const candidate: Candidate = {
		id: "c1",
		server: "ton-memory",
		stream: "tasks",
		itemKey: "task:test",
		title: "写个测试",
		context: "",
		urgencyHint: "P2",
		observedAt: new Date().toISOString(),
		suggested: "none",
		payload: {},
	};
	const item = store.insertItem(candidate, new Date());
	const now = new Date();
	store.event({ now, actor: "system", action: "auto_handle", itemId: item.id, detail: { result: "launched" } });
	store.event({
		now,
		actor: "agent",
		action: "agent_note",
		itemId: item.id,
		detail: { status: "done", message: "做完了" },
	});
	store.close();
	return { agentDir, itemId: item.id };
}

describe("agent acceptance", () => {
	it("rejects a bare done claim without evidence and reopens the item", async () => {
		const { agentDir, itemId } = setup();
		const result = await verifyAgentItem(agentDir, itemId);
		expect(result.checked).toBe(true);
		expect(result.verdict).toBe("blocked");
		expect(result.reason).toContain("没有提供证据");
		const store = AssistantStore.open(agentDir);
		expect(store.getItem(itemId)?.state).toBe("reported");
		store.close();
	});
});

describe("experience reinforcement", () => {
	it("penalizes the experience injected into a failed verification", async () => {
		const { agentDir, itemId } = setup();
		const entry = recordExperience(agentDir, {
			text: "写个测试前先看日志",
			confidence: 0.7,
			now: new Date("2026-12-30T00:00:00Z"),
		});
		const store = AssistantStore.open(agentDir);
		store.event({
			now: new Date(),
			actor: "system",
			action: "auto_context",
			itemId,
			detail: { experience_ids: [entry.id] },
		});
		store.close();
		const result = await verifyAgentItem(agentDir, itemId);
		expect(result.verdict).toBe("blocked");
		const updated = listExperience(agentDir).find((item) => item.id === entry.id);
		expect(updated?.confidence).toBeCloseTo(0.58);
		expect(updated?.evidence.some((item) => item.includes("verify:blocked"))).toBe(true);
	});

	it("leaves experience alone when the run injected none", async () => {
		const { agentDir, itemId } = setup();
		const entry = recordExperience(agentDir, {
			text: "写个测试前先看日志",
			confidence: 0.7,
			now: new Date("2026-12-30T00:00:00Z"),
		});
		const store = AssistantStore.open(agentDir);
		store.event({
			now: new Date(),
			actor: "system",
			action: "auto_context",
			itemId,
			detail: { experience_ids: [] },
		});
		store.close();
		const result = await verifyAgentItem(agentDir, itemId);
		expect(result.verdict).toBe("blocked");
		expect(listExperience(agentDir).find((item) => item.id === entry.id)?.confidence).toBeCloseTo(0.7);
	});
});

describe("verify verdict parsing", () => {
	it("keeps braces inside reason and evidence strings", () => {
		const text = `{"verdict":"needs_user","reason":"步骤 {10383.png} 与 %7B10210.png%7D 不一致","evidence":"{png.ID} / {10348.png}"}`;
		expect(parseVerdict(text)).toEqual({
			verdict: "needs_user",
			reason: "步骤 {10383.png} 与 %7B10210.png%7D 不一致",
			evidence: "{png.ID} / {10348.png}",
		});
	});

	it("ignores earlier fragments and picks the last valid verdict", () => {
		const text = [
			"log line {not json}",
			'prefix {"verdict":"blocked","reason":"old"} suffix',
			"```json",
			String.raw`{"verdict":"done","reason":"escaped \"quote\" and } brace","evidence":"nested {\"a\":1}"}`,
			"```",
		].join("\n");
		expect(parseVerdict(text)).toEqual({
			verdict: "done",
			reason: 'escaped "quote" and } brace',
			evidence: 'nested {"a":1}',
		});
	});

	it("returns undefined when no verdict object exists", () => {
		expect(parseVerdict("日志 {10348.png} 无结论")).toBeUndefined();
	});
});
