import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	addApprovalRule,
	approvalRuleDraftFromItem,
	approvalRulesPath,
	findExactApprovalRule,
	loadApprovalRules,
	removeApprovalRule,
	renderApprovalRulesForPrompt,
} from "../src/extensions/assistant/approval-rules.ts";
import { chatHistory } from "../src/extensions/assistant/chat.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { updateSettings } from "../src/extensions/assistant/settings.ts";
import {
	addSupportColleague,
	createSupportRequest,
	loadSupportMcpConfig,
	supportRequestStatus,
} from "../src/extensions/assistant/support-mcp.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-approval-rules-"));
	dirs.push(dir);
	return dir;
}

describe("approval rules storage", () => {
	it("adds, deduplicates, renders and removes rules", () => {
		const dir = setup();
		const rule = addApprovalRule(
			dir,
			{
				source: "shui-support",
				title: "向 Shui 要几张自己的照片",
				description: "同事的请求：向 Shui 要几张自己的照片",
				exampleRequest: "请发几张你的照片过来",
				colleagueName: "同事甲",
				createdBy: "desktop",
			},
			new Date("2026-12-29T06:20:00Z"),
		);
		const duplicate = addApprovalRule(dir, {
			source: "shui-support",
			title: "向 Shui 要几张自己的照片",
			description: "同事的请求：向 Shui 要几张自己的照片",
			exampleRequest: "  请发几张你的照片过来 ",
		});
		expect(duplicate.id).toBe(rule.id);
		expect(loadApprovalRules(dir)).toHaveLength(1);
		expect(findExactApprovalRule(loadApprovalRules(dir), { request: "请发几张你的照片过来" })?.id).toBe(rule.id);
		expect(renderApprovalRulesForPrompt(dir)).toContain(`[${rule.id}]`);
		expect(renderApprovalRulesForPrompt(dir)).toContain("向 Shui 要几张自己的照片");
		expect(removeApprovalRule(dir, rule.id)).toBe(true);
		expect(removeApprovalRule(dir, rule.id)).toBe(false);
		expect(loadApprovalRules(dir)).toEqual([]);
		expect(approvalRulesPath(dir)).toContain("approval-rules.json");
	});

	it("records approval rule use reported from an agent note", async () => {
		const dir = setup();
		const rule = addApprovalRule(
			dir,
			{
				source: "agent-approval",
				title: "发内部提醒邮件",
				description: "允许发送内部提醒邮件",
			},
			new Date("2026-12-29T06:20:00Z"),
		);
		const service = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto: () => {} });
		try {
			const now = new Date("2026-12-29T07:00:00Z");
			const item = service.store.insertItem(
				{
					id: "c1",
					server: "ton-memory",
					stream: "tasks",
					itemKey: "task:rule",
					title: "发送提醒",
					context: "内部提醒",
					urgencyHint: "P2",
					observedAt: now.toISOString(),
					suggested: "none",
					payload: {},
				},
				now,
			);
			const result = service.note(
				item.id,
				{ status: "progress", message: "按规则处理中", usedRules: [rule.id, rule.id] },
				now,
			);
			expect(result.used_rules).toEqual([rule.id]);
			const updated = loadApprovalRules(dir).find((entry) => entry.id === rule.id);
			expect(updated?.hits).toBe(1);
			expect(updated?.lastUsedAt).toBe(now.toISOString());
		} finally {
			await service.close();
		}
	});

	it("builds a colleague-request rule from the stored request record", () => {
		const dir = setup();
		const rule = addApprovalRule(dir, {
			source: "shui-support",
			title: "向 Shui 要几张自己的照片",
			description: "同事的请求：向 Shui 要几张自己的照片",
			exampleRequest: "请发几张你的照片过来",
		});
		writeFileSync(
			join(dir, "assistant", "support-mcp-requests.json"),
			JSON.stringify({
				requests: {
					"req-1": {
						title: "向 Shui 要几张自己的照片",
						request: "请发几张你的照片过来",
						colleagueId: "c-1",
						colleagueName: "同事甲",
					},
				},
			}),
		);
		const draft = approvalRuleDraftFromItem(
			dir,
			{
				id: "itm_old",
				title: "同事同事甲请求：向 Shui 要几张自己的照片",
				payload: JSON.stringify({
					origin: "shui-support",
					request_id: "req-1",
					colleague_id: "c-1",
					colleague_name: "同事甲",
					body: "请发几张你的照片过来",
				}),
			},
			{},
			"desktop",
		);
		expect(draft.source).toBe("shui-support");
		expect(draft.title).toBe(rule.title);
		expect(draft.exampleRequest).toBe(rule.exampleRequest);
		expect(draft.createdBy).toBe("desktop");
	});
});

