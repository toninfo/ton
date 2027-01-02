import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedAgent } from "../src/extensions/assistant/agents.ts";
import { chatHistory, sendChatMessage } from "../src/extensions/assistant/chat.ts";
import { runAssistantCommand } from "../src/extensions/assistant/cli.ts";
import {
	buildPromiseFollowupPrompt,
	createShuiFollowupTool,
	detectDeferredPromise,
	MAX_FOLLOWUP_ATTEMPTS,
	maybeSchedulePromiseFollowup,
	nextPromiseFollowup,
	parseFollowupPrompt,
	schedulePromiseFollowup,
} from "../src/extensions/assistant/shui-followup.ts";
import { buildShuiAgentSystemPrompt } from "../src/extensions/assistant/shui-prompt.ts";
import { classifyShuiToolCall } from "../src/extensions/assistant/shui-tool-policy.ts";
import { createShuiDelegateTool } from "../src/extensions/assistant/shui-work-agent.ts";
import { createJob } from "../src/extensions/schedule/service.ts";
import { ScheduleStore } from "../src/extensions/schedule/store.ts";
import type { Job } from "../src/extensions/schedule/types.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-promise-followup-"));
	dirs.push(dir);
	return dir;
}
function listJobs(dir: string): Job[] {
	const store = ScheduleStore.open(dir);
	try {
		return store.listJobs();
	} finally {
		store.close();
	}
}

