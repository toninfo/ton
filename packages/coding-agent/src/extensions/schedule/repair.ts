/**
 * Repair pass for a failed schedule run. A failure first goes to a ton prompt with tools; it
 * diagnoses the job, fixes environment/script/config problems, and verifies. Only when it cannot
 * fix the problem or needs the user (SMS, password, external account) does it notify.
 */

import { formatLocalIso } from "../time.ts";
import type { ScheduleStore } from "./store.ts";
import type { Job, Run } from "./types.ts";

export const REPAIR_MAX_PER_JOB_PER_DAY = 3;
const REPAIR_STALE_MS = 2 * 60 * 60_000;

export interface RepairClaim {
	runId: number;
	job: Job;
	run: Run;
	prompt: string;
}

export class RepairSkip extends Error {}

function dailyKey(jobId: string, now: Date): string {
	return `repair-count:${jobId}:${formatLocalIso(now).slice(0, 10)}`;
}

/** Claim a run for repair; throws RepairSkip when it is not repairable or the budget is used up. */
export function claimRepair(store: ScheduleStore, runId: number, now: Date): RepairClaim {
	const run = store.getRun(runId);
	if (!run) throw new RepairSkip(`no such run: ${runId}`);
	if (!["failed", "timeout", "error"].includes(run.status)) {
		throw new RepairSkip(`run ${runId} is ${run.status}, not a failure`);
	}
	const job = store.getJob(run.jobId);
	if (!job) throw new RepairSkip(`schedule was deleted: ${run.jobId}`);
	const marker = store.getMeta(`repair:${runId}`);
	if (marker?.startsWith("ok") || marker?.startsWith("failed")) {
		throw new RepairSkip(`run ${runId} already repaired (${marker})`);
	}
	if (marker?.startsWith("running:")) {
		const started = Date.parse(marker.slice("running:".length));
		if (Number.isFinite(started) && now.getTime() - started < REPAIR_STALE_MS) {
			throw new RepairSkip(`run ${runId} repair is already running`);
		}
	}
	const key = dailyKey(job.id, now);
	const used = Number(store.getMeta(key) ?? "0") || 0;
	if (used >= REPAIR_MAX_PER_JOB_PER_DAY) {
		throw new RepairSkip(`repair budget for ${job.name} used up today`);
	}
	store.setMeta(`repair:${runId}`, `running:${formatLocalIso(now)}`);
	store.setMeta(key, String(used + 1));
	return { runId, job, run, prompt: repairPrompt(job, run) };
}

export function finishRepair(store: ScheduleStore, runId: number, status: "ok" | "failed", error?: string): void {
	store.setMeta(`repair:${runId}`, status === "ok" ? "ok" : `failed:${error ?? "unknown"}`.slice(0, 200));
}

export function repairPrompt(job: Job, run: Run): string {
	const parts = [
		`你在修复 ton 的定时任务「${job.name}」（job ${job.id}，run #${run.id}）。`,
		"",
		`类型：${job.kind === "gated" ? "脚本前置" : "直发 prompt"}`,
		`cron：${job.cron}`,
		`工作目录：${job.cwd}`,
		`本次运行：${run.status}${run.error ? ` · ${run.error}` : ""}`,
	];
	if (job.script) parts.push(`前置脚本：${job.script} ${job.scriptArgs.join(" ")}`.trim());
	if (run.logPath) parts.push(`日志：${run.logPath}`);
	if (run.outputTail) parts.push("", "最近输出：", run.outputTail.slice(-4000));
	if (run.errorTail) parts.push("", "最近错误：", run.errorTail.slice(-4000));
	parts.push(
		"",
		"要求：",
		"1. 先读日志和任务配置定位根因。",
		"2. 能自己修的（依赖缺失、解释器/PATH、脚本或配置写错、权限、cwd、命令参数）直接修，只改与这个任务相关的文件。",
		"3. 修完用 `ton schedule run " + job.id + "` 或直接执行脚本验证；不要把任务改成永久停用。",
		`4. 需要用户本人处理（短信验证码、密码、账号风控、外部系统）或修不好时，用 ton assistant notify 推送说明：`,
		`   ton assistant notify --title "定时任务修复失败：${job.name}" --body "<根因和需要用户做什么>" --urgency P2 --key schedule-repair-${run.id} --source schedule --ref ${job.id}`,
		"5. 修好并验证通过后结束即可（runner 会发一条完成通知）；需要用户处理时才自己发失败提醒，日志里写清改了什么。",
	);
	return parts.join("\n");
}
