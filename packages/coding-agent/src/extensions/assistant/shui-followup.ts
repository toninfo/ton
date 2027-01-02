/**
 * Deferred-promise follow-through for Shui: when she tells the user she will report back later,
 * schedule a one-shot check that verifies the outcome and posts the result through chat notice.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { createJob } from "../schedule/service.ts";
import { ScheduleStore } from "../schedule/store.ts";
import type { Job } from "../schedule/types.ts";
import { getAssistantDir } from "./paths.ts";
import { formatLocal, oneShotCron, uniqueName } from "./shui-schedule-tools.ts";

export const DEFAULT_FOLLOWUP_MINUTES = 30;
export const MAX_FOLLOWUP_MINUTES = 24 * 60;
export const MAX_FOLLOWUP_ATTEMPTS = 2;
const MAX_PROMPT_CONTEXT_CHARS = 6000;

const USER_TEXT_HEADER = "对方当时说的：";
const PROMISE_TEXT_HEADER = "Shui 当时的回复/承诺：";
const CONTEXT_HEADER = "背景：";
const FOLLOWUP_TARGET_HEADER = "要核实并向对方汇报的事：";
const RECENT_HEADER = "安排回访时的最近对话（供理解上下文）：";
const RULES_HEADER = "执行要求：";
const PROMPT_HEADERS = new Set([
	USER_TEXT_HEADER,
	PROMISE_TEXT_HEADER,
	CONTEXT_HEADER,
	FOLLOWUP_TARGET_HEADER,
	RECENT_HEADER,
	RULES_HEADER,
]);

const FUTURE_MARKER =
	/(?:等|待)[^。！？!?\n]{0,60}?(?:完|好|结束|完成|回来|到位|出结果|跑完|回去|下课|下班|忙完|以后|之后|后)|(?:稍后|稍候|过会儿?|待会儿?|等会儿?|一会儿|回头|晚点|过后|之后|明天|今晚|下午|晚上|完成后|结束后|跑完后|完事后|搞定后|有结果|出结果)/;
const REPORT_TO_YOU =
	/(?:报|告诉|通知|回|回复|答复|发|同步|汇报|说|讲)(?:一声|一句|一下|个信|消息|结果|情况)?(?:给)?你|(?:跟|给|向)你(?:说|讲|报|发|同步|汇报)/;
const REPORT_PROGRESS =
	/(?:再|就|会|我)[^。！？!?\n]{0,6}?(?:报|同步|汇报|通知|告诉)(?:结果|进展|情况|消息|一声|一句|结论)/;
const NEGATED_REPORT =
	/(?:不|别|不用|不会|不需要|无须|无需|不必)[^。！？!?\n]{0,6}?(?:报|告诉|通知|回你|发你|同步|告知)/;

export interface FollowupContextMessage {
	author: string;
	text: string;
	at?: string;
	kind?: string;
}

/** Return the sentence where Shui promised to report back later, if any. */
export function detectDeferredPromise(text: string): string | undefined {
	const sentences = text
		.replace(/\s*\n+\s*/g, " ")
		.split(/(?<=[。！？!?])/)
		.map((sentence) => sentence.trim())
		.filter(Boolean);
	for (const sentence of sentences) {
		if (/[？?]\s*$/.test(sentence)) continue;
		if (NEGATED_REPORT.test(sentence)) continue;
		if (FUTURE_MARKER.test(sentence) && (REPORT_TO_YOU.test(sentence) || REPORT_PROGRESS.test(sentence))) {
			return sentence.slice(0, 300);
		}
	}
	return undefined;
}

function formatRecentMessages(messages: readonly FollowupContextMessage[] | undefined): string {
	if (!messages?.length) return "（无）";
	return messages
		.slice(-10)
		.map((message) => {
			const who = message.author === "user" ? "对方" : "Shui";
			const when = message.at ? `${message.at.slice(0, 16)} ` : "";
			const text = message.text.replace(/\s+/g, " ").trim().slice(0, 400);
			return `${when}${who}：${text}`;
		})
		.join("\n");
}

