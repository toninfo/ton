import { describe, expect, it } from "vitest";
import { parseReview, reviewPrompt } from "../src/extensions/assistant/review.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import type { ItemRow } from "../src/extensions/assistant/types.ts";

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
});