describe("deferred promise follow-through", () => {
	it("detects deferred report promises but ignores casual replies and negations", () => {
		expect(
			detectDeferredPromise(
				"好，JDZS_TEM #15 先放着。剩下 ZWSJXT #316 正在跑，等它和 ZWSJXT_T 跑完，我再报你一句。",
			),
		).toBe("剩下 ZWSJXT #316 正在跑，等它和 ZWSJXT_T 跑完，我再报你一句。");
		expect(detectDeferredPromise("稍后把结果发你")).toBe("稍后把结果发你");
		expect(detectDeferredPromise("完成后我会通知你")).toBe("完成后我会通知你");
		expect(detectDeferredPromise("我待会儿告诉你")).toBe("我待会儿告诉你");
		expect(detectDeferredPromise("修复提交已经推上去了；等它们出队后我再报结果。")).toBe(
			"修复提交已经推上去了；等它们出队后我再报结果。",
		);
		expect(detectDeferredPromise("明天跟你说结果")).toBe("明天跟你说结果");
		expect(detectDeferredPromise("等它跑完，\n我再报你一句。")).toBe("等它跑完， 我再报你一句。");
		expect(detectDeferredPromise("在呢，怎么了？")).toBeUndefined();
		expect(detectDeferredPromise("查好了。")).toBeUndefined();
		expect(detectDeferredPromise("已经告诉你了。")).toBeUndefined();
		expect(detectDeferredPromise("我不会再报你了。")).toBeUndefined();
		expect(detectDeferredPromise("等会儿开会。")).toBeUndefined();
		expect(detectDeferredPromise("稍后把日志给你看？")).toBeUndefined();
	});

	it("creates a one-shot ton schedule that verifies and reports through chat notice", async () => {
		const dir = setup();
		const now = new Date(2026, 11, 31, 20, 0, 0);
		const tool = createShuiFollowupTool(dir, { now, cwd: dir });
		expect(classifyShuiToolCall("shui_followup", { what: "检查构建" }).safe).toBe(true);
		const result = await tool.execute(
			"t",
			{
				what: "ZWSJXT #316 和 ZWSJXT_T 是否构建完成",
				context: "亮哥说等两个构建跑完再报一句",
				after_minutes: 45,
			} as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(result)).toContain("已安排回访「回访-ZWSJXT #316");
		expect(JSON.stringify(result)).toContain("2026-12-31 20:45");
		const jobs = listJobs(dir);
		expect(jobs).toHaveLength(1);
		const job = jobs[0];
		expect(job?.name.startsWith("回访-ZWSJXT #316")).toBe(true);
		expect(job?.kind).toBe("prompt");
		expect(job?.executor).toBe("ton");
		expect(job?.oneShot).toBe(true);
		expect(job?.approve).toBe(false);
		expect(job?.timeoutSeconds).toBe(600);
		expect(job?.nextRunAt).toBe(new Date(2026, 11, 31, 20, 45, 0).toISOString());
		expect(job?.prompt).toContain("【一次性回访 · 第 1 次（最多 2 次）】");
		expect(job?.prompt).toContain("ZWSJXT #316 和 ZWSJXT_T 是否构建完成");
		expect(job?.prompt).toContain("亮哥说等两个构建跑完再报一句");
		expect(job?.prompt).toContain("ton assistant chat notice --text");
		expect(job?.prompt).toContain("ton assistant followup next --after-minutes");
		expect(job?.prompt).toContain("第 2 次");
		expect(job?.prompt).not.toContain('ton schedule add "回访-');
		const journalPath = join(dir, "assistant", "promise-followups.jsonl");
		expect(existsSync(journalPath)).toBe(true);
		const journal = JSON.parse(readFileSync(journalPath, "utf8").trim().split("\n").at(-1) ?? "{}");
		expect(journal).toMatchObject({ trigger: "tool", job_id: job?.id, name: job?.name, attempt: 1 });

		const defaulted = await tool.execute("t", { what: "查一下结果" } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(defaulted)).toContain("2026-12-31 20:30");
		const explicit = await tool.execute(
			"t",
			{ what: "晚上的检查", at: new Date(2026, 11, 31, 22, 5, 0).toISOString() } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(explicit)).toContain("2026-12-31 22:05");

		const empty = await tool.execute("t", { what: "  " } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(empty)).toContain("what 不能为空");
		const both = await tool.execute(
			"t",
			{ what: "x", at: new Date(2026, 11, 31, 22, 5, 0).toISOString(), after_minutes: 30 } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(both)).toContain("只能提供一个");
		const past = await tool.execute(
			"t",
			{ what: "x", at: new Date(2026, 11, 30, 22, 5, 0).toISOString() } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(past)).toContain("未来的时间");
	});

	it("auto-schedules a follow-up when Shui promises to report later without scheduling", async () => {
		const dir = setup();
		const now = new Date("2026-12-31T16:28:08.000Z");
		const result = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "👌，这个失败的先不管了",
			now,
			agentTurn: async () => ({
				reply: "好，JDZS_TEM #15 先放着。剩下 ZWSJXT #316 正在跑，等它和 ZWSJXT_T 跑完，我再报你一句。",
			}),
		});
		expect(result.reply.text).toContain("我再报你一句");
		const jobs = listJobs(dir);
		expect(jobs).toHaveLength(1);
		expect(jobs[0]?.name.startsWith("回访-")).toBe(true);
		expect(jobs[0]?.prompt).toContain("👌，这个失败的先不管了");
		expect(jobs[0]?.prompt).toContain("等它和 ZWSJXT_T 跑完，我再报你一句");
		expect(jobs[0]?.prompt).toContain("ZWSJXT #316");
		const journal = JSON.parse(
			readFileSync(join(dir, "assistant", "promise-followups.jsonl"), "utf8")
				.trim()
				.split("\n")
				.at(-1) ?? "{}",
		);
		expect(journal.trigger).toBe("auto");
	});

	it("does not duplicate when a schedule tool was used or no promise was made", async () => {
		const scheduledDir = setup();
		await sendChatMessage({
			agentDir: scheduledDir,
			cwd: scheduledDir,
			text: "等构建好了告诉我",
			now: new Date("2026-12-31T16:28:08.000Z"),
			agentTurn: async () => ({
				reply: "好的，等构建跑完我再报你一句。",
				tools: ["shui_followup"],
			}),
		});
		expect(listJobs(scheduledDir)).toEqual([]);

		const explicitScheduleDir = setup();
		await sendChatMessage({
			agentDir: explicitScheduleDir,
			cwd: explicitScheduleDir,
			text: "明天提醒我开会",
			now: new Date("2026-12-31T16:28:08.000Z"),
			agentTurn: async () => ({
				reply: "好，明天到点我会通知你。",
				tools: ["shui_schedule_task"],
			}),
		});
		expect(listJobs(explicitScheduleDir)).toEqual([]);

		const normalDir = setup();
		await sendChatMessage({
			agentDir: normalDir,
			cwd: normalDir,
			text: "都构建好了吗？",
			now: new Date("2026-12-31T16:28:08.000Z"),
			agentTurn: async () => ({ reply: "都好了：CWXZZS #21 和 ZWZNBG #404 都成功。" }),
		});
		expect(listJobs(normalDir)).toEqual([]);
		expect(chatHistory(normalDir).messages.map((message) => message.author)).toEqual(["user", "shui"]);
	});

	it("instructs the work Agent not to block on long external waits", async () => {
		const dir = setup();
		const agent: ResolvedAgent = {
			choice: "claude",
			id: "claude",
			label: "Claude Code",
			auto: false,
			info: { id: "claude", label: "Claude Code", binary: "claude", available: true },
		};
		let seenPrompt = "";
		const tool = createShuiDelegateTool(dir, {
			now: new Date(),
			cwd: dir,
			fullAuto: true,
			agentOverride: agent,
			spawnWorker: async (input) => {
				seenPrompt = input.prompt;
				return { pid: process.pid };
			},
		});
		await tool.execute("t", { task: "修复打包并重新触发构建" } as never, undefined, undefined, {} as never);
		expect(seenPrompt).toContain("不要挂起等待或循环轮询到超时");
		expect(seenPrompt).toContain("之后由主对话安排回访再查");
		expect(tool.description).toContain("shui_followup");
	});

	it("documents shui_followup in the chat prompt and accepts tool metadata", () => {
		const dir = setup();
		const prompt = buildShuiAgentSystemPrompt({ agentDir: dir, now: new Date("2026-12-31T16:28:08.000Z") });
		expect(prompt).toContain("shui_followup");
		expect(prompt).toContain("答应对方「稍后/等完成/有结果再报你」时");
		expect(prompt).toContain("不要只在口头上说「我再报你」");
		const followupPrompt = buildPromiseFollowupPrompt({
			what: "检查 X 是否完成",
			attempt: 2,
		});
		expect(followupPrompt).toContain("第 2 次");
		expect(followupPrompt).toContain("检查 X 是否完成");
		expect(followupPrompt).toContain("ton assistant chat --json --limit 12");
		// The last attempt must not invite yet another follow-up.
		expect(followupPrompt).toContain("这是最后一次自动回访");
		expect(followupPrompt).not.toContain("ton assistant followup next");
	});

	it("caps automatic follow-ups at two attempts and carries progress across them", async () => {
		const dir = setup();
		const now = new Date("2027-01-01T10:00:00.000Z");
		const first = schedulePromiseFollowup(dir, {
			now,
			cwd: dir,
			what: "ZWSJXT #316 和 ZWSJXT_T 是否构建完成",
			context: "亮哥要求跑完再报一句",
			userText: "构建好了告诉我",
			promiseText: "等它和 ZWSJXT_T 跑完，我再报你一句。",
			recent: [
				{ author: "user", text: "构建好了告诉我", at: now.toISOString() },
				{ author: "shui", text: "等它和 ZWSJXT_T 跑完，我再报你一句。", at: now.toISOString() },
			],
			trigger: "tool",
		});
		const parsed = parseFollowupPrompt(first.job.prompt);
		expect(parsed).toMatchObject({
			attempt: 1,
			what: "ZWSJXT #316 和 ZWSJXT_T 是否构建完成",
			userText: "构建好了告诉我",
			promiseText: "等它和 ZWSJXT_T 跑完，我再报你一句。",
			context: "亮哥要求跑完再报一句",
		});

		// The runner still has the first job enabled while it is executing; next must not dedupe
		// against itself and must create attempt 2.
		const second = nextPromiseFollowup(dir, {
			now: new Date(now.getTime() + 30 * 60_000),
			jobId: first.job.id,
			afterMinutes: 20,
			note: "316 排队中，ZWSJXT_T 还在跑",
		});
		expect(second.ok).toBe(true);
		if (!second.ok) throw new Error("expected attempt 2");
		expect(second.attempt).toBe(MAX_FOLLOWUP_ATTEMPTS);
		expect(second.job.id).not.toBe(first.job.id);
		expect(second.deduped).toBe(false);
		expect(second.job.prompt).toContain("【一次性回访 · 第 2 次（最多 2 次）】");
		expect(second.job.prompt).toContain("上次回访时记录的最新进展：");
		expect(second.job.prompt).toContain("316 排队中，ZWSJXT_T 还在跑");
		expect(second.job.prompt).toContain("亮哥要求跑完再报一句");
		expect(second.job.prompt).toContain("构建好了告诉我");
		expect(second.job.prompt).toContain("这是最后一次自动回访");
		expect(second.job.prompt).not.toContain("ton assistant followup next");
		expect(listJobs(dir)).toHaveLength(2);

		// A repeated next call from the same running job reuses the pending attempt 2.
		const again = nextPromiseFollowup(dir, {
			now: new Date(now.getTime() + 31 * 60_000),
			jobId: first.job.id,
		});
		expect(again.ok).toBe(true);
		if (!again.ok) throw new Error("expected deduped attempt 2");
		expect(again.deduped).toBe(true);
		expect(again.job.id).toBe(second.job.id);
		expect(listJobs(dir)).toHaveLength(2);

		// The production prompt omits --job: the runner-provided env var must resolve the job.
		const previousJobEnv = process.env.TON_SCHEDULE_JOB_ID;
		process.env.TON_SCHEDULE_JOB_ID = first.job.id;
		try {
			const viaEnv = nextPromiseFollowup(dir, { now: new Date(now.getTime() + 32 * 60_000) });
			expect(viaEnv.ok).toBe(true);
			if (!viaEnv.ok) throw new Error("expected env-driven dedupe");
			expect(viaEnv.job.id).toBe(second.job.id);
			expect(viaEnv.deduped).toBe(true);
		} finally {
			if (previousJobEnv === undefined) delete process.env.TON_SCHEDULE_JOB_ID;
			else process.env.TON_SCHEDULE_JOB_ID = previousJobEnv;
		}

		// Attempt 2 cannot schedule a third one.
		const capped = nextPromiseFollowup(dir, {
			now: new Date(now.getTime() + 60 * 60_000),
			jobId: second.job.id,
		});
		expect(capped).toEqual({
			ok: false,
			reason: "max-attempts",
			attempt: 2,
			jobId: second.job.id,
			name: second.job.name,
		});
		expect(listJobs(dir)).toHaveLength(2);
		const journal = readFileSync(join(dir, "assistant", "promise-followups.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(journal.some((entry) => entry.trigger === "next" && entry.parent_job_id === first.job.id)).toBe(true);
		expect(journal.at(-1)).toMatchObject({ trigger: "next", capped: true, job_id: second.job.id, attempt: 2 });

		// Non follow-up jobs and attempts beyond the cap are rejected.
		expect(() =>
			schedulePromiseFollowup(dir, {
				now,
				cwd: dir,
				what: "第三个回访",
				attempt: 3,
				trigger: "tool",
			}),
		).toThrow("回访次数");

		const store = ScheduleStore.open(dir);
		try {
			const plain = createJob(
				store,
				{ name: "普通任务", kind: "prompt", cron: "0 9 * * *", prompt: "普通提示", cwd: dir },
				now,
			);
			expect(() => nextPromiseFollowup(dir, { now, jobId: plain.id })).toThrow("不是回访任务");
		} finally {
			store.close();
		}

		// CLI surface: list shows the attempts and next refuses past the cap.
		const lines: string[] = [];
		const errors: string[] = [];
		const options = {
			cwd: dir,
			agentDir: dir,
			log: (line: string) => lines.push(line),
			error: (line: string) => errors.push(line),
		};
		expect(await runAssistantCommand(["followup", "list", "--json"], options)).toBe(0);
		const listed = JSON.parse(lines.pop() ?? "{}") as { followups: { attempt: number; name: string }[] };
		expect(listed.followups.map((entry) => entry.attempt)).toEqual([1, 2]);
		expect(
			await runAssistantCommand(
				["followup", "next", "--job", second.job.id, "--now", now.toISOString(), "--json"],
				options,
			),
		).toBe(0);
		const refused = JSON.parse(lines.pop() ?? "{}") as { ok: boolean; reason: string; attempt: number };
		expect(refused).toMatchObject({ ok: false, reason: "max-attempts", attempt: 2 });
		expect(errors).toEqual([]);

		// The fresh progress note survives even when the carried-over context fills the clip budget.
		const longJob = schedulePromiseFollowup(dir, {
			now,
			cwd: dir,
			what: "长背景承诺",
			context: "旧背景".repeat(700),
			trigger: "tool",
		});
		const longNext = nextPromiseFollowup(dir, {
			now: new Date(now.getTime() + 10 * 60_000),
			jobId: longJob.job.id,
			note: "最新进展必须保留",
		});
		expect(longNext.ok).toBe(true);
		if (!longNext.ok) throw new Error("expected long-context attempt 2");
		expect(longNext.job.prompt).toContain("最新进展必须保留");
	});

	it("reuses a pending follow-up for the same promise instead of stacking duplicates", async () => {
		const dir = setup();
		const now = new Date("2026-12-31T16:28:08.000Z");
		const first = maybeSchedulePromiseFollowup(dir, {
			now,
			cwd: dir,
			userText: "构建好了吗？",
			replyText: "等它们跑完我再报你。",
		});
		expect(first.scheduled).toBe(true);
		const second = maybeSchedulePromiseFollowup(dir, {
			now: new Date(now.getTime() + 5 * 60_000),
			cwd: dir,
			userText: "好了吗？",
			replyText: "等它们跑完我再报你。",
		});
		expect(second.scheduled).toBe(false);
		expect(second.reason).toBe("duplicate-pending");
		expect(second.job?.id).toBe(first.job?.id);
		expect(listJobs(dir)).toHaveLength(1);
		const journal = readFileSync(join(dir, "assistant", "promise-followups.jsonl"), "utf8")
			.trim()
			.split("\n");
		expect(JSON.parse(journal.at(-1) ?? "{}")).toMatchObject({ deduped: true, job_id: first.job?.id });

		const other = maybeSchedulePromiseFollowup(dir, {
			now,
			cwd: dir,
			userText: "另外那个呢",
			replyText: "部署的事我稍后告诉你。",
		});
		expect(other.scheduled).toBe(true);
		expect(listJobs(dir)).toHaveLength(2);

		// Once the pending follow-up ran (one-shot disabled), a fresh promise gets a new job.
		const store = ScheduleStore.open(dir);
		try {
			const job = store.getJob(first.job!.id)!;
			store.saveJob({ ...job, enabled: false, lastRunAt: now.toISOString(), lastStatus: "ok" });
		} finally {
			store.close();
		}
		const third = maybeSchedulePromiseFollowup(dir, {
			now: new Date(now.getTime() + 60 * 60_000),
			cwd: dir,
			userText: "好了吗？",
			replyText: "等它们跑完我再报你。",
		});
		expect(third.scheduled).toBe(true);
		expect(third.job?.id).not.toBe(first.job?.id);
	});

	it("does not reuse a pending follow-up just because a short word appears elsewhere in its prompt", () => {
		const dir = setup();
		const now = new Date("2026-12-31T16:28:08.000Z");
		const first = maybeSchedulePromiseFollowup(dir, {
			now,
			cwd: dir,
			userText: "构建好了吗？",
			replyText: "等它们跑完我再报你。",
		});
		expect(first.scheduled).toBe(true);
		const shortWhat = schedulePromiseFollowup(dir, {
			now,
			cwd: dir,
			what: "构建",
			promiseText: "构建",
			trigger: "tool",
		});
		expect(shortWhat.deduped).toBe(false);
		expect(shortWhat.job.id).not.toBe(first.job?.id);
		expect(listJobs(dir)).toHaveLength(2);
	});

	it("never throws from the safety-net helper on invalid contexts", () => {
		const dir = setup();
		const result = maybeSchedulePromiseFollowup(dir, {
			now: new Date("2026-12-31T16:28:08.000Z"),
			cwd: join(dir, "missing-cwd"),
			userText: "x",
			replyText: "等我跑完再报你",
		});
		expect(result.scheduled).toBe(false);
	});
});
