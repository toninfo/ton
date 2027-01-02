import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { chatHistory, postChatQuestion } from "../src/extensions/assistant/chat.ts";
import { runAssistantCommand } from "../src/extensions/assistant/cli.ts";
import {
	buildDailyBrief,
	createShuiDailyBriefTool,
	defaultBriefPeriod,
	localDateKey,
	scheduledBriefPeriod,
} from "../src/extensions/assistant/daily-brief.ts";
import { getSettingsPath } from "../src/extensions/assistant/paths.ts";
import { defaultSettings, loadSettings } from "../src/extensions/assistant/settings.ts";
import { buildShuiAgentSystemPrompt } from "../src/extensions/assistant/shui-prompt.ts";
import { classifyShuiToolCall } from "../src/extensions/assistant/shui-tool-policy.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { EXIT_SKIPPED, runTick, setPause } from "../src/extensions/assistant/tick.ts";
import type { Candidate, SourceSnapshot } from "../src/extensions/assistant/types.ts";
import { MemoryService } from "../src/extensions/memory/service.ts";
import { createJob } from "../src/extensions/schedule/service.ts";
import { ScheduleStore } from "../src/extensions/schedule/store.ts";

beforeAll(() => {
	process.env.TZ = "Asia/Shanghai";
});

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setupAgent(briefing: Partial<{ enabled: boolean; morning: string; evening: string }> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-daily-brief-"));
	mkdirSync(join(dir, "assistant"), { recursive: true });
	const settings = {
		...defaultSettings(),
		quietHours: { start: "00:00", end: "00:00" },
		minGapMinutes: 0,
		briefing: { enabled: true, morning: "08:30", evening: "21:00", ...briefing },
	};
	writeFileSync(getSettingsPath(dir), JSON.stringify(settings, null, 2));
	dirs.push(dir);
	return dir;
}

function memoryAt(agentDir: string, at: Date): MemoryService {
	return new MemoryService({ agentDir, now: () => Math.floor(at.getTime() / 1000) });
}

function candidate(key: string, title: string, now: Date, urgencyHint: Candidate["urgencyHint"] = "P2"): Candidate {
	return {
		id: `c-${key}`,
		server: "demo",
		stream: "chat",
		itemKey: key,
		title,
		context: title,
		urgencyHint,
		observedAt: now.toISOString(),
		suggested: "none",
		payload: {},
	};
}

function tickAt(agentDir: string, now: Date): ReturnType<typeof runTick> {
	const store = AssistantStore.open(agentDir);
	const settings = loadSettings(agentDir).settings;
	const snapshots: SourceSnapshot[] = [];
	return runTick({
		agentDir,
		store,
		settings,
		now,
		trigger: "test",
		probe: async () => [],
		snapshots,
		mockTriage: "accept_all",
	}).finally(() => {
		store.close();
	});
}

