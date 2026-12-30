import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runMaintenance } from "../src/extensions/assistant/maintenance.ts";
import { maintenanceHealth } from "../src/extensions/assistant/maintenance-health.ts";
import { momentThumbDir, saveMomentState } from "../src/extensions/assistant/moment.ts";
import { clearPortraitRefreshFailures, markPortraitRefreshFailed } from "../src/extensions/assistant/portrait-flags.ts";
import { shuiMaintenanceLogPath } from "../src/extensions/assistant/shui-maintenance.ts";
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

	it("cleans orphan moment images and optionally ages out large copies", () => {
		const { dir, store } = setup();
		const now = new Date("2026-12-14T06:00:00.000Z");
		const old = new Date("2026-10-01T00:00:00.000Z");
		try {
			saveMomentState(dir, {
				schema: 1,
				id: "m-active",
				updated_at: now.toISOString(),
				duty: "off",
				activity: "当前",
				mood: "平静",
				narrative: "当前自述",
				scene: "",
				history: [
					{
						id: "m-recent",
						at: now.toISOString(),
						duty: "off",
						activity: "最近",
						mood: "平静",
						narrative: "最近自述",
						scene: "",
					},
				],
			});
			const dirPath = momentThumbDir(dir);
			mkdirSync(dirPath, { recursive: true });
			const files = {
				activeThumb: "m-active.jpg",
				activeLarge: "m-active-large.jpg",
				recentLarge: "m-recent-large.jpg",
				orphan: "orphan.jpg",
			};
			for (const name of Object.values(files)) writeFileSync(join(dirPath, name), "data");
			utimesSync(join(dirPath, files.activeThumb), old, old);
			utimesSync(join(dirPath, files.activeLarge), old, old);
			utimesSync(join(dirPath, files.orphan), old, old);
			utimesSync(join(dirPath, files.recentLarge), now, now);
			const result = runMaintenance(store, now, {
				force: true,
				agentDir: dir,
				momentLargeRetentionDays: 30,
			});
			expect(result.moment_images).toMatchObject({ orphan_removed: 1, large_removed: 1 });
			expect(result.moment_images?.freed_bytes).toBeGreaterThan(0);
			expect(existsSync(join(dirPath, files.orphan))).toBe(false);
			expect(existsSync(join(dirPath, files.activeLarge))).toBe(false);
			expect(existsSync(join(dirPath, files.activeThumb))).toBe(true);
			expect(existsSync(join(dirPath, files.recentLarge))).toBe(true);
		} finally {
			store.close();
		}
	});

	it("reports recent background maintenance failures and clears after success", () => {
		const { dir, store } = setup();
		const now = new Date("2026-12-30T00:00:00Z");
		try {
			mkdirSync(join(dir, "assistant"), { recursive: true });
			writeFileSync(
				shuiMaintenanceLogPath(dir),
				`${JSON.stringify({ schema: 1, at: "2026-12-25T10:00:00Z", task: "self-review", ok: true, duration_ms: 100, tools: [] })}\n${JSON.stringify({ schema: 1, at: "2026-12-29T10:00:00Z", task: "self-review", ok: false, duration_ms: 100, tools: [], error: "模型超时" })}\n`,
			);
			store.setCursor("self_review_failures", JSON.stringify({ count: 2 }), now);
			markPortraitRefreshFailed(dir, "生图失败", now);
			const health = maintenanceHealth(dir, store, now);
			expect(health.ok).toBe(false);
			expect(health.issues).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						key: "self_review",
						label: "自评",
						failures: 2,
						error: "模型超时",
						last_success_at: "2026-12-25T10:00:00Z",
					}),
					expect.objectContaining({ key: "portrait", label: "形象更新", error: "生图失败" }),
				]),
			);
			store.deleteCursor("self_review_failures");
			writeFileSync(
				shuiMaintenanceLogPath(dir),
				`${JSON.stringify({ schema: 1, at: "2026-12-30T10:00:00Z", task: "self-review", ok: true, duration_ms: 100, tools: [] })}\n`,
			);
			clearPortraitRefreshFailures(dir);
			expect(maintenanceHealth(dir, store, now).ok).toBe(true);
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