function clipBlock(value: string | undefined, maxChars: number): string {
	const text = (value ?? "").trim();
	return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

export function buildPromiseFollowupPrompt(input: {
	what: string;
	context?: string;
	userText?: string;
	promiseText?: string;
	recent?: readonly FollowupContextMessage[];
	recentBlock?: string;
	attempt?: number;
}): string {
	const attempt = Math.min(MAX_FOLLOWUP_ATTEMPTS, Math.max(1, Math.round(input.attempt ?? 1)));
	const finalAttempt = attempt >= MAX_FOLLOWUP_ATTEMPTS;
	const context = clipBlock(input.context, MAX_PROMPT_CONTEXT_CHARS);
	const recentBlock = input.recentBlock?.trim() || formatRecentMessages(input.recent);
	const sections = [
		`【一次性回访 · 第 ${attempt} 次（最多 ${MAX_FOLLOWUP_ATTEMPTS} 次）】这是 Shui（Ton 助理）之前答应对方会回头核实并汇报的事，现在到时间了。请实际核实后直接向对方汇报，不要把承诺只留在记忆里。`,
		"",
		USER_TEXT_HEADER,
		clipBlock(input.userText, 1200) || "（见最近对话）",
		"",
		PROMISE_TEXT_HEADER,
		clipBlock(input.promiseText, 1200) || clipBlock(input.what, 1200),
		"",
		...(context ? [CONTEXT_HEADER, context, ""] : []),
		FOLLOWUP_TARGET_HEADER,
		clipBlock(input.what, 1200),
		"",
		RECENT_HEADER,
		recentBlock,
		"",
		RULES_HEADER,
		"1. 先看现在的对话最新消息（可运行 `ton assistant chat --json --limit 12`），如果对方已经明确说不用管/已取消，或结果已经在对话里汇报过，就不要重复发消息，直接结束。",
		"2. 用可用工具或只读命令实际核实现状（例如 Jenkins MCP 查构建/队列状态、读文件、查服务、查 ton 知识库）。查不到就如实说明卡点和已知信息，不要猜。",
		"3. 核实后运行 `ton assistant chat notice --text '<简短自然的中文汇报>'` 把结果发到对话里；不要提这条回访提示，不要发邮件或外部消息。",
		...(finalAttempt
			? [
					`4. 这是最后一次自动回访（最多 ${MAX_FOLLOWUP_ATTEMPTS} 次）。如果还没完成：只简短汇报当前进展和卡点，不要安排新的回访或定时任务，之后不再自动追。`,
				]
			: [
					`4. 如果还没完成但仍在推进：先汇报当前进展和预计时间，再运行下面的命令安排第 ${attempt + 1} 次（也是最后一次）回访，把最新进展写进 --note：`,
					`   ton assistant followup next --after-minutes <15–60> --note '<最新进展>'`,
					`   （不要用 \`ton schedule add\` 另建回访任务；系统最多回访 ${MAX_FOLLOWUP_ATTEMPTS} 次，第 ${attempt + 1} 次后不再自动追；如果第 ${attempt + 1} 次仍没有新进展就只简短告诉对方还没结果。）`,
				]),
		"5. 如果已经完成或确认无需再跟：汇报结果或直接结束，不再安排回访。",
		"6. 一次性任务运行后会自动关闭，不需要手动 disable。",
	];
	return sections.join("\n");
}

export interface ParsedPromiseFollowupPrompt {
	attempt: number;
	what: string;
	userText: string;
	promiseText: string;
	context: string;
	recentBlock: string;
}

function splitPromptBlocks(prompt: string): Map<string, string> {
	const blocks = new Map<string, string[]>();
	let current: string | undefined;
	for (const line of prompt.split("\n")) {
		const trimmed = line.trim();
		if (PROMPT_HEADERS.has(trimmed)) {
			current = trimmed;
			blocks.set(current, []);
			continue;
		}
		if (current) blocks.get(current)!.push(line);
	}
	const parsed = new Map<string, string>();
	for (const [key, lines] of blocks) parsed.set(key, lines.join("\n").trim());
	return parsed;
}

/** Extract attempt and fields from a prompt produced by buildPromiseFollowupPrompt. */
export function parseFollowupPrompt(prompt: string): ParsedPromiseFollowupPrompt | undefined {
	const attemptMatch = /【一次性回访 · 第\s*(\d+)\s*次/.exec(prompt);
	if (!attemptMatch) return undefined;
	const attempt = Math.min(MAX_FOLLOWUP_ATTEMPTS, Math.max(1, Number(attemptMatch[1])));
	const blocks = splitPromptBlocks(prompt);
	return {
		attempt,
		what: blocks.get(FOLLOWUP_TARGET_HEADER) ?? "",
		userText: blocks.get(USER_TEXT_HEADER) ?? "",
		promiseText: blocks.get(PROMISE_TEXT_HEADER) ?? "",
		context: blocks.get(CONTEXT_HEADER) ?? "",
		recentBlock: blocks.get(RECENT_HEADER) ?? "",
	};
}

function slugOf(value: string): string {
	const clean = value
		.replace(/[\r\n"`\\。！？!?，,；;：:]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return clean.slice(0, 24) || "承诺";
}

function normalizePromiseText(value: string): string {
	return value
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[。！!？?；;，,]+$/u, "");
}

/** The `要核实并向对方汇报的事：` block of a follow-up prompt, normalized; undefined if absent. */
function followupTargetOf(prompt: string): string | undefined {
	const index = prompt.indexOf(FOLLOWUP_TARGET_HEADER);
	if (index === -1) return undefined;
	const rest = prompt.slice(index + FOLLOWUP_TARGET_HEADER.length);
	const end = rest.search(/\n\s*\n/);
	return normalizePromiseText(end === -1 ? rest : rest.slice(0, end)) || undefined;
}

/** Reuse a still-pending follow-up for the same promise/check instead of stacking duplicates. */
function findPendingFollowup(store: ScheduleStore, what: string, excludeJobId?: string): Job | undefined {
	const needle = normalizePromiseText(clipBlock(what, 1200));
	if (!needle) return undefined;
	for (const job of store.listJobs()) {
		if (
			(excludeJobId !== undefined && job.id === excludeJobId) ||
			!job.enabled ||
			!job.oneShot ||
			job.kind !== "prompt" ||
			job.executor !== "ton" ||
			!job.name.startsWith("回访-") ||
			job.lastRunAt !== null
		) {
			continue;
		}
		if (followupTargetOf(job.prompt) === needle) return job;
	}
	return undefined;
}

function appendFollowupJournal(agentDir: string, record: Record<string, unknown>): void {
	try {
		const dir = getAssistantDir(agentDir);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		appendFileSync(join(dir, "promise-followups.jsonl"), `${JSON.stringify({ schema: 1, ...record })}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
	} catch {
		// 观察日志失败不影响回访安排
	}
}

export interface SchedulePromiseFollowupInput {
	now: Date;
	cwd: string;
	what: string;
	context?: string;
	userText?: string;
	promiseText?: string;
	recent?: readonly FollowupContextMessage[];
	recentBlock?: string;
	at?: Date;
	afterMinutes?: number;
	attempt?: number;
	trigger: "tool" | "auto" | "next";
	/** Follow-up job this one continues (set by `ton assistant followup next`). */
	parentJobId?: string;
	/** Never dedupe against this job: it is the follow-up currently calling next. */
	excludeJobId?: string;
}

export interface ScheduledPromiseFollowup {
	job: Job;
	target: Date;
	/** True when a still-pending follow-up for the same promise was reused instead of creating a new one. */
	deduped: boolean;
}

export function schedulePromiseFollowup(
	agentDir: string,
	input: SchedulePromiseFollowupInput,
): ScheduledPromiseFollowup {
	const what = input.what.trim();
	if (!what) throw new Error("what 不能为空");
	const attempt = input.attempt ?? 1;
	if (!Number.isInteger(attempt) || attempt < 1 || attempt > MAX_FOLLOWUP_ATTEMPTS) {
		throw new Error(`回访次数必须在 1–${MAX_FOLLOWUP_ATTEMPTS} 之间`);
	}
	const target = input.at
		? new Date(input.at.getTime())
		: new Date(input.now.getTime() + resolvedMinutes(input.afterMinutes) * 60_000);
	const { cron, target: rounded } = oneShotCron(target, input.now);
	const store = ScheduleStore.open(agentDir);
	try {
		const pending = findPendingFollowup(store, what, input.excludeJobId);
		if (pending) {
			const pendingTarget = new Date(pending.nextRunAt);
			appendFollowupJournal(agentDir, {
				at: input.now.toISOString(),
				trigger: input.trigger,
				deduped: true,
				job_id: pending.id,
				name: pending.name,
				next_run_at: pending.nextRunAt,
				attempt: parseFollowupPrompt(pending.prompt)?.attempt ?? attempt,
				promise: clipBlock(input.promiseText, 300),
				what: clipBlock(what, 300),
				...(input.parentJobId ? { parent_job_id: input.parentJobId } : {}),
			});
			return { job: pending, target: pendingTarget, deduped: true };
		}
		const name = uniqueName(store, `回访-${slugOf(what)}`);
		const prompt = buildPromiseFollowupPrompt({
			what,
			context: input.context,
			userText: input.userText,
			promiseText: input.promiseText,
			recent: input.recent,
			recentBlock: input.recentBlock,
			attempt,
		});
		const job = createJob(
			store,
			{
				name,
				kind: "prompt",
				cron,
				prompt,
				cwd: input.cwd,
				executor: "ton",
				approve: false,
				timeoutSeconds: 600,
				catchUpMinutes: 180,
				enabled: true,
				oneShot: true,
			},
			input.now,
		);
		appendFollowupJournal(agentDir, {
			at: input.now.toISOString(),
			trigger: input.trigger,
			job_id: job.id,
			name: job.name,
			next_run_at: job.nextRunAt,
			attempt,
			promise: clipBlock(input.promiseText, 300),
			what: clipBlock(what, 300),
			...(input.parentJobId ? { parent_job_id: input.parentJobId } : {}),
		});
		return { job, target: rounded, deduped: false };
	} finally {
		store.close();
	}
}

export interface NextPromiseFollowupInput {
	now: Date;
	/** The running follow-up job; defaults to TON_SCHEDULE_JOB_ID from the schedule runner. */
	jobId?: string;
	afterMinutes?: number;
	at?: Date;
	note?: string;
}

export type NextPromiseFollowupResult =
	| { ok: true; attempt: number; job: Job; target: Date; deduped: boolean }
	| { ok: false; reason: "max-attempts"; attempt: number; jobId: string; name: string };

/**
 * Deterministically schedule the next follow-up attempt for the job currently running.
 * The cap (MAX_FOLLOWUP_ATTEMPTS) lives in code, not only in the prompt.
 */
export function nextPromiseFollowup(agentDir: string, input: NextPromiseFollowupInput): NextPromiseFollowupResult {
	const jobId = (input.jobId ?? process.env.TON_SCHEDULE_JOB_ID ?? "").trim();
	if (!jobId) throw new Error("缺少回访任务 ID（--job 或 TON_SCHEDULE_JOB_ID）");
	const store = ScheduleStore.open(agentDir);
	let job: Job | undefined;
	try {
		job = store.getJob(jobId);
	} finally {
		store.close();
	}
	if (!job) throw new Error(`找不到定时任务：${jobId}`);
	if (job.kind !== "prompt" || !job.oneShot || job.executor !== "ton" || !job.name.startsWith("回访-")) {
		throw new Error(`不是回访任务：${job.name}`);
	}
	const parsed = parseFollowupPrompt(job.prompt);
	if (!parsed) throw new Error(`无法识别回访提示词：${job.name}`);
	if (parsed.attempt >= MAX_FOLLOWUP_ATTEMPTS) {
		appendFollowupJournal(agentDir, {
			at: input.now.toISOString(),
			trigger: "next",
			capped: true,
			job_id: job.id,
			name: job.name,
			attempt: parsed.attempt,
			what: clipBlock(parsed.what, 300),
		});
		return { ok: false, reason: "max-attempts", attempt: parsed.attempt, jobId: job.id, name: job.name };
	}
	const what = parsed.what || job.name.replace(/^回访-/, "");
	const note = clipBlock(input.note, 1200);
	// Keep the latest progress ahead of the carried-over context so the 6000-char clip never drops it.
	const context = [note ? `上次回访时记录的最新进展：\n${note}` : "", parsed.context].filter(Boolean).join("\n\n");
	const result = schedulePromiseFollowup(agentDir, {
		now: input.now,
		cwd: job.cwd,
		what,
		...(context ? { context } : {}),
		...(parsed.userText ? { userText: parsed.userText } : {}),
		...(parsed.promiseText ? { promiseText: parsed.promiseText } : {}),
		...(parsed.recentBlock ? { recentBlock: parsed.recentBlock } : {}),
		...(input.at ? { at: input.at } : {}),
		...(input.afterMinutes !== undefined ? { afterMinutes: input.afterMinutes } : {}),
		attempt: parsed.attempt + 1,
		trigger: "next",
		parentJobId: job.id,
		excludeJobId: job.id,
	});
	return { ok: true, attempt: parsed.attempt + 1, job: result.job, target: result.target, deduped: result.deduped };
}

function resolvedMinutes(value: number | undefined): number {
	const raw = value === undefined ? DEFAULT_FOLLOWUP_MINUTES : Number(value);
	if (!Number.isFinite(raw)) throw new Error("after_minutes 不是有效数字");
	const minutes = Math.round(raw);
	if (minutes < 1) throw new Error("after_minutes 至少为 1 分钟");
	return Math.min(MAX_FOLLOWUP_MINUTES, minutes);
}

export interface ShuiFollowupToolOptions {
	now?: Date;
	cwd?: string;
}

export function createShuiFollowupTool(agentDir: string, options: ShuiFollowupToolOptions = {}): ToolDefinition {
	const cwd = options.cwd ?? homedir();
	return defineTool({
		name: "shui_followup",
		label: "安排回访",
		description:
			"答应对方稍后/等完成/有结果再汇报时使用：安排一次性回访，到点实际核实并直接把结果发到对话（ton assistant chat notice）。" +
			"what 写清到时核实并向对方汇报什么；知道大概时间就传 at（ISO 时间）或 after_minutes（默认 30 分钟）。不要只在口头上说「我再报你」。",
		parameters: Type.Object({
			what: Type.String({
				description: "到时要核实并向对方汇报的具体事项（例如「ZWSJXT #316 和 ZWSJXT_T 是否构建完成」）",
			}),
			context: Type.Optional(Type.String({ description: "当时答应对方的背景/原话；可省略" })),
			at: Type.Optional(
				Type.String({ description: "一次性核实时间（ISO 8601，带时区或本地时间）；与 after_minutes 二选一" }),
			),
			after_minutes: Type.Optional(
				Type.Number({
					description: `多久之后核实（1–${MAX_FOLLOWUP_MINUTES} 分钟，默认 ${DEFAULT_FOLLOWUP_MINUTES}）`,
				}),
			),
		}),
		execute: async (_toolCallId, params) => {
			const now = options.now ?? new Date();
			const what = typeof params.what === "string" ? params.what.trim() : "";
			if (!what) {
				return { content: [{ type: "text" as const, text: "what 不能为空。" }], details: {} };
			}
			const rawAt = typeof params.at === "string" ? params.at.trim() : "";
			const hasAfter = params.after_minutes !== undefined && params.after_minutes !== null;
			if (rawAt && hasAfter) {
				return {
					content: [{ type: "text" as const, text: "at 和 after_minutes 只能提供一个。" }],
					details: {} as Record<string, unknown>,
				};
			}
			let at: Date | undefined;
			if (rawAt) {
				at = new Date(rawAt);
				if (!Number.isFinite(at.getTime())) {
					return {
						content: [{ type: "text" as const, text: `时间无效：${rawAt}` }],
						details: {} as Record<string, unknown>,
					};
				}
			}
			try {
				const result = schedulePromiseFollowup(agentDir, {
					now,
					cwd,
					what,
					context: typeof params.context === "string" ? params.context : undefined,
					promiseText: what,
					...(at ? { at } : {}),
					...(hasAfter ? { afterMinutes: Number(params.after_minutes) } : {}),
					trigger: "tool",
				});
				return {
					content: [
						{
							type: "text" as const,
							text: result.deduped
								? `已有待执行的回访「${result.job.name}」：${formatLocal(result.target)} 核实后直接向你汇报（未重复安排）。`
								: `已安排回访「${result.job.name}」：${formatLocal(result.target)} 核实后直接向你汇报。`,
						},
					],
					details: {
						id: result.job.id,
						name: result.job.name,
						next_run_at: result.job.nextRunAt,
						deduped: result.deduped,
					} as Record<string, unknown>,
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `安排回访失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {} as Record<string, unknown>,
				};
			}
		},
	});
}

