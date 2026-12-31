import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { autoTaskPrompt } from "../src/extensions/assistant/auto.ts";
import { chatHistory } from "../src/extensions/assistant/chat.ts";
import { getSettingsPath } from "../src/extensions/assistant/paths.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import type { Candidate, TickOutput } from "../src/extensions/assistant/types.ts";
import { verifyAgentItem } from "../src/extensions/assistant/verify.ts";

const dirs: string[] = [];
const services: AssistantService[] = [];

afterEach(async () => {
	for (const service of services.splice(0)) await service.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-followup-"));
	dirs.push(dir);
	return dir;
}

function candidate(key: string, now: Date): Candidate {
	return {
		id: `c-${key}`,
		server: "ton-memory",
		stream: "tasks",
		itemKey: `task:${key}`,
		title: "写个测试",
		context: "验证自动回访",
		urgencyHint: "P2",
		observedAt: now.toISOString(),
		suggested: "none",
		payload: {},
	};
}

function tickOutput(store: AssistantStore, now: Date): TickOutput {
	return {
		schema: 1,
		run_id: store.startRun(now, "test"),
		started_at: now.toISOString(),
		finished_at: now.toISOString(),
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

function seedWorkingItem(agentDir: string, now: Date, key: string): string {
	const store = AssistantStore.open(agentDir);
	try {
		const item = store.insertItem(candidate(key, now), now);
		store.updateItem(item.id, { auto_kind: "agent", reported_at: now.toISOString() });
		store.event({
			now,
			actor: "system",
			action: "auto_handle",
			itemId: item.id,
			detail: { result: "launched", ok: true },
		});
		store.setState(item.id, { to: "working", now, actor: "system", reason: "test" });
		return item.id;
	} finally {
		store.close();
	}
}

function addLaunched(store: AssistantStore, itemId: string, now: Date): void {
	store.event({
		now,
		actor: "system",
		action: "auto_handle",
		itemId,
		detail: { result: "launched", ok: true },
	});
	store.setState(itemId, { to: "working", now, actor: "system", reason: "auto_handle" });
}

function addDoneNote(store: AssistantStore, itemId: string, now: Date): void {
	store.event({
		now,
		actor: "agent",
		action: "agent_note",
		itemId,
		detail: { status: "done", message: "做完了" },
	});
}

describe("automatic verification retry", () => {
	it("retries twice automatically before posting the verification question", async () => {
		const dir = setup();
		const now = new Date("2026-12-31T10:00:00Z");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(getSettingsPath(dir), JSON.stringify({ ...defaultSettings(), autoHandle: true }, null, 2));
		const store = AssistantStore.open(dir);
		const item = store.insertItem(candidate("verify", now), now);
		store.updateItem(item.id, { auto_kind: "agent", reported_at: now.toISOString() });
		const itemId = item.id;
		addLaunched(store, itemId, now);
		addDoneNote(store, itemId, now);
		store.close();

		const spawns: string[] = [];
		const service = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto: (id) => spawns.push(id) });
		services.push(service);

		const first = await verifyAgentItem(dir, itemId);
		expect(first).toMatchObject({ checked: true, verdict: "blocked" });
		expect(service.store.getItem(itemId)?.needs_answer).toBe(0);
		expect(chatHistory(dir).messages.some((message) => message.kind === "question")).toBe(false);
		expect(service.inbox().items.find((entry) => entry.id === itemId)?.verification_failed).toBeFalsy();
		expect(
			service.store
				.eventsForItem(itemId)
				.filter((event) => event.action === "auto_followup")
				.map((event) => JSON.parse(event.detail ?? "{}"))
				.map((detail) => ({ reason: detail.reason, attempt: detail.attempt, max: detail.max })),
		).toEqual([{ reason: "verification", attempt: 1, max: 2 }]);

		// First retry dispatched automatically.
		await service.autoHandle(tickOutput(service.store, new Date(Date.now() + 5000)), new Date(Date.now() + 5000));
		expect(spawns).toEqual([itemId]);
		expect(service.store.getItem(itemId)?.state).toBe("working");

		// Second failed verification schedules the second (last) retry.
		addLaunched(service.store, itemId, new Date(Date.now() + 6000));
		addDoneNote(service.store, itemId, new Date(Date.now() + 7000));
		const second = await verifyAgentItem(dir, itemId);
		expect(second).toMatchObject({ checked: true, verdict: "blocked" });
		expect(service.store.getItem(itemId)?.needs_answer).toBe(0);
		expect(
			service.store
				.eventsForItem(itemId)
				.filter((event) => event.action === "auto_followup")
				.map((event) => JSON.parse(event.detail ?? "{}").attempt),
		).toEqual([1, 2]);

		await service.autoHandle(tickOutput(service.store, new Date(Date.now() + 8000)), new Date(Date.now() + 8000));
		expect(spawns).toEqual([itemId, itemId]);

		// Third failure reaches the cap and asks the user instead of retrying forever.
		addLaunched(service.store, itemId, new Date(Date.now() + 9000));
		addDoneNote(service.store, itemId, new Date(Date.now() + 10000));
		const third = await verifyAgentItem(dir, itemId);
		expect(third).toMatchObject({ checked: true, verdict: "blocked" });
		expect(service.store.getItem(itemId)?.needs_answer).toBe(1);
		expect(service.store.eventsForItem(itemId).filter((event) => event.action === "auto_followup")).toHaveLength(2);
		const question = chatHistory(dir).messages.find((message) => message.kind === "question");
		expect(question).toMatchObject({ ref_item_id: itemId, verification: true });
		expect(question?.text).toContain("验收未通过");
	});
});

describe("blocked task follow-ups", () => {
	it("revisits blocked work at the requested time, defaults the second delay, and stops at the cap", async () => {
		const dir = setup();
		const now = new Date("2026-12-31T10:00:00Z");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(getSettingsPath(dir), JSON.stringify({ ...defaultSettings(), autoHandle: true }, null, 2));
		const itemId = seedWorkingItem(dir, now, "blocked");

		const spawns: string[] = [];
		const service = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto: (id) => spawns.push(id) });
		services.push(service);

		const first2h = new Date(now.getTime() + 2 * 60 * 60_000);
		const noted = service.note(itemId, { status: "blocked", message: "等同事回复", followUp: "2h" }, now);
		expect(noted.follow_up_at).toBe(first2h.toISOString());
		expect(noted.follow_up_attempt).toBe(1);
		expect(service.store.getItem(itemId)?.state).toBe("reported");

		// Not due yet.
		await service.autoHandle(
			tickOutput(service.store, new Date(now.getTime() + 10 * 60_000)),
			new Date(now.getTime() + 10 * 60_000),
		);
		expect(spawns).toEqual([]);

		// Due: dispatches once and consumes the follow-up.
		await service.autoHandle(
			tickOutput(service.store, new Date(first2h.getTime() + 1000)),
			new Date(first2h.getTime() + 1000),
		);
		expect(spawns).toEqual([itemId]);
		expect(service.store.getItem(itemId)?.state).toBe("working");

		// Still blocked and no explicit time: defaults to 12h later.
		const secondBase = new Date(first2h.getTime() + 5000);
		const second = service.note(itemId, { status: "blocked", message: "还是没回复" }, secondBase);
		expect(second.follow_up_attempt).toBe(2);
		expect(second.follow_up_at).toBe(new Date(secondBase.getTime() + 12 * 60 * 60_000).toISOString());
		const due2 = new Date(second.follow_up_at!);

		await service.autoHandle(
			tickOutput(service.store, new Date(due2.getTime() - 60_000)),
			new Date(due2.getTime() - 60_000),
		);
		expect(spawns).toEqual([itemId]);
		await service.autoHandle(
			tickOutput(service.store, new Date(due2.getTime() + 1000)),
			new Date(due2.getTime() + 1000),
		);
		expect(spawns).toEqual([itemId, itemId]);

		// Third block is beyond the automatic follow-up cap.
		const third = service.note(
			itemId,
			{ status: "blocked", message: "对方一直没回" },
			new Date(due2.getTime() + 5000),
		);
		expect(third.follow_up_at).toBeUndefined();
		expect(third.follow_up_exhausted).toBe(true);
		expect(third.follow_up_exhausted).toBe(true);
		expect(
			service.store
				.eventsForItem(itemId)
				.filter((event) => event.action === "auto_followup")
				.map((event) => JSON.parse(event.detail ?? "{}"))
				.map((detail) => detail.reason),
		).toEqual(["blocked", "blocked"]);
		await service.autoHandle(
			tickOutput(service.store, new Date(due2.getTime() + 7 * 24 * 60 * 60_000)),
			new Date(due2.getTime() + 7 * 24 * 60 * 60_000),
		);
		expect(spawns).toHaveLength(2);
	});

	it("teaches the work prompt to schedule follow-ups and carries the blocked reason into revisits", () => {
		const item = {
			id: "itm_followup",
			server: "ton-memory",
			stream: "tasks",
			item_key: "task:x",
			title: "等待回复",
			context: "",
			why: "测试",
			payload: "{}",
			state: "reported",
			urgency: "P2",
			source: "ton-memory",
			source_label: "任务",
			first_seen_at: "2026-12-31T10:00:00.000Z",
		} as never;
		const prompt = autoTaskPrompt(
			item,
			defaultSettings(),
			{ memories: [], kb: [], skills: [], lessons: [] },
			[],
			undefined,
			undefined,
			"",
			"上次处理被阻塞：等同事回复\n先复查。",
		);
		expect(prompt).toContain("--follow-up");
		expect(prompt).toContain("上次自动处理留下的待跟进内容");
		expect(prompt).toContain("上次处理被阻塞：等同事回复");
	});
});
