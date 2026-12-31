/**
 * Activity overview: distinct-item counts, filters, verification summaries and the normalized
 * trace that the desktop renders as dispatch → execution → completion.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { getAutoLogPath } from "../src/extensions/assistant/auto.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import type { AssistantStore, EventRow } from "../src/extensions/assistant/store.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";
import { verifyLogPath } from "../src/extensions/assistant/verify.ts";

const NOW = new Date("2026-12-08T12:00:00+08:00");
const dirs: string[] = [];
const services: AssistantService[] = [];

afterEach(async () => {
	for (const service of services.splice(0)) await service.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function serviceFor(spawnAuto: (id: string) => void = () => {}): AssistantService {
	const dir = tempDir("ton-activity-");
	mkdirSync(join(dir, "assistant"), { recursive: true });
	writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify(defaultSettings()));
	const service = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto, agents: [] });
	services.push(service);
	return service;
}

function item(store: AssistantStore, key: string, payload: Record<string, unknown> = {}): string {
	const candidate: Candidate = {
		id: `c-${key}`,
		server: "ton-mail",
		stream: "mail",
		itemKey: `activity:${key}`,
		title: `事项 ${key}`,
		context: "",
		urgencyHint: "P1",
		observedAt: NOW.toISOString(),
		suggested: "none",
		payload: { observedAt: NOW.toISOString(), ...payload },
	};
	const row = store.insertItem(candidate, NOW);
	store.updateItem(row.id, { why: "测试", reported_at: NOW.toISOString() });
	store.setState(row.id, { to: "reported", now: NOW, actor: "system", reason: "test" });
	return row.id;
}

function event(
	store: AssistantStore,
	itemId: string,
	action: string,
	detail: Record<string, unknown> | undefined,
	at = NOW,
): EventRow {
	const id = store.event({ now: at, actor: "system", action, itemId, detail });
	const rows = store.eventsForItem(itemId);
	return rows.find((row) => row.id === id) ?? rows[rows.length - 1];
}

function autoLaunch(store: AssistantStore, itemId: string, at = NOW): EventRow {
	return event(store, itemId, "auto_handle", { kind: "agent", ok: true, result: "launched", message: "已派发" }, at);
}

describe("activity summary and filters", () => {
	it("counts distinct items, not retries", () => {
		const service = serviceFor();
		const id = item(service.store, "one");
		autoLaunch(service.store, id, new Date(NOW.getTime() - 60_000));
		autoLaunch(service.store, id, NOW);
		const activity = service.activity(NOW, 20) as {
			summary_24h: { agent: { total: number; attempts: number; ok: number; failed: number } };
			entries: unknown[];
		};
		expect(activity.summary_24h.agent.total).toBe(1);
		expect(activity.summary_24h.agent.attempts).toBe(2);
		expect(activity.summary_24h.agent.ok).toBe(1);
		expect(activity.entries).toHaveLength(2);
	});

	it("finds a work entry by exact item id through the activity query", () => {
		const service = serviceFor();
		const id = item(service.store, "focusable");
		autoLaunch(service.store, id);
		const found = service.activity(NOW, 20, undefined, id) as {
			entries: { item: { id: string } | null }[];
		};
		expect(found.entries).toHaveLength(1);
		expect(found.entries[0]?.item?.id).toBe(id);
	});

	it("keeps skipped drafts out of totals and failures", () => {
		const service = serviceFor();
		const ok = item(service.store, "draft-ok");
		event(service.store, ok, "auto_handle", {
			kind: "draft",
			ok: true,
			observed: NOW.toISOString(),
			result: "draft",
			message: "草稿已生成",
			text: "好的",
		});
		for (let i = 0; i < 8; i += 1) {
			const skipped = item(service.store, `skip-${i}`);
			event(service.store, skipped, "auto_handle", {
				kind: "draft",
				ok: true,
				observed: NOW.toISOString(),
				result: "skipped",
				message: "上下文不足",
				skip_reason: "context_too_short",
			});
		}
		const activity = service.activity(NOW, 50) as {
			summary_24h: { draft: { total: number; ok: number; failed: number; skipped: number; attempts: number } };
		};
		expect(activity.summary_24h.draft).toEqual({ total: 1, ok: 1, failed: 0, skipped: 8, attempts: 9 });
	});

	it("filters by kind, trigger and time window", () => {
		const service = serviceFor();
		const auto = item(service.store, "auto");
		autoLaunch(service.store, auto);
		const manual = item(service.store, "manual");
		event(service.store, manual, "act_open_zentao", { result: "launched", message: "手动打开" });
		const old = item(service.store, "old");
		autoLaunch(service.store, old, new Date(NOW.getTime() - 48 * 3_600_000));

		const manualOnly = service.activity(NOW, 20, undefined, undefined, {
			kind: "agent",
			trigger: "manual",
		}) as { entries: { trigger: string }[] };
		expect(manualOnly.entries).toHaveLength(1);
		expect(manualOnly.entries[0].trigger).toBe("manual");

		const recent = service.activity(NOW, 20, undefined, undefined, { hours: 24 }) as {
			entries: { item: { id: string } | null }[];
		};
		expect(recent.entries.some((entry) => entry.item?.id === old)).toBe(false);
		expect(recent.entries.some((entry) => entry.item?.id === auto)).toBe(true);
	});

	it("attaches the verification verdict to the entry", () => {
		const service = serviceFor();
		const id = item(service.store, "verify");
		autoLaunch(service.store, id);
		event(service.store, id, "agent_note", { status: "done", message: "已修复", evidence: "commit abc123" });
		event(service.store, id, "agent_verified", { verdict: "done", reason: "测试通过" });
		const activity = service.activity(NOW, 20) as {
			entries: { verification: { verdict: string; reason: string } | null; notes: { evidence: string }[] }[];
		};
		expect(activity.entries[0].verification?.verdict).toBe("done");
		expect(activity.entries[0].notes[0].evidence).toBe("commit abc123");
	});
});

describe("trace work records", () => {
	it("splits attempts, keeps answers/beats/verification, and reads log tails", () => {
		const service = serviceFor();
		const id = item(service.store, "trace");
		const first = autoLaunch(service.store, id, new Date(NOW.getTime() - 30 * 60_000));
		event(service.store, id, "agent_note", { status: "progress", message: "已定位问题" });
		event(service.store, id, "agent_beat", undefined);
		event(service.store, id, "answer", { text: "用 main 分支" });
		event(service.store, id, "agent_note", { status: "done", message: "已修复", evidence: "npm test" });
		event(service.store, id, "agent_verified", { verdict: "done", reason: "测试通过" });
		autoLaunch(service.store, id, NOW);
		event(service.store, id, "agent_note", { status: "failed", message: "第二次失败" });

		const logPath = getAutoLogPath(service.agentDir, id);
		mkdirSync(join(service.agentDir, "assistant", "auto"), { recursive: true });
		writeFileSync(logPath, ["line1", "line2", "line3"].join("\n"));

		const trace = service.trace(id, { tail: 2 }) as {
			work: {
				attempts: {
					event_id: number;
					notes: { status: string }[];
					answers: { text: string }[];
					beats: { count: number };
					verification: { verdict: string } | null;
				}[];
				logs: {
					auto: { exists: boolean; lines: number; text: string };
					verify: { exists: boolean; path: string };
				};
			};
		};
		expect(trace.work.attempts).toHaveLength(2);
		const firstAttempt = trace.work.attempts.find((attempt) => attempt.event_id === first.id);
		expect(firstAttempt?.notes.map((note) => note.status)).toEqual(["progress", "done"]);
		expect(firstAttempt?.answers[0].text).toBe("用 main 分支");
		expect(firstAttempt?.beats.count).toBe(1);
		expect(firstAttempt?.verification?.verdict).toBe("done");
		expect(trace.work.attempts[1].notes[0].status).toBe("failed");
		expect(trace.work.logs.auto.exists).toBe(true);
		expect(trace.work.logs.auto.lines).toBe(2);
		expect(trace.work.logs.auto.text).toContain("line3");
		expect(trace.work.logs.verify.exists).toBe(false);
		expect(trace.work.logs.verify.path).toBe(verifyLogPath(service.agentDir, id));
	});

	it("reruns a generic agent item through the detached runner", async () => {
		const started: string[] = [];
		const service = serviceFor((id) => started.push(id));
		const id = item(service.store, "rerun", {
			origin: "github-actions",
			repo: "toninfo/ton",
			workflow: "CI",
			branch: "main",
			sha: "abc1234",
		});
		service.store.updateItem(id, { auto_kind: "agent" });
		autoLaunch(service.store, id);
		event(service.store, id, "agent_note", { status: "failed", message: "失败" });
		const result = (await service.retry(id, NOW)) as { ok: boolean; result: string };
		expect(result.ok).toBe(true);
		expect(result.result).toBe("launched");
		expect(started).toEqual([id]);
		const anchors = service.store.eventsForItem(id).filter((row) => row.action === "auto_handle");
		expect(anchors.at(-1)?.detail).toContain("用户手动重新运行");
		expect(service.store.getItem(id)?.state).toBe("working");
	});

	it("hides rerun for a deleted item and explains why", async () => {
		const service = serviceFor();
		const id = item(service.store, "deleted-rerun", {
			origin: "github-actions",
			repo: "x/y",
			workflow: "CI",
			branch: "main",
		});
		service.store.updateItem(id, { auto_kind: "agent" });
		autoLaunch(service.store, id);
		service.store.setState(id, { to: "deleted", now: NOW, actor: "system", reason: "test" });
		const activity = service.activity(NOW, 20) as { entries: unknown[] };
		expect(activity.entries).toHaveLength(0);
		await expect(service.retry(id, NOW)).rejects.toThrow("已删除");
	});

	it("hides the activity cards when the item is deleted", () => {
		const service = serviceFor();
		const id = item(service.store, "delete-activity", { origin: "github-actions" });
		autoLaunch(service.store, id, new Date(NOW.getTime() - 10 * 60_000));
		expect((service.activity(NOW, 20) as { entries: unknown[] }).entries.length).toBeGreaterThan(0);
		service.deleteItems([id], NOW, "user");
		const after = service.activity(NOW, 20) as {
			entries: { item: { id: string } | null }[];
			summary_24h: { agent: { total: number } };
		};
		expect(after.entries.some((entry) => entry.item?.id === id)).toBe(false);
		expect(after.summary_24h.agent.total).toBe(0);
		// Raw events stay available for the trace.
		expect(service.store.eventsForItem(id).some((event) => event.action === "auto_handle")).toBe(true);
	});

	it("refuses to rerun a draft item", async () => {
		const service = serviceFor();
		const id = item(service.store, "rerun-draft", {
			reply: { text: "周五的家长会你能来吗？" },
			observedAt: NOW.toISOString(),
		});
		service.store.updateItem(id, { auto_kind: "draft" });
		await expect(service.retry(id, NOW)).rejects.toThrow("不是编码代理任务");
	});

	it("records a one-shot approval and re-dispatches the item", async () => {
		const started: string[] = [];
		const service = serviceFor((id) => started.push(id));
		const id = item(service.store, "approval", { origin: "github-actions" });
		service.store.updateItem(id, { auto_kind: "agent" });
		autoLaunch(service.store, id);
		service.note(
			id,
			{
				status: "waiting_user",
				message: "需要删除远端备份",
				evidence: "ssh root@host rm /data/bak",
				approval: true,
			},
			NOW,
		);
		expect(service.store.getItem(id)?.needs_approval).toBe(1);
		const result = (await service.approve(id, NOW)) as { ok: boolean };
		expect(result.ok).toBe(true);
		expect(service.store.getItem(id)?.needs_approval).toBe(0);
		expect(started).toEqual([id]);
		const approval = service.store
			.eventsForItem(id)
			.filter((event) => event.action === "approval")
			.at(-1);
		expect(approval?.detail).toContain("需要删除远端备份");
	});

	it("marks a waiting_user question and clears it on answer", async () => {
		const service = serviceFor();
		const id = item(service.store, "question", { origin: "github-actions" });
		service.store.updateItem(id, { auto_kind: "agent" });
		expect(() => service.note(id, { status: "waiting_user", message: "x" }, NOW)).toThrow(/写清楚/);
		service.note(id, { status: "waiting_user", message: "用哪个分支？" }, NOW);
		expect(service.store.getItem(id)?.needs_answer).toBe(1);
		await service.answer(id, "用 main 分支", NOW);
		expect(service.store.getItem(id)?.needs_answer).toBe(0);
	});

	it("rejects a pending approval without re-dispatching", async () => {
		const started: string[] = [];
		const service = serviceFor((id) => started.push(id));
		const id = item(service.store, "reject-approval", { origin: "github-actions" });
		service.store.updateItem(id, { auto_kind: "agent" });
		autoLaunch(service.store, id);
		service.note(id, { status: "waiting_user", message: "需要发邮件", approval: true }, NOW);
		await service.reject(id, "先不要发", NOW);
		expect(service.store.getItem(id)?.needs_approval).toBe(0);
		expect(started).toEqual([]);
		expect(service.store.eventsForItem(id).some((event) => event.action === "approval_rejected")).toBe(true);
	});

	it("returns the recent notification history for a flow", () => {
		const service = serviceFor();
		const id = item(service.store, "flow-history");
		for (let i = 0; i < 3; i += 1) {
			service.store.insertItem(
				{
					id: `n-${i}`,
					server: "ton",
					stream: "notify",
					itemKey: `flow:${id}:${i}`,
					title: `消息 ${i + 1}`,
					context: "通知",
					urgencyHint: "P3",
					observedAt: NOW.toISOString(),
					suggested: "none",
					payload: {
						ref: id,
						body: `正文 ${i + 1}`,
						kind: i === 0 ? "progress" : "approval",
						flow_title: "流程标题",
					},
				},
				new Date(NOW.getTime() + i * 1000),
			);
		}
		const flow = service.flow(id, 10) as {
			flow_title: string;
			entries: { title: string; kind: string }[];
		};
		expect(flow.flow_title).toBe("事项 flow-history");
		expect(flow.entries.map((entry) => entry.title)).toEqual(["消息 1", "消息 2", "消息 3"]);
		expect(flow.entries.at(-1)?.kind).toBe("approval");
	});

	it("omits logs unless a tail is requested", () => {
		const service = serviceFor();
		const id = item(service.store, "nostail");
		autoLaunch(service.store, id);
		const trace = service.trace(id) as { work: { logs?: unknown } };
		expect(trace.work.logs).toBeUndefined();
	});
});
