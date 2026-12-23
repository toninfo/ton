import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseReview, reviewCandidates, reviewPrompt } from "../src/extensions/assistant/review.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import type { Candidate, ItemRow } from "../src/extensions/assistant/types.ts";

describe("daily review", () => {
	it("parses a verdict even when the model wraps it in text", () => {
		const result = parseReview(
			'先看一眼。\n{"verdict":"obsolete","confidence":0.9,"reason":"日额度通知已过期","evidence":"邮件日期 12-05"}\n结束。',
		);
		expect(result?.verdict).toBe("obsolete");
		expect(result?.confidence).toBe(0.9);
		expect(result?.evidence).toContain("12-05");
		expect(parseReview("没有 JSON")).toBeUndefined();
	});

	it("includes the item, source and evidence rules in the prompt", () => {
		const item = {
			id: "itm_test",
			title: "OpenAPI 限免次数已达上限",
			state: "reported",
			urgency: "P2",
			server: "ton-kb",
			stream: "email",
			context: "",
			why: "日额度通知",
			first_seen_at: "2026-12-05T08:00:00.000Z",
			payload: JSON.stringify({ path: "/tmp/mail.md" }),
		} as ItemRow;
		const prompt = reviewPrompt(item, defaultSettings(), "- 旧的通知");
		expect(prompt).toContain("OpenAPI 限免次数已达上限");
		expect(prompt).toContain("/tmp/mail.md");
		expect(prompt).toContain("没有证据就判 keep 或 needs_user");
	});

	it("skips hidden flow updates and recently reviewed items", () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-review-"));
		mkdirSync(join(dir, "assistant"), { recursive: true });
		const store = AssistantStore.open(dir);
		try {
			const now = new Date("2026-12-23T10:00:00Z");
			const make = (key: string, over: Partial<Candidate> = {}): Candidate => ({
				id: `c-${key}`,
				server: "ton",
				stream: "notify",
				itemKey: key,
				title: key,
				context: "",
				urgencyHint: "P3",
				observedAt: now.toISOString(),
				suggested: "none",
				payload: {},
				...over,
			});
			const flow = store.insertItem(
				make("flow", { payload: { why: "进度", body: "进度", ref: "itm_task", source: "auto" } }),
				now,
			);
			const task = store.insertItem(
				make("task", { server: "demo", stream: "chat", payload: { why: "待确认" } }),
				now,
			);
			const notice = store.insertItem(
				make("notice", { payload: { why: "到家提醒", body: "到家提醒", source: "lamp-gate" } }),
				now,
			);
			for (const item of [flow, task, notice]) {
				store.setState(item.id, { to: "reported", now, actor: "system" });
			}
			expect(reviewCandidates(store, new Set([task.id]), 10).map((item) => item.id)).toEqual([notice.id]);
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
