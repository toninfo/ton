/** Let Shui schedule one-shot reminders or recurring tasks through ton's schedule store. */

import { homedir } from "node:os";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { nextCronOccurrence, parseCron } from "../schedule/cron.ts";
import { createJob } from "../schedule/service.ts";
import { ScheduleStore } from "../schedule/store.ts";
import { ulid } from "../time.ts";

export interface ShuiScheduleToolOptions {
	now?: Date;
	cwd?: string;
}

export function uniqueName(store: ScheduleStore, base: string): string {
	const clean = base
		.replace(/[\r\n"`\\]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 60);
	const root = clean || `Shui提醒-${ulid().slice(-8)}`;
	if (!store.getJob(root)) return root;
	for (let index = 2; index < 1000; index += 1) {
		const candidate = `${root}-${index}`;
		if (!store.getJob(candidate)) return candidate;
	}
	return `${root}-${Date.now()}`;
}

export function oneShotCron(at: Date, now: Date): { cron: string; target: Date } {
	const target = new Date(at.getTime());
	target.setSeconds(0, 0);
	if (!Number.isFinite(target.getTime())) throw new Error("at 不是有效的时间");
	if (target.getTime() <= now.getTime()) throw new Error("at 必须是未来的时间");
	const cron = `${target.getMinutes()} ${target.getHours()} ${target.getDate()} ${target.getMonth() + 1} *`;
	const next = nextCronOccurrence(cron, now);
	if (
		next.getFullYear() !== target.getFullYear() ||
		next.getMonth() !== target.getMonth() ||
		next.getDate() !== target.getDate() ||
		next.getHours() !== target.getHours() ||
		next.getMinutes() !== target.getMinutes()
	) {
		throw new Error("一次性 at 时间需在一年内，避免 cron 提前触发；更远请改用 cron");
	}
	return { cron, target };
}

export function createShuiScheduleTool(agentDir: string, options: ShuiScheduleToolOptions = {}): ToolDefinition {
	const cwd = options.cwd ?? homedir();
	return defineTool({
		name: "shui_schedule_task",
		label: "安排定时任务",
		description:
			"安排未来的提醒/任务：用户说「X 点提醒我」「明天帮我查…」「每天/每周…」时使用。" +
			"用 at 传一次性本地时间 ISO 8601（如 2026-12-29T09:00:00+08:00），或用 cron 传五段 cron 表达式。",
		parameters: Type.Object({
			prompt: Type.String({
				description: "到时间后交给 ton 执行的具体任务/提醒内容，写清楚要做什么、对谁说什么或查什么",
			}),
			title: Type.Optional(Type.String({ description: "简短标题；默认自动生成" })),
			at: Type.Optional(Type.String({ description: "一次性触发时间（ISO 8601，带时区或本地时间）" })),
			cron: Type.Optional(Type.String({ description: "周期触发：五段 cron（分 时 日 月 周）" })),
		}),
		execute: async (_toolCallId, params) => {
			const now = options.now ?? new Date();
			const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
			const at = typeof params.at === "string" ? params.at.trim() : "";
			const cronInput = typeof params.cron === "string" ? params.cron.trim() : "";
			if (!prompt) {
				return { content: [{ type: "text" as const, text: "prompt 不能为空。" }], details: {} };
			}
			if (Boolean(at) === Boolean(cronInput)) {
				return {
					content: [{ type: "text" as const, text: "at 和 cron 必须且只能提供一个。" }],
					details: {} as Record<string, unknown>,
				};
			}
			let cron = cronInput;
			let target: Date | undefined;
			let oneShot = false;
			try {
				if (at) {
					target = new Date(at);
					const parsed = oneShotCron(target, now);
					cron = parsed.cron;
					target = parsed.target;
					oneShot = true;
				} else {
					parseCron(cron);
				}
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `时间无效：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {} as Record<string, unknown>,
				};
			}
			const store = ScheduleStore.open(agentDir);
			try {
				const name = uniqueName(store, typeof params.title === "string" ? params.title : "");
				const finalPrompt = oneShot
					? `【一次性任务】完成后请运行 \`ton schedule disable "${name}"\` 关闭本任务，避免以后重复触发。\n\n${prompt}`
					: prompt;
				const job = createJob(
					store,
					{
						name,
						kind: "prompt",
						cron,
						prompt: finalPrompt,
						cwd,
						executor: "auto",
						approve: false,
						timeoutSeconds: 600,
						catchUpMinutes: oneShot ? 180 : 60,
						enabled: true,
						oneShot,
					},
					now,
				);
				const next = formatLocal(target ?? new Date(job.nextRunAt));
				return {
					content: [
						{
							type: "text" as const,
							text: `已安排定时任务「${job.name}」：${oneShot ? `一次性 ${next}` : `周期 cron=${job.cron}`}（下次 ${next}）`,
						},
					],
					details: {
						id: job.id,
						name: job.name,
						cron: job.cron,
						next_run_at: job.nextRunAt,
						one_shot: oneShot,
					} as Record<string, unknown>,
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `安排定时任务失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {} as Record<string, unknown>,
				};
			} finally {
				store.close();
			}
		},
	});
}

export function formatLocal(date: Date): string {
	if (!Number.isFinite(date.getTime())) return String(date);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
