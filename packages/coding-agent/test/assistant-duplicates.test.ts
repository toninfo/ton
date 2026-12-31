import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAction } from "../src/extensions/assistant/actions.ts";
import { absorbExistingDuplicates, DUPLICATE_WINDOW_MS } from "../src/extensions/assistant/duplicates.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { createTickContext } from "../src/extensions/assistant/tick/context.ts";
import { runIngest } from "../src/extensions/assistant/tick/stages/ingest.ts";
import type { Candidate, SourceSnapshot } from "../src/extensions/assistant/types.ts";

const dirs: string[] = [];
const services: AssistantService[] = [];
const stores: AssistantStore[] = [];

afterEach(async () => {
	for (const service of services.splice(0)) await service.close();
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-duplicates-"));
	dirs.push(dir);
	return dir;
}

function openStore(dir: string): AssistantStore {
	const store = AssistantStore.open(dir);
	stores.push(store);
	return store;
}

function candidate(key: string, observedAt: Date, overrides: Partial<Candidate> = {}): Candidate {
	return {
		id: `c-${key}`,
		server: "demo",
		stream: "chat",
		itemKey: `key:${key}`,
		title: "叶丽反馈安装目录未更改",
		context: "安装目录还留着旧版本",
		urgencyHint: "P2",
		observedAt: observedAt.toISOString(),
		suggested: "none",
		payload: { why: "需要确认", observedAt: observedAt.toISOString() },
		...overrides,
	};
}

async function ingest(agentDir: string, store: AssistantStore, now: Date, candidates: Candidate[]) {
	const settings = {
		...defaultSettings(),
		quietHours: { start: "00:00", end: "00:00" },
		maxCandidates: 20,
	};
	const snapshot: SourceSnapshot = {
		server: "demo",
		kind: "contract",
		ok: true,
		ms: 0,
		scope: [{ stream: "chat", complete: true, fresh: true }],
		candidates,
	};
	const ctx = createTickContext({ agentDir, store, settings, now, trigger: "test", probe: async () => [] }, 1);
	const queue = await runIngest(ctx, [snapshot]);
	return { queue };
}

describe("short-window duplicate convergence", () => {
	it("ingests one canonical item, records aliases, and keeps distant occurrences separate", async () => {
		const dir = setup();
		const store = openStore(dir);
		const now = new Date("2026-12-31T10:00:00Z");
		const first = candidate("a", now);
		const duplicate = candidate("b", new Date(now.getTime() + 2 * 60_000));
		const distant = candidate("c", new Date(now.getTime() + DUPLICATE_WINDOW_MS * 2));
		const { queue } = await ingest(dir, store, now, [first, duplicate, distant]);
		const items = store.listByStates(["new", "reported"], { server: "demo", stream: "chat" });
		expect(items).toHaveLength(2);
		expect(queue).toHaveLength(2);
		const canonical = items.find((item) => item.item_key === duplicate.itemKey);
		expect(canonical).toBeDefined();
		const alias = store.findDuplicate("demo", "chat", first.itemKey);
		expect(alias).toBeDefined();
		expect(alias?.canonical_id).toBe(canonical?.id);

		// The duplicate key keeps resolving to the alias on the next tick instead of inserting again.
		const second = await ingest(dir, store, now, [first, duplicate, distant]);
		expect(store.listByStates(["new", "reported"], { server: "demo", stream: "chat" })).toHaveLength(2);
		expect(second.queue).toHaveLength(2);
	});

	it("does not merge generic date titles or same-title items with different content", async () => {
		const dir = setup();
		const store = openStore(dir);
		const now = new Date("2026-12-31T10:00:00Z");
		const dateA = candidate("d1", now, {
			title: "2026-12-31",
			context: "群 A 的消息",
			payload: { why: "群 A 的消息", observedAt: now.toISOString() },
		});
		const dateB = candidate("d2", new Date(now.getTime() + 60_000), {
			title: "2026-12-31",
			context: "群 B 的消息",
			payload: { why: "群 B 的消息", observedAt: new Date(now.getTime() + 60_000).toISOString() },
		});
		const sameTitleA = candidate("s1", now, {
			title: "叶丽反馈安装目录未更改",
			context: "我先安装试试",
			payload: { why: "我先安装试试", observedAt: now.toISOString() },
		});
		const sameTitleB = candidate("s2", new Date(now.getTime() + 60_000), {
			title: "叶丽反馈安装目录未更改",
			context: "D:\\CBD\\聚典写作助手",
			payload: {
				why: "D:\\CBD\\聚典写作助手",
				observedAt: new Date(now.getTime() + 60_000).toISOString(),
			},
		});
		const { queue } = await ingest(dir, store, now, [dateA, dateB, sameTitleA, sameTitleB]);
		expect(store.listByStates(["new", "reported"], { server: "demo", stream: "chat" })).toHaveLength(4);
		expect(queue).toHaveLength(4);
	});

	it("absorbs existing duplicate open rows and exposes the merged count in the inbox", async () => {
		const dir = setup();
		const store = openStore(dir);
		const now = new Date("2026-12-31T10:00:00Z");
		const first = store.insertItem(candidate("old1", now), now);
		const second = store.insertItem(
			candidate("old2", new Date(now.getTime() + 60_000)),
			new Date(now.getTime() + 60_000),
		);
		for (const item of [first, second]) {
			store.updateItem(item.id, { why: "需要确认", reported_at: now.toISOString() });
			store.setState(item.id, { to: "reported", now, actor: "system", reason: "test" });
		}
		const absorbed = absorbExistingDuplicates(store, now, 1);
		expect(absorbed).toBe(1);
		const canonical = store.getItem(first.id);
		const duplicate = store.getItem(second.id);
		expect(canonical?.state).toBe("reported");
		expect(duplicate?.state).toBe("done");
		expect(duplicate?.close_reason).toBe("duplicate_merged");
		expect(store.eventsForItem(second.id).some((event) => event.action === "created")).toBe(true);
		expect(store.eventsForItem(first.id).some((event) => event.action === "duplicate_merged")).toBe(true);

		const service = new AssistantService({ agentDir: dir, cwd: dir });
		services.push(service);
		const inbox = service.inbox();
		expect(inbox.items).toHaveLength(1);
		expect(inbox.items[0]).toMatchObject({
			id: first.id,
			duplicate_count: 2,
			duplicate_latest: "安装目录还留着旧版本",
		});
	});

	it("counts same-source event streams without merging different content", async () => {
		const dir = setup();
		const store = openStore(dir);
		const now = new Date("2026-12-31T10:00:00Z");
		const olderAt = new Date(now.getTime() - 24 * 60 * 60_000);
		const older = store.insertItem(candidate("e1", olderAt, { context: "第一次告警" }), olderAt);
		store.updateItem(older.id, { why: "第一次告警", reported_at: olderAt.toISOString() });
		store.setState(older.id, { to: "reported", now: olderAt, actor: "system", reason: "test" });
		store.setState(older.id, { to: "done", now: olderAt, actor: "system", reason: "resolved" });
		const current = store.insertItem(candidate("e2", now, { context: "第二次告警" }), now);
		store.updateItem(current.id, { why: "第二次告警", reported_at: now.toISOString() });
		store.setState(current.id, { to: "reported", now, actor: "system", reason: "test" });
		const service = new AssistantService({ agentDir: dir, cwd: dir });
		services.push(service);
		const item = service.inbox().items.find((entry) => entry.id === current.id);
		expect(item?.occurrence_count).toBe(2);
		expect(Date.parse(item?.occurrence_previous_at ?? "")).toBe(olderAt.getTime());
		expect(item?.duplicate_count).toBeUndefined();
		// Date-like archive titles are not an event stream.
		const day1 = store.insertItem(candidate("day1", now, { title: "2026-12-31", context: "群 A" }), now);
		const day2 = store.insertItem(candidate("day2", now, { title: "2026-12-31", context: "群 B" }), now);
		for (const itemRow of [day1, day2]) {
			store.updateItem(itemRow.id, { why: itemRow.context ?? "", reported_at: now.toISOString() });
			store.setState(itemRow.id, { to: "reported", now, actor: "system", reason: "test" });
		}
		const dayItem = service.inbox().items.find((entry) => entry.id === day1.id);
		expect(dayItem?.occurrence_count).toBeUndefined();
	});

	it("does not dispatch a second agent for the same item already in flight", async () => {
		const dir = setup();
		const store = openStore(dir);
		const now = new Date("2026-12-31T10:00:00Z");
		const first = store.insertItem(candidate("run1", now), now);
		const second = store.insertItem(candidate("run2", new Date(now.getTime() + 60_000)), now);
		store.updateItem(first.id, { auto_kind: "agent" });
		store.updateItem(second.id, { auto_kind: "agent" });
		store.setState(first.id, { to: "working", now, actor: "system", reason: "test" });
		const spawns: string[] = [];
		const result = await runAction(store.getItem(second.id)!, "agent", {
			store,
			settings: defaultSettings(),
			now,
			spawnAuto: (itemId) => spawns.push(itemId),
		});
		expect(result).toMatchObject({ ok: true, action: "agent", result: "manual" });
		expect(result.message).toContain("同题任务已经在处理");
		expect(spawns).toEqual([]);
	});
});
