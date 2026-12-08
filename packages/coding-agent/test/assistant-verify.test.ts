import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";
import { verifyAgentItem } from "../src/extensions/assistant/verify.ts";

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
