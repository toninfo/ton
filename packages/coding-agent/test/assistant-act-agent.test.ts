import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultAction, runAction } from "../src/extensions/assistant/actions.ts";
import { loadSettings } from "../src/extensions/assistant/settings.ts";
import { MEMORY_SERVER } from "../src/extensions/assistant/sources/memory.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-act-agent-"));
	dirs.push(dir);
	const store = AssistantStore.open(dir);
	const settings = loadSettings(dir).settings;
	return { dir, store, settings };
}

function memoryTask(store: AssistantStore, now: Date) {
	const candidate: Candidate = {
		id: "c1",
		server: MEMORY_SERVER,
		stream: "tasks",
		itemKey: "task:bc0e",
		title: "复查 230 两天观察",
		context: "两天后复查",
		urgencyHint: "P2",
		observedAt: now.toISOString(),
		suggested: "open",
		payload: {
			path: "/home/silen/.ton/agent/memory/repo/memory/open/2026-12-10__T__bc0e.md",
			refs: { memory_id: "bc0e" },
		},
	};
	return store.insertItem(candidate, now);
}

describe("memory task actions", () => {
	it("sends 马上做 to the work agent instead of opening the memory file", async () => {
		const { store, settings } = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		try {
			const item = memoryTask(store, now);
			expect(defaultAction(item)).toBe("agent");
			const spawns: string[] = [];
			const result = await runAction(item, undefined, {
				store,
				settings,
				now,
				spawnAuto: (itemId) => spawns.push(itemId),
			});
			expect(result).toMatchObject({ ok: true, action: "agent", result: "launched" });
			expect(spawns).toEqual([item.id]);
			expect(store.getItem(item.id)?.state).toBe("working");
			expect(store.eventsForItem(item.id).some((event) => event.action === "auto_handle")).toBe(true);
		} finally {
			store.close();
		}
	});

	it("does not dispatch while an approval is pending", async () => {
		const { store, settings } = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		try {
			const item = memoryTask(store, now);
			store.updateItem(item.id, { needs_approval: 1 });
			const spawns: string[] = [];
			const result = await runAction(store.getItem(item.id)!, undefined, {
				store,
				settings,
				now,
				spawnAuto: (itemId) => spawns.push(itemId),
			});
			expect(result.result).toBe("manual");
			expect(result.message).toContain("等你确认");
			expect(spawns).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("does not relaunch a completed item from a stale bubble click", async () => {
		const { store, settings } = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		try {
			const item = memoryTask(store, now);
			const spawns: string[] = [];
			await runAction(item, undefined, {
				store,
				settings,
				now,
				spawnAuto: (itemId) => spawns.push(itemId),
			});
			const finishedAt = new Date(now.getTime() + 60_000);
			store.event({
				now: finishedAt,
				actor: "agent",
				action: "agent_note",
				itemId: item.id,
				detail: { status: "done", message: "已完成" },
			});
			store.setState(item.id, { to: "done", now: finishedAt, actor: "agent", reason: "agent_done" });
			const result = await runAction(store.getItem(item.id)!, undefined, {
				store,
				settings,
				now: new Date(finishedAt.getTime() + 3_000),
				spawnAuto: (itemId) => spawns.push(itemId),
			});
			expect(result).toMatchObject({ ok: true, action: "agent", result: "skipped" });
			expect(result.message).toContain("没有重复派发");
			expect(spawns).toEqual([item.id]);
			expect(store.getItem(item.id)?.state).toBe("done");
		} finally {
			store.close();
		}
	});

	it("refuses to relaunch while the agent is waiting for an answer", async () => {
		const { store, settings } = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		try {
			const item = memoryTask(store, now);
			store.updateItem(item.id, { needs_answer: 1 });
			const spawns: string[] = [];
			const result = await runAction(store.getItem(item.id)!, undefined, {
				store,
				settings,
				now,
				spawnAuto: (itemId) => spawns.push(itemId),
			});
			expect(result.result).toBe("manual");
			expect(result.message).toContain("等你回复");
			expect(spawns).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("still opens a document path for non-task sources", () => {
		const { store } = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		try {
			const item = store.insertItem(
				{
					id: "c1",
					server: "ton-kb",
					stream: "docs",
					itemKey: "doc:1",
					title: "一篇文档",
					context: "",
					urgencyHint: "P2",
					observedAt: now.toISOString(),
					suggested: "open",
					payload: { path: "/tmp/doc.md" },
				},
				now,
			);
			expect(defaultAction(item)).toBe("open");
		} finally {
			store.close();
		}
	});
});

describe("agent-assigned alerts", () => {
	it("dispatches a triaged alert instead of trying to open a missing source", async () => {
		const { store, settings } = setup();
		const now = new Date("2026-12-15T01:50:00.000Z");
		try {
			const item = store.insertItem(
				{
					id: "c1",
					server: "prometheus",
					stream: "alerts",
					itemKey: "alert:mem",
					title: "主机 192.168.1.204 内存使用率超90%",
					context: "192.168.1.204:9101 内存使用率已经超过阈值 90%",
					urgencyHint: "P2",
					observedAt: now.toISOString(),
					suggested: "open",
					payload: { attrs: { hosts: ["192.168.1.204"] } },
				},
				now,
			);
			store.updateItem(item.id, { auto_kind: "agent" });
			const updated = store.getItem(item.id)!;
			expect(defaultAction(updated)).toBe("agent");
			const spawns: string[] = [];
			const result = await runAction(updated, undefined, {
				store,
				settings,
				now,
				spawnAuto: (itemId) => spawns.push(itemId),
			});
			expect(result).toMatchObject({ ok: true, action: "agent", result: "launched" });
			expect(spawns).toEqual([item.id]);
			expect(store.getItem(item.id)?.state).toBe("working");
		} finally {
			store.close();
		}
	});
});
