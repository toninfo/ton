import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addApprovalRule, loadApprovalRules } from "../src/extensions/assistant/approval-rules.ts";
import { runSelfCommand } from "../src/extensions/assistant/cli/self.ts";
import { weeklyEvolutionDigest } from "../src/extensions/assistant/evolution-summary.ts";
import { listExperience, recordExperience } from "../src/extensions/assistant/experience.ts";
import { saveSelf, seedSelf } from "../src/extensions/assistant/self.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { appendShuiMemory, loadShuiMemory } from "../src/extensions/assistant/shui-memory.ts";
import { addSuppression, listSuppressions } from "../src/extensions/assistant/suppress.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";

const dirs: string[] = [];
const services: AssistantService[] = [];

afterEach(async () => {
	for (const service of services.splice(0)) await service.close();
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
	return { agentDir: dir } as never;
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

		const listed = collectorOut();
		expect(await runSelfCommand(["rules", "--json"], serviceOf(dir), listed.out)).toBe(0);
		expect(listed.values[0]?.value).toMatchObject({
			schema: 1,
			approval: [{ id: approval.id, label: "同事请求：查看公开数据" }],
			ignore: [{ id: ignore?.id, label: "微信 · 「群 123」的消息默认忽略" }],
			experience: [{ id: experience.id, label: "部署前先看构建日志" }],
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
		expect(await runSelfCommand(["digest", "--json"], serviceOf(dir), out.out)).toBe(0);
		expect((out.values[0]?.value as { summary?: string })?.summary).toBe(digest.summary);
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
