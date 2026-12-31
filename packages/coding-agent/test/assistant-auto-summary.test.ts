import { describe, expect, it } from "vitest";
import { terminalNote } from "../src/extensions/assistant/auto.ts";
import type { EventRow } from "../src/extensions/assistant/store.ts";

function note(detail: unknown): EventRow {
	return {
		id: 1,
		ts: "2026-12-14T06:00:00.000Z",
		run_id: 1,
		item_id: "itm_1",
		actor: "agent",
		action: "agent_note",
		detail: typeof detail === "string" ? detail : JSON.stringify(detail),
	};
}

describe("finished auto-task summary", () => {
	it("uses a done note as the bubble summary", () => {
		expect(terminalNote(note({ status: "done", message: "复查完成：230 仍在池内。" }))).toEqual({
			status: "done",
			message: "复查完成：230 仍在池内。",
		});
	});

	it("keeps a failed note separate from a finished result", () => {
		expect(terminalNote(note({ status: "failed", message: "构建失败" }))).toEqual({
			status: "failed",
			message: "构建失败",
		});
	});

	it("ignores waiting, progress and malformed notes", () => {
		expect(terminalNote(note({ status: "waiting_user", message: "摘不摘？" }))).toBeUndefined();
		expect(terminalNote(note({ status: "progress", message: "还在做" }))).toBeUndefined();
		expect(terminalNote(note("{broken"))).toBeUndefined();
		expect(terminalNote(undefined)).toBeUndefined();
	});

	it("keeps key evidence in the bubble summary", () => {
		expect(terminalNote(note({ status: "done", message: "修复完成", evidence: "npm run check; abc1234" }))).toEqual({
			status: "done",
			message: "修复完成\n证据：npm run check; abc1234",
		});
	});

	it("caps a very long summary", () => {
		const long = "x".repeat(900);
		const summary = terminalNote(note({ status: "done", message: long }));
		expect(summary?.message.length).toBeLessThanOrEqual(301);
		expect(summary?.message.endsWith("…")).toBe(true);
		const withEvidence = terminalNote(note({ status: "done", message: long, evidence: "https://example.com/run/1" }));
		expect(withEvidence?.message.length).toBeLessThanOrEqual(301);
		expect(withEvidence?.message).toContain("证据：https://example.com/run/1");
	});
});
