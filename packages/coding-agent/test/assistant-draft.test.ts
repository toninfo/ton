/**
 * Draft gating: no model call without a real conversation or email, skips are not failures,
 * and model exceptions are recorded instead of aborting the tick.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { type ActionContext, runAction } from "../src/extensions/assistant/actions.ts";
import { assessDraftContext, isDraftCandidate, resolveDraftContext } from "../src/extensions/assistant/draft.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import type { Candidate, TickOutput } from "../src/extensions/assistant/types.ts";
import { agentRunnerFromCompleter } from "./assistant-agent-test-utils.ts";

const NOW = new Date("2026-12-08T12:00:00+08:00");
const dirs: string[] = [];
const stores: AssistantStore[] = [];
const services: AssistantService[] = [];

afterEach(async () => {
	for (const service of services.splice(0)) await service.close();
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function agentDir(overrides: Record<string, unknown> = {}): string {
	const dir = tempDir("ton-draft-");
	mkdirSync(join(dir, "assistant"), { recursive: true });
	writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify({ ...defaultSettings(), ...overrides }));
	return dir;
}

function candidate(payload: Record<string, unknown>, context = ""): Candidate {
	return {
		id: "c1",
		server: "ton-mail",
		stream: "mail",
		itemKey: `draft:${Math.random()}`,
		title: "回复同事的消息",
		context,
		urgencyHint: "P1",
		observedAt: NOW.toISOString(),
		suggested: "draft_reply",
		payload: { observedAt: NOW.toISOString(), ...payload },
	};
}

function draftItem(store: AssistantStore, payload: Record<string, unknown>, context = "") {
	const item = store.insertItem(candidate(payload, context), NOW);
	store.updateItem(item.id, {
		why: "等回复",
		reported_at: NOW.toISOString(),
		auto_kind: "draft",
		suggested: "draft_reply",
	});
	store.setState(item.id, { to: "reported", now: NOW, actor: "system", reason: "test" });
	return store.getItem(item.id)!;
}

function actionContext(
	store: AssistantStore,
	dir: string,
	complete: () => Promise<string>,
	calls: { count: number },
): ActionContext {
	return {
		store,
		settings: defaultSettings(),
		now: NOW,
		agentDir: dir,
		agentRunner: agentRunnerFromCompleter(async () => {
			calls.count += 1;
			return complete();
		}),
	};
}

function tickOutput(store: AssistantStore): TickOutput {
	return {
		schema: 1,
		run_id: store.startRun(new Date(), "test"),
		started_at: NOW.toISOString(),
		finished_at: NOW.toISOString(),
		trigger: "test",
		probes: {},
		model_calls: 0,
		decision: "silent",
		reason: "",
		batch: null,
		degraded: [],
		exit_code: 0,
		pending: 0,
	};
}

function serviceWith(agentDirPath: string, complete: () => Promise<string>): AssistantService {
	const service = new AssistantService({
		agentDir: agentDirPath,
		cwd: agentDirPath,
		agentRunner: agentRunnerFromCompleter(() => complete()),
		spawnAuto: () => {},
	});
	services.push(service);
	return service;
}

describe("draft eligibility", () => {
	it("drafts when the incoming message carries enough text", async () => {
		const dir = agentDir();
		const store = AssistantStore.open(dir);
		stores.push(store);
		const item = draftItem(store, { reply: { text: "周五的家长会你能来吗？", last_incoming_at: NOW.toISOString() } });
		const calls = { count: 0 };
		const result = await runAction(
			item,
			"reply_draft",
			actionContext(store, dir, async () => "能来，我周五下午过去。", calls),
		);
		expect(result.result).toBe("draft");
		expect(result.text).toContain("周五");
		expect(calls.count).toBe(1);
	});

	it("skips a message that is too short without calling the model", async () => {
		const dir = agentDir();
		const store = AssistantStore.open(dir);
		stores.push(store);
		const item = draftItem(store, { reply: { text: "在吗", last_incoming_at: NOW.toISOString() } });
		const calls = { count: 0 };
		const result = await runAction(
			item,
			"reply_draft",
			actionContext(store, dir, async () => "在", calls),
		);
		expect(result.ok).toBe(true);
		expect(result.result).toBe("skipped");
		expect(result.skip_reason).toBe("context_too_short");
		expect(calls.count).toBe(0);
		expect(store.eventsForItem(item.id).some((event) => event.action === "act_reply_draft")).toBe(true);
	});

	it("skips a count-only WeChat payload when no message text exists", () => {
		const dir = agentDir();
		const store = AssistantStore.open(dir);
		stores.push(store);
		const item = draftItem(store, { reply: { pending: 14 } });
		const context = resolveDraftContext(item, JSON.parse(item.payload), dir);
		const assessment = assessDraftContext(context);
		expect(assessment.eligible).toBe(false);
		expect(assessment.reason).toBe("no_message_text");
	});

	it("recovers the thread from the WeChat archive when the payload only has a count", () => {
		const dir = agentDir();
		const store = AssistantStore.open(dir);
		stores.push(store);
		const session = join(dir, "wechat", "dm", "peer", "text");
		mkdirSync(session, { recursive: true });
		writeFileSync(
			join(session, "2026-12-08.md"),
			[
				"[09:00:00] peer: 周五的家长会你能来吗？",
				"<!-- message_0.db:Msg_1:1 -->",
				"[09:05:00] self_test: 我看一下时间",
				"[09:06:00] peer: 好，尽量来吧",
			].join("\n"),
		);
		const item = draftItem(store, { reply: { pending: 2 }, refs: { path: session } });
		const context = resolveDraftContext(item, JSON.parse(item.payload), dir);
		const assessment = assessDraftContext(context);
		expect(assessment.eligible).toBe(true);
		expect(context.sources).toContain("archive");
		expect(context.messages.some((message) => message.text.includes("家长会"))).toBe(true);
	});

	it("reads a mail body and strips the front matter", () => {
		const dir = agentDir();
		const store = AssistantStore.open(dir);
		stores.push(store);
		const mail = join(dir, "mail.md");
		writeFileSync(
			mail,
			[
				"---",
				'subject: "评审安排"',
				'from: "a@example.com"',
				"---",
				"",
				"下周二的评审会改到下午三点，地点在二号会议室，请确认能否参加。",
			].join("\n"),
		);
		const item = draftItem(store, { doc: { from: "a@example.com" }, path: mail });
		const context = resolveDraftContext(item, JSON.parse(item.payload), dir);
		const assessment = assessDraftContext(context);
		expect(assessment.eligible).toBe(true);
		expect(context.docBody).toContain("下午三点");
		expect(context.docBody).not.toContain("subject:");
	});

	it("recognizes only reply/doc payloads as draft candidates", () => {
		expect(isDraftCandidate({ reply: { text: "你好" } })).toBe(true);
		expect(isDraftCandidate({ doc: { from: "a@b" } })).toBe(true);
		expect(isDraftCandidate({ path: "/tmp/note.md" })).toBe(false);
	});
});

describe("auto draft gating", () => {
	it("does not auto-draft a stored draft flag on a task without a conversation", async () => {
		const dir = agentDir();
		const service = serviceWith(dir, async () => "不该被调用");
		const item = draftItem(service.store, {});
		service.store.updateItem(item.id, { auto_kind: "draft" });
		await service.autoHandle(tickOutput(service.store), NOW);
		const events = service.store.eventsForItem(item.id).filter((event) => event.action === "auto_handle");
		expect(events).toHaveLength(0);
	});

	it("records a skip without a model call and keeps the item reported", async () => {
		const dir = agentDir();
		let calls = 0;
		const service = serviceWith(dir, async () => {
			calls += 1;
			return "在";
		});
		const item = draftItem(service.store, { reply: { text: "在吗", last_incoming_at: NOW.toISOString() } });
		await service.autoHandle(tickOutput(service.store), NOW);
		const events = service.store.eventsForItem(item.id).filter((event) => event.action === "auto_handle");
		expect(events).toHaveLength(1);
		const detail = JSON.parse(events[0].detail ?? "{}") as Record<string, unknown>;
		expect(detail.result).toBe("skipped");
		expect(detail.skip_reason).toBe("context_too_short");
		expect(detail.ok).toBe(true);
		expect(calls).toBe(0);
		expect(service.store.getItem(item.id)?.state).toBe("reported");

		// Same observed version: the next tick must not attempt it again.
		await service.autoHandle(tickOutput(service.store), NOW);
		expect(service.store.eventsForItem(item.id).filter((event) => event.action === "auto_handle")).toHaveLength(1);
	});

	it("records a model exception as failed instead of aborting the tick", async () => {
		const dir = agentDir();
		const service = serviceWith(dir, async () => {
			throw new Error("provider down");
		});
		const item = draftItem(service.store, { reply: { text: "周五的家长会你能来吗？" } });
		const used = await service.autoHandle(tickOutput(service.store), NOW);
		const events = service.store.eventsForItem(item.id).filter((event) => event.action === "auto_handle");
		expect(events).toHaveLength(1);
		const detail = JSON.parse(events[0].detail ?? "{}") as Record<string, unknown>;
		expect(detail.result).toBe("failed");
		expect(detail.failure_kind).toBe("model_error");
		expect(used).toBe(1);
	});

	it("records an empty model reply as a failed draft", async () => {
		const dir = agentDir();
		const service = serviceWith(dir, async () => "   ");
		const item = draftItem(service.store, { reply: { text: "周五的家长会你能来吗？" } });
		await service.autoHandle(tickOutput(service.store), NOW);
		const event = service.store
			.eventsForItem(item.id)
			.filter((row) => row.action === "auto_handle")
			.at(-1);
		const detail = JSON.parse(event?.detail ?? "{}") as Record<string, unknown>;
		expect(detail.failure_kind).toBe("empty_response");
	});
});