describe("assistant daily brief", () => {
	it("opens brief windows at the configured local times and caps them at midnight", () => {
		const briefing = { enabled: true, morning: "08:30", evening: "21:00" };
		const at = (hour: number, minute: number) => new Date(2027, 0, 2, hour, minute, 0);
		expect(scheduledBriefPeriod(briefing, at(8, 29))).toBeUndefined();
		expect(scheduledBriefPeriod(briefing, at(8, 30))).toBe("morning");
		expect(scheduledBriefPeriod(briefing, at(12, 29))).toBe("morning");
		expect(scheduledBriefPeriod(briefing, at(12, 30))).toBeUndefined();
		expect(scheduledBriefPeriod(briefing, at(20, 59))).toBeUndefined();
		expect(scheduledBriefPeriod(briefing, at(21, 0))).toBe("evening");
		expect(scheduledBriefPeriod(briefing, at(23, 59))).toBe("evening");
		expect(scheduledBriefPeriod({ ...briefing, enabled: false }, at(9, 0))).toBeUndefined();
		expect(defaultBriefPeriod(at(9, 0))).toBe("morning");
		expect(defaultBriefPeriod(at(21, 0))).toBe("evening");
	});

	it("builds a morning brief from due tasks, open questions, awaiting items and follow-ups", async () => {
		const dir = setupAgent();
		const now = new Date(2027, 0, 2, 9, 0, 0);
		const memory = memoryAt(dir, new Date(2027, 0, 2, 8, 0, 0));
		await memory.prepare();
		await memory.addTask({ title: "交季度报告", due: "2027-01-01", priority: "P1" });
		await memory.addTask({ title: "验证首次备份", due: "2027-01-02 18:00", priority: "P2" });
		await memory.addTask({ title: "下周续证书", due: "2027-01-09", priority: "P1" });
		await memory.addTask({ title: "等张工回合同", direction: "owes_me", peer: "张工" });
		await memory.write({ title: "群里随口一句", kind: "todo", due: "2027-01-02", writer: "judge" });
		const doneTask = await memory.addTask({ title: "修好 CI", due: "2027-01-02 10:00" });
		await memoryAt(dir, new Date(2027, 0, 2, 12, 0, 0)).close(doneTask.item.id, "done", "流水线已通过");

		const store = AssistantStore.open(dir);
		try {
			const approval = store.insertItem(candidate("approval", "清理临时文件", now, "P1"), now);
			store.updateItem(approval.id, { needs_approval: 1 });
			store.setState(approval.id, { to: "reported", now, actor: "system", reason: "test" });
			const questionItem = store.insertItem(candidate("answer", "确认发布窗口", now), now);
			store.updateItem(questionItem.id, { needs_answer: 1 });
			store.setState(questionItem.id, { to: "reported", now, actor: "system", reason: "test" });
			await postChatQuestion(dir, {
				itemId: approval.id,
				itemTitle: approval.title,
				text: "要允许我执行清理吗？",
				now,
				approval: true,
			});
		} finally {
			store.close();
		}

		const schedule = ScheduleStore.open(dir);
		try {
			createJob(
				schedule,
				{ name: "回访-检查构建", kind: "prompt", cron: "0 15 * * *", prompt: "检查构建", cwd: dir },
				now,
			);
		} finally {
			schedule.close();
		}

		const morning = await buildDailyBrief(dir, { period: "morning", now });
		expect(morning.counts).toMatchObject({ due: 2, overdue: 1, attention: 2, awaiting: 2, done: 0 });
		expect(morning.text).toContain("早上好，这是今天的简报（1 月 2 日 周六）。");
		expect(morning.text).toContain("**今天到期 / 已逾期（2）**");
		expect(morning.text).toContain("- 交季度报告（已逾期 · P1 · 昨天 23:59）");
		expect(morning.text).toContain("- 验证首次备份（今天到期 · P2 · 今天 18:00）");
		expect(morning.text).not.toContain("下周续证书");
		expect(morning.text).not.toContain("群里随口一句");
		expect(morning.text).toContain("**等你拍板 / 回答（2）**");
		expect(morning.text).toContain("- 需确认：要允许我执行清理吗？（清理临时文件）");
		expect(morning.text).toContain("- 待回答：确认发布窗口（P2）");
		expect(morning.text).toContain("**待回执 / 今天回访（2）**");
		expect(morning.text).toContain("- 等对方：等张工回合同（张工 · 已等 1 小时）");
		expect(morning.text).toContain("- 回访：回访-检查构建 · 15:00");
		expect(morning.text).not.toContain("修好 CI");

		const evening = await buildDailyBrief(dir, { period: "evening", now: new Date(2027, 0, 2, 21, 5, 0) });
		expect(evening.counts.done).toBe(1);
		expect(evening.text).toContain("今天的收尾（1 月 2 日 周六）：");
		expect(evening.text).toContain("**今天完成（1）**");
		expect(evening.text).toContain("- 修好 CI：流水线已通过");
		expect(evening.text).toContain("**到期还没收尾（2）**");
		expect(evening.text).toContain("- 交季度报告（已逾期 · P1 · 昨天 23:59）");
	});

	it("delivers one scheduled brief per window per local day from the tick pipeline", async () => {
		const dir = setupAgent();
		const memory = memoryAt(dir, new Date(2027, 0, 2, 8, 0, 0));
		await memory.prepare();
		await memory.addTask({ title: "验证首次备份", due: "2027-01-02 18:00", priority: "P2" });

		await tickAt(dir, new Date(2027, 0, 2, 8, 15, 0));
		expect(chatHistory(dir).messages).toHaveLength(0);

		await tickAt(dir, new Date(2027, 0, 2, 8, 35, 0));
		const first = chatHistory(dir).messages;
		expect(first).toHaveLength(1);
		expect(first[0]?.author).toBe("shui");
		expect(first[0]?.text).toContain("早上好，这是今天的简报（1 月 2 日 周六）。");
		expect(first[0]?.text).toContain("验证首次备份");

		await tickAt(dir, new Date(2027, 0, 2, 9, 30, 0));
		expect(chatHistory(dir).messages).toHaveLength(1);

		await tickAt(dir, new Date(2027, 0, 2, 21, 5, 0));
		const afterEvening = chatHistory(dir).messages;
		expect(afterEvening).toHaveLength(2);
		expect(afterEvening[1]?.text).toContain("今天的收尾（1 月 2 日 周六）：");
		expect(afterEvening[1]?.text).toContain("到期还没收尾");

		await tickAt(dir, new Date(2027, 0, 2, 21, 30, 0));
		expect(chatHistory(dir).messages).toHaveLength(2);

		// Next local day opens a fresh window: the cursor is per date, not a one-off.
		await tickAt(dir, new Date(2027, 0, 3, 8, 35, 0));
		expect(chatHistory(dir).messages).toHaveLength(3);
	});

	it("does not brief while briefing is disabled or the tick is paused", async () => {
		const disabledDir = setupAgent({ enabled: false });
		const memory = memoryAt(disabledDir, new Date(2027, 0, 2, 8, 0, 0));
		await memory.prepare();
		await memory.addTask({ title: "禁用时不该出现", due: "2027-01-02 18:00" });
		await tickAt(disabledDir, new Date(2027, 0, 2, 9, 0, 0));
		expect(chatHistory(disabledDir).messages).toHaveLength(0);

		const pausedDir = setupAgent();
		const pausedMemory = memoryAt(pausedDir, new Date(2027, 0, 2, 8, 0, 0));
		await pausedMemory.prepare();
		await pausedMemory.addTask({ title: "暂停时不该出现", due: "2027-01-02 18:00" });
		const pauseStore = AssistantStore.open(pausedDir);
		try {
			setPause(pauseStore, new Date(2027, 0, 2, 10, 0, 0), new Date(2027, 0, 2, 8, 0, 0));
		} finally {
			pauseStore.close();
		}
		const output = await tickAt(pausedDir, new Date(2027, 0, 2, 9, 0, 0));
		expect(output.exit_code).toBe(EXIT_SKIPPED);
		expect(chatHistory(pausedDir).messages).toHaveLength(0);
	});

	it("previews and sends through the CLI without duplicating the scheduled brief", async () => {
		const dir = setupAgent();
		const memory = memoryAt(dir, new Date(2027, 0, 2, 8, 0, 0));
		await memory.prepare();
		await memory.addTask({ title: "验证首次备份", due: "2027-01-02 18:00", priority: "P2" });

		const lines: string[] = [];
		const errors: string[] = [];
		const options = {
			cwd: dir,
			agentDir: dir,
			log: (line: string) => lines.push(line),
			error: (line: string) => errors.push(line),
		};
		const nowIso = new Date(2027, 0, 2, 8, 15, 0).toISOString();
		expect(await runAssistantCommand(["brief", "morning", "--now", nowIso, "--json"], options)).toBe(0);
		const preview = JSON.parse(lines.pop() ?? "{}") as {
			ok: boolean;
			sent: boolean;
			brief: { period: string; date: string; text: string };
		};
		expect(preview).toMatchObject({ ok: true, sent: false });
		expect(preview.brief.period).toBe("morning");
		expect(preview.brief.date).toBe("2027-01-02");
		expect(preview.brief.text).toContain("验证首次备份");
		expect(chatHistory(dir).messages).toHaveLength(0);
		expect(errors).toEqual([]);

		expect(await runAssistantCommand(["brief", "morning", "--now", nowIso, "--send", "--json"], options)).toBe(0);
		const sent = JSON.parse(lines.pop() ?? "{}") as { sent: boolean; message_id: string };
		expect(sent.sent).toBe(true);
		expect(sent.message_id).toBeTruthy();
		expect(chatHistory(dir).messages).toHaveLength(1);

		// Manual send marked the date, so the scheduled 08:30 tick stays quiet.
		await tickAt(dir, new Date(2027, 0, 2, 8, 35, 0));
		expect(chatHistory(dir).messages).toHaveLength(1);

		expect(await runAssistantCommand(["brief", "noon", "--json"], options)).toBe(1);
		expect(errors.join("\n")).toContain("unknown brief period");
	});

	it("exposes a read-only Shui tool and mentions it in the chat prompt", async () => {
		const dir = setupAgent();
		const now = new Date(2027, 0, 2, 9, 0, 0);
		const memory = memoryAt(dir, now);
		await memory.prepare();
		await memory.addTask({ title: "交季度报告", due: "2027-01-01", priority: "P1" });

		expect(classifyShuiToolCall("shui_daily_brief", {}).safe).toBe(true);
		const tool = createShuiDailyBriefTool(dir, { now });
		const result = await tool.execute("t", { period: "morning" } as never, undefined, undefined, {} as never);
		const text = JSON.stringify(result);
		expect(text).toContain("交季度报告");
		expect(text).toContain("已逾期");
		expect(chatHistory(dir).messages).toHaveLength(0);

		const prompt = buildShuiAgentSystemPrompt({ agentDir: dir, now });
		expect(prompt).toContain("shui_daily_brief");
		expect(prompt).toContain("今天有什么要看的");
	});

	it("reports a quiet day without inventing items", async () => {
		const dir = setupAgent();
		const now = new Date(2027, 0, 2, 9, 0, 0);
		const morning = await buildDailyBrief(dir, { period: "morning", now });
		expect(morning.counts).toEqual({ due: 0, overdue: 0, attention: 0, awaiting: 0, done: 0 });
		expect(morning.text).toContain("没有到期的任务，也没有等你拍板、回答或待回执的事");
		expect(localDateKey(now)).toBe("2027-01-02");
	});
});
