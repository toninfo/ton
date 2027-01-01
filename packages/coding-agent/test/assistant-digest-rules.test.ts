import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	addApprovalRule,
	loadApprovalRules,
	recordApprovalRuleUse,
} from "../src/extensions/assistant/approval-rules.ts";
import { runSelfCommand } from "../src/extensions/assistant/cli/self.ts";
import { weeklyEvolutionDigest } from "../src/extensions/assistant/evolution-summary.ts";
import { listExperience, recordExperience } from "../src/extensions/assistant/experience.ts";
import { saveSelf, seedSelf } from "../src/extensions/assistant/self.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { appendShuiMemory, loadShuiMemory, renderShuiMemory } from "../src/extensions/assistant/shui-memory.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { addSuppression, listSuppressions, recordSuppressionUses } from "../src/extensions/assistant/suppress.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";

const dirs: string[] = [];
const services: AssistantService[] = [];
const stores: AssistantStore[] = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const service of services.splice(0)) await service.close();
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-digest-rules-"));
	dirs.push(dir);
	return dir;
}

function collectorOut() {
	const values: Array<{ value: unknown; human: () => string }> = [];
	const out = (value: unknown, human: () => string) => values.push({ value, human });
	return { values, out };
}

function serviceOf(dir: string) {
	const store = AssistantStore.open(dir);
	stores.push(store);
	return { agentDir: dir, store } as never;
}

describe("self rules listing and removal", () => {
	it("lists plain-language rules and revokes each kind", async () => {
		const dir = setup();
		const now = new Date("2026-12-30T08:00:00Z");
		const approval = addApprovalRule(
			dir,
			{ source: "shui-support", title: "查看公开数据", description: "同事请求：查看公开数据" },
			now,
		);
		const ignore = addSuppression(
			dir,
			{ source: "ton-wechat", peer: "群_123@chatroom__group", note: "不是我的事" },
			now,
		);
		const experience = recordExperience(dir, { text: "部署前先看构建日志", source: "manual", now });
		const usedAt = new Date("2026-12-30T09:00:00Z");
		recordApprovalRuleUse(dir, approval.id, usedAt);
		recordSuppressionUses(dir, [{ id: ignore?.id ?? "", key: "demo:key" }], usedAt);
		const eventStore = AssistantStore.open(dir);
		stores.push(eventStore);
		eventStore.event({
			now: usedAt,
			actor: "system",
			action: "auto_context",
			detail: { experience_ids: [experience.id] },
		});

		const listed = collectorOut();
		expect(await runSelfCommand(["rules", "--json"], serviceOf(dir), listed.out)).toBe(0);
		expect(listed.values[0]?.value).toMatchObject({
			schema: 1,
			approval: [{ id: approval.id, label: "同事请求：查看公开数据", hits: 1, lastUsedAt: usedAt.toISOString() }],
			ignore: [{ id: ignore?.id, label: "微信 · 「群 123」的消息默认忽略", hits: 1 }],
			experience: [
				{ id: experience.id, label: "部署前先看构建日志", usedCount: 1, lastUsedAt: usedAt.toISOString() },
			],
		});

		for (const [kind, id] of [
			["approval", approval.id],
			["ignore", ignore?.id ?? ""],
			["experience", experience.id],
		] as const) {
			const removed = collectorOut();
			expect(await runSelfCommand(["rules", "remove", kind, id], serviceOf(dir), removed.out)).toBe(0);
		}
		expect(loadApprovalRules(dir)).toEqual([]);
		expect(listSuppressions(dir)).toEqual([]);
		expect(listExperience(dir)).toEqual([]);
	});
});

describe("weekly evolution digest", () => {
	it("summarizes self, memory and rule changes from the last seven days", async () => {
		const dir = setup();
		const now = new Date("2026-12-31T12:00:00Z");
		const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
		const self = seedSelf(dir, "");
		self.intro_history = [{ at: dayAgo.toISOString(), text: "新的自我介绍" }];
		self.traits_history = [{ at: dayAgo.toISOString(), items: ["好奇"] }];
		saveSelf(dir, self);
		appendShuiMemory(dir, { text: "周五前跟进发布", kind: "followup", now: dayAgo });
		addApprovalRule(
			dir,
			{ source: "shui-support", title: "查看公开数据", description: "同事请求：查看公开数据" },
			dayAgo,
		);
		addSuppression(dir, { source: "ton-wechat", peer: "wxid_peer", note: "不是我的事" }, dayAgo);
		recordExperience(dir, { text: "部署前先看构建日志", source: "manual", now: dayAgo });

		const digest = weeklyEvolutionDigest(dir, now);
		expect(digest.summary).toContain("自我介绍");
		expect(digest.summary).toContain("性格");
		expect(digest.summary).toContain("1 条长期记忆");
		expect(digest.summary).toContain("1 条自动放行规则");
		expect(digest.summary).toContain("1 条默认忽略规则");
		expect(digest.summary).toContain("1 条经验");
		expect(digest.changes).toMatchObject({
			memories: 1,
			approvals: 1,
			ignores: 1,
			experience: 1,
		});
		expect(loadShuiMemory(dir)).toHaveLength(1);

		const out = collectorOut();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(now);
		try {
			expect(await runSelfCommand(["digest", "--json"], serviceOf(dir), out.out)).toBe(0);
		} finally {
			vi.useRealTimers();
		}
		expect((out.values[0]?.value as { summary?: string })?.summary).toBe(digest.summary);
	});
});

describe("long-term memory source and usage", () => {
	it("keeps source metadata and counts prompt use", () => {
		const dir = setup();
		appendShuiMemory(dir, {
			text: "发布前先跑检查",
			kind: "preference",
			now: new Date("2026-12-31T10:00:00Z"),
			source: "自动任务「发布检查」",
		});
		expect(renderShuiMemory(dir)).toContain("发布前先跑检查");
		const entry = loadShuiMemory(dir)[0];
		expect(entry?.source).toBe("自动任务「发布检查」");
		expect(entry?.use_count).toBe(1);
		expect(Date.parse(entry?.last_used_at ?? "")).toBeGreaterThan(0);
	});
});

describe("closed item answer guard", () => {
	it("does not dispatch work when answering an already-closed item", async () => {
		const dir = setup();
		const now = new Date("2026-12-31T12:00:00Z");
		const spawns: string[] = [];
		const service = new AssistantService({
			agentDir: dir,
			cwd: dir,
			spawnAuto: (itemId) => spawns.push(itemId),
		});
		services.push(service);
		const candidate: Candidate = {
			id: "c1",
			server: "ton-memory",
			stream: "tasks",
			itemKey: "task:closed",
			title: "已经完成的任务",
			context: "已经处理过",
			urgencyHint: "P2",
			observedAt: now.toISOString(),
			suggested: "open",
			payload: { refs: { memory_id: "closed" } },
		};
		const item = service.store.insertItem(candidate, now);
		service.store.setState(item.id, { to: "done", now, actor: "user", reason: "test" });
		const result = service.answer(item.id, "用 main", now);
		expect(result.already).toBe(true);
		expect(spawns).toEqual([]);
		expect(service.store.getItem(item.id)?.state).toBe("done");
	});
});