describe("always-allow colleague requests", () => {
	it("saves a rule on approve --always and auto-runs matching future requests", async () => {
		const dir = setup();
		updateSettings(dir, { fullAuto: true });
		addSupportColleague(dir, { name: "同事甲" });
		const colleague = loadSupportMcpConfig(dir).colleagues[0]!;
		const spawned: string[] = [];
		const first = await createSupportRequest(
			dir,
			colleague,
			{ title: "向 Shui 要几张自己的照片", request: "请发几张你自己的照片过来" },
			new Date("2026-12-29T06:19:49.625Z"),
			{
				spawnAuto: (itemId) => spawned.push(itemId),
				judge: async () => ({
					needsApproval: true,
					category: "privacy",
					reason: "请求涉及Shui的个人照片，属于隐私信息。",
				}),
			},
		);
		expect(first.status).toBe("pending_approval");
		const service = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto: (itemId) => spawned.push(itemId) });
		let ruleId = "";
		try {
			const approved = (await service.approve(first.item_id, new Date(), "desktop", { remember: true })) as {
				ok?: boolean;
				message?: string;
				remembered_rule?: { id: string };
			};
			expect(approved.ok).toBe(true);
			expect(approved.message).toContain("以后同类需求直接放行");
			expect(approved.remembered_rule?.id).toMatch(/^rule-/);
			ruleId = approved.remembered_rule?.id ?? "";
			const rule = loadApprovalRules(dir).find((entry) => entry.id === ruleId);
			expect(rule).toMatchObject({
				source: "shui-support",
				exampleRequest: "请发几张你自己的照片过来",
				colleagueName: "同事甲",
			});
			const approval = service.store
				.eventsForItem(first.item_id)
				.filter((event) => event.action === "approval")
				.at(-1);
			expect(approval?.detail).toContain('"scope":"always"');
			expect(approval?.detail).toContain(ruleId);
		} finally {
			await service.close();
		}
		expect(spawned).toEqual([first.item_id]);

		const questionCount = chatHistory(dir).messages.filter((message) => message.kind === "question").length;
		const second = await createSupportRequest(
			dir,
			colleague,
			{ title: "再要几张照片", request: "再发两张你的自拍和生活照" },
			new Date("2026-12-29T06:25:00.000Z"),
			{
				spawnAuto: (itemId) => spawned.push(itemId),
				judge: async () => ({ needsApproval: true, category: "privacy", reason: "涉及照片" }),
				ruleJudge: async (_incoming, rules) => ({ ruleId: rules.find((entry) => entry.id === ruleId)?.id }),
			},
		);
		expect(second.status).toBe("running");
		expect(spawned).toContain(second.item_id);
		expect(chatHistory(dir).messages.filter((message) => message.kind === "question")).toHaveLength(questionCount);

		const checker = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto: () => {} });
		try {
			const item = checker.store.getItem(second.item_id);
			const payload = JSON.parse(item?.payload ?? "{}") as Record<string, unknown>;
			expect(payload.approval_rule_id).toBe(ruleId);
			expect(payload.request_title).toBe("再要几张照片");
			expect(payload.approval_reason).toBe("判官：涉及照片");
			checker.note(
				second.item_id,
				{ status: "done", message: "这是你的照片：/tmp/a.jpg", evidence: "/tmp/a.jpg" },
				new Date("2026-12-29T06:26:00.000Z"),
			);
		} finally {
			await checker.close();
		}
		const status = await supportRequestStatus(dir, colleague.id, second.request_id);
		expect(status).toMatchObject({ status: "done", message: "这是你的照片：/tmp/a.jpg" });
	});

	it("matches an exact repeated request without a judge call", async () => {
		const dir = setup();
		updateSettings(dir, { fullAuto: true });
		addSupportColleague(dir, { name: "同事甲" });
		const colleague = loadSupportMcpConfig(dir).colleagues[0]!;
		addApprovalRule(dir, {
			source: "shui-support",
			title: "向 Shui 要几张自己的照片",
			description: "同事 同事甲 的请求：向 Shui 要几张自己的照片",
			exampleRequest: "请发几张你自己的照片过来",
		});
		const spawned: string[] = [];
		const created = await createSupportRequest(
			dir,
			colleague,
			{ title: "向 Shui 要几张自己的照片", request: "请发几张你自己的照片过来" },
			new Date(),
			{
				spawnAuto: (itemId) => spawned.push(itemId),
				judge: async () => ({ needsApproval: true, category: "privacy", reason: "涉及照片" }),
				ruleJudge: async () => {
					throw new Error("exact match should not call the judge");
				},
			},
		);
		expect(created.status).toBe("running");
		expect(spawned).toEqual([created.item_id]);
	});

	it("reports an honest failure when a closed approval item has no result note", async () => {
		const dir = setup();
		addSupportColleague(dir, { name: "同事甲" });
		const colleague = loadSupportMcpConfig(dir).colleagues[0]!;
		const spawned: string[] = [];
		const created = await createSupportRequest(
			dir,
			colleague,
			{ title: "检查测试磁盘", request: "请检查测试机的磁盘占用" },
			new Date(),
			{ spawnAuto: (itemId) => spawned.push(itemId) },
		);
		expect(created.status).toBe("pending_approval");
		const service = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto: (itemId) => spawned.push(itemId) });
		try {
			await service.approve(created.item_id, new Date());
			await service.ack(created.item_id, { state: "done", actor: "desktop", now: new Date() });
		} finally {
			await service.close();
		}
		const status = await supportRequestStatus(dir, colleague.id, created.request_id);
		expect(status?.status).toBe("failed");
		expect(status?.message).not.toContain("已确认，继续执行");
	});
});
