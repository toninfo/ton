import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listEvolutionSnapshotsDetailed } from "../src/extensions/assistant/evolution-snapshots.ts";
import { evolutionOverview } from "../src/extensions/assistant/evolution-summary.ts";
import { readIdentity, writeIdentity } from "../src/extensions/assistant/profile/identity.ts";
import { ensureSelf, loadSelf } from "../src/extensions/assistant/self.ts";
import { evaluateSelfChangeEffects, loadSelfChangeChecks } from "../src/extensions/assistant/self-change-checks.ts";
import { runSelfReview } from "../src/extensions/assistant/self-review.ts";
import { restoreSelfChange, restoreSelfRevision, updateSelf } from "../src/extensions/assistant/self-store.ts";
import type { ShuiMaintenanceTurnOptions } from "../src/extensions/assistant/shui-maintenance.ts";
import { createShuiRollbackSelfTool, createShuiUpdateSelfTool } from "../src/extensions/assistant/shui-self-tools.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-self-change-"));
	ensureSelf(dir, "我是 Shui。");
	return dir;
}

describe("self change effect tracking", () => {
	it("records baseline, detects worse outcomes, and rolls back one revision", async () => {
		const dir = setup();
		const before = loadSelf(dir);
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.intro = "新介绍";
			},
		});
		const checks = loadSelfChangeChecks(dir);
		const check = checks.at(-1);
		expect(check).toBeDefined();
		expect(check?.fields).toEqual(["intro"]);
		expect(check?.revision_before).toBe(before?.revision);
		expect(check?.revision_after).toBe((before?.revision ?? 0) + 1);
		expect(check?.baseline.days).toBeCloseTo(7, 1);

		const countBeforeMood = loadSelfChangeChecks(dir).length;
		await updateSelf(dir, {
			owner: "mood",
			mutate: (draft) => {
				draft.mood = "有点开心";
			},
		});
		expect(loadSelfChangeChecks(dir)).toHaveLength(countBeforeMood);

		const atMs = Date.parse(check?.at ?? "");
		const store = AssistantStore.open(dir);
		try {
			for (const offset of [60 * 60_000, 2 * 60 * 60_000]) {
				store.event({
					now: new Date(atMs + offset),
					actor: "system",
					action: "agent_verified",
					detail: { verdict: "blocked", reason: "缺证据" },
				});
			}
		} finally {
			store.close();
		}
		const now = new Date(atMs + 24 * 60 * 60_000);
		const effects = evaluateSelfChangeEffects(dir, now, { limit: 5 });
		const effect = effects.find((entry) => entry.check.id === check?.id);
		expect(effect?.compared).toBe(true);
		expect(effect?.worse).toBe(true);
		expect(effect?.verdict).toBe("worse");
		expect(effect?.suggest_revert).toBe(true);
		expect(effect?.can_revert).toBe(true);
		expect(effect?.summary).toContain("验收未通过");
		expect(effect?.history).toHaveLength(1);
		const repeated = evaluateSelfChangeEffects(dir, now, { limit: 5 });
		expect(repeated.find((entry) => entry.check.id === check?.id)?.history).toHaveLength(1);
		const later = evaluateSelfChangeEffects(dir, new Date(now.getTime() + 13 * 60 * 60_000), { limit: 5 });
		expect(later.find((entry) => entry.check.id === check?.id)?.history).toHaveLength(2);
		expect(evolutionOverview(dir, now).change_effects.some((entry) => entry.check.id === check?.id)).toBe(true);

		const restored = await restoreSelfRevision(dir, check?.revision_before ?? 0, check?.fields ?? []);
		expect(restored.ok).toBe(true);
		expect(loadSelf(dir)?.intro).toBe(before?.intro);
	});

	it("shows the last change effect in the next self review prompt", async () => {
		const dir = setup();
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.intro = "改一下介绍";
			},
		});
		const check = loadSelfChangeChecks(dir).at(-1);
		const atMs = Date.parse(check?.at ?? "");
		const store = AssistantStore.open(dir);
		try {
			for (const offset of [60 * 60_000, 2 * 60 * 60_000]) {
				store.event({
					now: new Date(atMs + offset),
					actor: "system",
					action: "agent_verified",
					detail: { verdict: "blocked", reason: "缺证据" },
				});
			}
			let seenPrompt = "";
			const result = await runSelfReview({
				agentDir: dir,
				store,
				now: new Date(atMs + 24 * 60 * 60_000),
				agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
					seenPrompt = options.prompt;
					expect(options.customTools.some((tool) => tool.name === "shui_rollback_self")).toBe(true);
					return { reply: "" };
				},
			});
			expect(result.ok).toBe(true);
			expect(seenPrompt).toContain("上次改动后的变化");
			expect(seenPrompt).toContain("变差");
			expect(seenPrompt).toContain("shui_rollback_self");
		} finally {
			store.close();
		}
	});

	it("lets Shui roll back a worsened change through the self tool", async () => {
		const dir = setup();
		const before = loadSelf(dir);
		await updateSelf(dir, {
			owner: "review",
			mutate: (draft) => {
				draft.intro = "变得更差";
			},
		});
		const check = loadSelfChangeChecks(dir).at(-1);
		const atMs = Date.parse(check?.at ?? "");
		const now = new Date(atMs + 24 * 60 * 60_000);
		const tool = createShuiRollbackSelfTool(dir, { now });
		const empty = await tool.execute("t", {} as never, undefined, undefined, {} as never);
		expect(JSON.stringify(empty)).toContain("没有可回滚");
		const store = AssistantStore.open(dir);
		try {
			for (const offset of [60 * 60_000, 2 * 60 * 60_000]) {
				store.event({
					now: new Date(atMs + offset),
					actor: "system",
					action: "agent_verified",
					detail: { verdict: "blocked", reason: "缺证据" },
				});
			}
		} finally {
			store.close();
		}
		const result = await tool.execute("t", {} as never, undefined, undefined, {} as never);
		expect(JSON.stringify(result)).toContain("已回滚");
		expect(loadSelf(dir)?.intro).toBe(before?.intro);
	});

	it("tracks identity rewrites with snapshots, effects, and rollback", async () => {
		const dir = setup();
		writeIdentity(dir, "# Shui\n\n## 我是谁\n原始身份设定。\n");
		const before = readIdentity(dir).text;
		const now = new Date("2026-12-30T00:00:00Z");
		const tool = createShuiUpdateSelfTool(dir, { now });
		await tool.execute(
			"t",
			{ identity: "# Shui\n\n## 我是谁\n调整后的身份设定。\n" } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(readIdentity(dir).text).toContain("调整后的身份设定");
		const check = loadSelfChangeChecks(dir).find((entry) => entry.fields.includes("identity"));
		expect(check).toBeDefined();
		expect(check?.identity_snapshot).toBeTruthy();
		expect(check?.revision_before).toBe(check?.revision_after);
		expect(
			listEvolutionSnapshotsDetailed(dir, "identity").some((entry) => entry.name === check?.identity_snapshot),
		).toBe(true);
		const atMs = Date.parse(check?.at ?? "");
		const store = AssistantStore.open(dir);
		try {
			for (const offset of [60 * 60_000, 2 * 60 * 60_000]) {
				store.event({
					now: new Date(atMs + offset),
					actor: "system",
					action: "agent_verified",
					detail: { verdict: "blocked", reason: "缺证据" },
				});
			}
		} finally {
			store.close();
		}
		const reviewNow = new Date(atMs + 24 * 60 * 60_000);
		const effect = evaluateSelfChangeEffects(dir, reviewNow).find((entry) => entry.check.id === check?.id);
		expect(effect?.worse).toBe(true);
		expect(effect?.snapshot_available).toBe(true);
		expect(effect?.can_revert).toBe(true);
		expect(evolutionOverview(dir, reviewNow).history.identity.length).toBeGreaterThan(0);
		const restored = await restoreSelfChange(dir, check!);
		expect(restored.ok).toBe(true);
		expect(readIdentity(dir).text).toBe(before);
	});
});
