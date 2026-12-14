import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runMaintenance } from "../src/extensions/assistant/maintenance.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-maintenance-"));
	dirs.push(dir);
	return { dir, store: AssistantStore.open(dir) };
}

const candidate: Candidate = {
	id: "c1",
	server: "test",
	stream: "chat",
	itemKey: "k1",
	title: "旧事项",
	context: "",
	urgencyHint: "P2",
	observedAt: "2026-10-01T00:00:00.000Z",
	suggested: "none",
	payload: {},
};

describe("maintenance", () => {
	it("runs once per day, then only with force", () => {
		const { store } = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		try {
			const first = runMaintenance(store, now);
			expect(first).toMatchObject({ ran: true, optimized: true, checkpointed: true });
			const second = runMaintenance(store, new Date(now.getTime() + 60 * 60_000));
			expect(second.ran).toBe(false);
			expect(second.reason).toBe("not due");
			const forced = runMaintenance(store, new Date(now.getTime() + 60 * 60_000), { force: true });
			expect(forced.ran).toBe(true);
		} finally {
			store.close();
		}
	});

	it("purges closed items after 30 days and events after 90 days", () => {
		const { store } = setup();
		try {
			const old = new Date("2026-09-01T00:00:00.000Z");
			const item = store.insertItem(candidate, old);
			store.setState(item.id, { to: "done", now: old, actor: "system" });
			expect(store.getItem(item.id)).toBeDefined();
			runMaintenance(store, new Date("2026-12-14T06:00:00.000Z"));
			expect(store.getItem(item.id)).toBeUndefined();
			expect(store.eventsForItem(item.id)).toHaveLength(0);
		} finally {
			store.close();
		}
	});
});