export interface MaybeFollowupInput {
	now: Date;
	cwd: string;
	userText: string;
	replyText: string;
	toolsUsed?: readonly string[];
	recent?: readonly FollowupContextMessage[];
}

/** Safety net: if Shui promised to report back without scheduling anything, schedule the check. */
export function maybeSchedulePromiseFollowup(
	agentDir: string,
	input: MaybeFollowupInput,
): { scheduled: boolean; job?: Job; reason?: string } {
	if (input.toolsUsed?.some((name) => name === "shui_followup" || name === "shui_schedule_task")) {
		return { scheduled: false, reason: "already-scheduled" };
	}
	const promise = detectDeferredPromise(input.replyText);
	if (!promise) return { scheduled: false, reason: "no-promise" };
	try {
		const { job, deduped } = schedulePromiseFollowup(agentDir, {
			now: input.now,
			cwd: input.cwd,
			what: promise,
			promiseText: promise,
			userText: input.userText,
			recent: input.recent,
			trigger: "auto",
		});
		if (deduped) return { scheduled: false, job, reason: "duplicate-pending" };
		return { scheduled: true, job };
	} catch (error) {
		appendFollowupJournal(agentDir, {
			at: input.now.toISOString(),
			trigger: "auto",
			error: error instanceof Error ? error.message : String(error),
			promise: clipBlock(promise, 300),
		});
		return { scheduled: false, reason: error instanceof Error ? error.message : String(error) };
	}
}
