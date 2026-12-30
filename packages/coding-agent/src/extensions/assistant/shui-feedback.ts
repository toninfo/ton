/** Detect user corrections, coalesce them and run a debounced feedback micro-review worker. */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tonCommand } from "../../utils/ton-command.ts";
import { penalizeExperienceForFeedback } from "./experience.ts";
import { latestFeedbackStatuses, recordFeedbackStatus, updateFeedbackStatus } from "./feedback-status.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { acquireNamedLock, inspectNamedLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";
import { type MicroReviewChanges, runMicroReview } from "./self-review.ts";
import type { ShuiMaintenanceRunner } from "./shui-maintenance.ts";
import type { AssistantStore } from "./store.ts";

export { detectMeaningfulConversation, detectUserFeedback } from "./shui-feedback-detect.ts";

export const FEEDBACK_QUEUE_FILENAME = "feedback-queue.json";
export const FEEDBACK_FAILED_FILENAME = "feedback-failed.json";
export const DEFAULT_FEEDBACK_DEBOUNCE_MS = 15_000;
export const MAX_FEEDBACK_ATTEMPTS = 3;
export const FEEDBACK_RETRY_DELAYS_MS = [60_000, 300_000];
const MAX_QUEUE_ENTRIES = 30;
const MAX_FAILED_ENTRIES = 50;
const MAX_RETRY_SLEEP_SLICE_MS = 15_000;

export interface FeedbackQueueEntry {
	id: string;
	at: string;
	feedback: string;
	reply?: string;
	/** Nearby conversation context captured when the feedback was submitted. */
	context?: string;
	message_id?: string;
	kind?: "feedback" | "conversation";
	attempts?: number;
	last_attempt_at?: string;
	last_error?: string;
	next_attempt_at?: string;
}

export interface FailedFeedbackEntry extends FeedbackQueueEntry {
	failed_at: string;
	last_error?: string;
}

export function feedbackQueuePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), FEEDBACK_QUEUE_FILENAME);
}

export function failedFeedbackPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), FEEDBACK_FAILED_FILENAME);
}

export function loadFeedbackQueue(agentDir: string): FeedbackQueueEntry[] {
	const path = feedbackQueuePath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { entries?: unknown };
		if (!Array.isArray(raw.entries)) return [];
		return raw.entries
			.filter(
				(entry): entry is FeedbackQueueEntry =>
					typeof entry === "object" &&
					entry !== null &&
					typeof (entry as FeedbackQueueEntry).id === "string" &&
					typeof (entry as FeedbackQueueEntry).at === "string" &&
					typeof (entry as FeedbackQueueEntry).feedback === "string",
			)
			.map((entry) => {
				const parsed: FeedbackQueueEntry = {
					...entry,
					...(entry.kind === "conversation" ? { kind: "conversation" as const } : {}),
				};
				if (typeof entry.message_id === "string" && entry.message_id.trim()) {
					parsed.message_id = entry.message_id.trim();
				}
				if (typeof entry.context === "string" && entry.context.trim()) {
					parsed.context = entry.context.trim().slice(0, 1800);
				}
				if (typeof entry.attempts === "number" && Number.isFinite(entry.attempts)) {
					parsed.attempts = Math.max(0, Math.floor(entry.attempts));
				}
				if (typeof entry.last_attempt_at === "string" && entry.last_attempt_at) {
					parsed.last_attempt_at = entry.last_attempt_at;
				}
				if (typeof entry.last_error === "string" && entry.last_error) {
					parsed.last_error = entry.last_error;
				}
				if (typeof entry.next_attempt_at === "string" && entry.next_attempt_at) {
					parsed.next_attempt_at = entry.next_attempt_at;
				}
				return parsed;
			})
			.slice(-MAX_QUEUE_ENTRIES);
	} catch {
		return [];
	}
}

function saveFeedbackQueue(agentDir: string, entries: FeedbackQueueEntry[]): void {
	atomicWriteFile(
		feedbackQueuePath(agentDir),
		`${JSON.stringify({ schema: 1, entries: entries.slice(-MAX_QUEUE_ENTRIES) }, null, 2)}\n`,
	);
}

export function loadFailedFeedback(agentDir: string): FailedFeedbackEntry[] {
	const path = failedFeedbackPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { entries?: unknown };
		if (!Array.isArray(parsed.entries)) return [];
		return parsed.entries
			.filter(
				(entry): entry is FailedFeedbackEntry =>
					typeof entry === "object" &&
					entry !== null &&
					typeof (entry as FailedFeedbackEntry).id === "string" &&
					typeof (entry as FailedFeedbackEntry).at === "string" &&
					typeof (entry as FailedFeedbackEntry).feedback === "string",
			)
			.slice(-MAX_FAILED_ENTRIES);
	} catch {
		return [];
	}
}

function appendFailedFeedback(agentDir: string, entries: FailedFeedbackEntry[]): void {
	if (entries.length === 0) return;
	const existing = loadFailedFeedback(agentDir);
	const next = [...existing, ...entries].slice(-MAX_FAILED_ENTRIES);
	atomicWriteFile(failedFeedbackPath(agentDir), `${JSON.stringify({ schema: 1, entries: next }, null, 2)}\n`);
}

function removeFailedFeedback(agentDir: string, id: string): void {
	const existing = loadFailedFeedback(agentDir);
	const next = existing.filter((entry) => entry.id !== id);
	if (next.length === existing.length) return;
	atomicWriteFile(failedFeedbackPath(agentDir), `${JSON.stringify({ schema: 1, entries: next }, null, 2)}\n`);
}

function queueId(now: Date): string {
	return `fb_${now.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function enqueueReview(
	agentDir: string,
	feedback: string,
	reply: string,
	kind: "feedback" | "conversation",
	now: Date,
	replyId?: string,
	retry = false,
	context?: string,
): Promise<FeedbackQueueEntry | undefined> {
	const text = feedback.trim().slice(0, 1000);
	if (!text) return undefined;
	const lock = await acquireNamedLock(agentDir, "feedback-queue", { owner: "enqueue" }, 2000, 30_000);
	if (!lock) return undefined;
	const messageId = replyId?.trim();
	const entry: FeedbackQueueEntry = {
		id: queueId(now),
		at: now.toISOString(),
		feedback: text,
		...(reply.trim() ? { reply: reply.trim().slice(0, 1000) } : {}),
		...(context?.trim() ? { context: context.trim().slice(0, 1800) } : {}),
		...(messageId ? { message_id: messageId } : {}),
		...(kind === "conversation" ? { kind: "conversation" as const } : {}),
	};
	try {
		const entries = loadFeedbackQueue(agentDir);
		entries.push(entry);
		saveFeedbackQueue(agentDir, entries);
	} finally {
		lock.release();
	}
	if (kind === "feedback") {
		try {
			await recordFeedbackStatus(agentDir, {
				id: entry.id,
				...(messageId ? { messageId } : {}),
				at: entry.at,
				reason: text,
			});
		} catch {
			// Feedback status is an optional display layer.
		}
		if (!retry) {
			try {
				penalizeExperienceForFeedback(agentDir, text, now);
			} catch {
				// Experience adjustment is best effort.
			}
		}
	}
	spawnFeedbackWorker(agentDir);
	return entry;
}

/** Queue one correction and make sure a debounced worker is running. */
export async function enqueueFeedbackReview(
	agentDir: string,
	feedback: string,
	reply = "",
	now = new Date(),
	replyId?: string,
	options: { retry?: boolean; context?: string } = {},
): Promise<FeedbackQueueEntry | undefined> {
	return enqueueReview(agentDir, feedback, reply, "feedback", now, replyId, options.retry === true, options.context);
}

/** Requeue the latest failed feedback for a chat message without re-penalizing experience. */
export async function retryFailedFeedback(
	agentDir: string,
	messageId: string,
	now = new Date(),
): Promise<{ ok: boolean; entry?: FeedbackQueueEntry; error?: string }> {
	const id = messageId.trim();
	if (!id) return { ok: false, error: "缺少消息 id" };
	const record = latestFeedbackStatuses(agentDir).get(id);
	if (!record) return { ok: false, error: "这条消息没有反馈记录" };
	if (record.status !== "failed") return { ok: false, error: "反馈不需要重试" };
	const failed = loadFailedFeedback(agentDir);
	const match = failed.find((entry) => entry.id === record.id) ?? failed.find((entry) => entry.message_id === id);
	const feedback = (match?.feedback ?? record.reason).trim();
	if (!feedback) return { ok: false, error: "找不到原反馈内容" };
	const entry = await enqueueFeedbackReview(agentDir, feedback, match?.reply ?? "", now, id, {
		retry: true,
		...(match?.context ? { context: match.context } : {}),
	});
	if (!entry) return { ok: false, error: "未能写入反馈队列" };
	if (match) removeFailedFeedback(agentDir, match.id);
	return { ok: true, entry };
}

/** Queue a meaningful conversation for a lightweight post-conversation review. */
export async function enqueueConversationReview(
	agentDir: string,
	userText: string,
	reply = "",
	now = new Date(),
): Promise<FeedbackQueueEntry | undefined> {
	return enqueueReview(agentDir, userText, reply, "conversation", now);
}

/** Spawn the detached debounced worker; a named lock guarantees only one worker drains at a time. */
export function spawnFeedbackWorker(agentDir: string): void {
	if (process.env.VITEST) return;
	if (inspectNamedLock(agentDir, "feedback-worker", 10 * 60_000)) return;
	const [command, ...prefix] = tonCommand();
	const child = spawn(command, [...prefix, "assistant", "self", "micro-review", "--drain"], {
		cwd: agentDir,
		stdio: "ignore",
		detached: process.platform !== "win32",
		windowsHide: true,
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.on("error", () => {});
	child.unref();
}

/** Backwards-compatible helper: now queues instead of spawning one process per message. */
export function spawnDetachedMicroReview(agentDir: string, feedback: string, reply = ""): void {
	void enqueueFeedbackReview(agentDir, feedback, reply).catch(() => {});
}

export interface FeedbackDrainResult {
	processed: number;
	runs: number;
	errors: string[];
	failed: number;
	requeued: number;
	abandoned: number;
}

export interface FeedbackDrainOptions {
	agentDir: string;
	store: AssistantStore;
	debounceMs?: number;
	maxRounds?: number;
	timeoutMs?: number;
	agentTurn?: ShuiMaintenanceRunner;
	now?: () => Date;
	sleep?: (ms: number) => Promise<void>;
	retryDelaysMs?: number[];
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function summarizeFeedbackChanges(changes?: MicroReviewChanges): string {
	if (!changes) return "没有需要调整";
	const parts: string[] = [];
	if (changes.self_fields?.length) parts.push(`调整了${changes.self_fields.join("、")}`);
	else if (changes.self) parts.push("调整了自我");
	if (changes.memory > 0) parts.push(`记下 ${changes.memory} 条记忆`);
	if (changes.experience > 0) parts.push("更新了经验");
	if (changes.episodes > 0) parts.push(`记下 ${changes.episodes} 条共同经历`);
	if (changes.notes > 0) parts.push(`记下 ${changes.notes} 条笔记`);
	if (changes.lessons > 0) parts.push(`记下 ${changes.lessons} 条经验`);
	return parts.join("、") || "没有需要调整";
}

function combinedFeedback(entries: readonly FeedbackQueueEntry[]): {
	feedback: string;
	reply: string;
	context: string;
} {
	if (entries.length === 1) {
		const only = entries[0];
		return { feedback: only?.feedback ?? "", reply: only?.reply ?? "", context: only?.context ?? "" };
	}
	const feedback = entries
		.map((entry, index) => `${index + 1}. ${entry.feedback}`)
		.join("\n")
		.slice(0, 1800);
	const reply = entries
		.filter((entry) => entry.reply)
		.map((entry, index) => `${index + 1}. ${entry.reply}`)
		.join("\n")
		.slice(0, 1800);
	const context = entries
		.filter((entry) => entry.context)
		.map((entry, index) => `${index + 1}. ${entry.context}`)
		.join("\n")
		.slice(0, 1800);
	return { feedback, reply, context };
}

function entryDue(entry: FeedbackQueueEntry, nowMs: number): boolean {
	if (!entry.next_attempt_at) return true;
	const at = Date.parse(entry.next_attempt_at);
	return !Number.isFinite(at) || at <= nowMs;
}

async function requeueFeedback(agentDir: string, entries: FeedbackQueueEntry[]): Promise<boolean> {
	if (entries.length === 0) return true;
	const lock = await acquireNamedLock(agentDir, "feedback-queue", { owner: "retry" }, 5000, 30_000);
	if (!lock) return false;
	try {
		const current = loadFeedbackQueue(agentDir);
		const merged = [...entries, ...current].sort((a, b) => a.at.localeCompare(b.at));
		saveFeedbackQueue(agentDir, merged);
		return true;
	} finally {
		lock.release();
	}
}

/**
 * Drain queued feedback after a quiet window. Corrections arriving within the debounce window
 * coalesce into one micro-review; failed reviews requeue with backoff and are archived after the
 * attempts cap instead of being lost.
 */
export async function drainFeedbackQueue(options: FeedbackDrainOptions): Promise<FeedbackDrainResult> {
	const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_FEEDBACK_DEBOUNCE_MS);
	const maxRounds = Math.max(1, options.maxRounds ?? 10);
	const now = options.now ?? (() => new Date());
	const sleep = options.sleep ?? defaultSleep;
	const retryDelays = options.retryDelaysMs?.length ? options.retryDelaysMs : FEEDBACK_RETRY_DELAYS_MS;
	const lock = await acquireNamedLock(options.agentDir, "feedback-worker", { owner: "feedback" }, 10_000, 10 * 60_000);
	if (!lock) return { processed: 0, runs: 0, errors: [], failed: 0, requeued: 0, abandoned: 0 };
	const result: FeedbackDrainResult = {
		processed: 0,
		runs: 0,
		errors: [],
		failed: 0,
		requeued: 0,
		abandoned: 0,
	};
	try {
		for (let round = 0; round < maxRounds; round += 1) {
			let ready: FeedbackQueueEntry[] = [];
			for (;;) {
				const preview = loadFeedbackQueue(options.agentDir);
				if (preview.length === 0) {
					ready = [];
					break;
				}
				const nowMs = now().getTime();
				ready = preview.filter((entry) => entryDue(entry, nowMs));
				if (ready.length === 0) {
					const nextAt = Math.min(
						...preview
							.map((entry) => (entry.next_attempt_at ? Date.parse(entry.next_attempt_at) : Number.NaN))
							.filter((value) => Number.isFinite(value)),
					);
					const wait = Number.isFinite(nextAt) ? Math.max(0, nextAt - nowMs) : debounceMs;
					await sleep(Math.min(Math.max(wait, 0), MAX_RETRY_SLEEP_SLICE_MS));
					continue;
				}
				const latestAt = Math.max(...preview.map((entry) => Date.parse(entry.at) || 0));
				const waitMs = debounceMs - (nowMs - latestAt);
				if (waitMs > 0) {
					await sleep(Math.min(waitMs, debounceMs));
					continue;
				}
				break;
			}
			if (ready.length === 0) break;
			const claimLock = await acquireNamedLock(options.agentDir, "feedback-queue", { owner: "claim" }, 5000, 30_000);
			if (!claimLock) continue;
			let claimed: FeedbackQueueEntry[] = [];
			try {
				const entries = loadFeedbackQueue(options.agentDir);
				const nowMs = now().getTime();
				const due = entries.filter((entry) => entryDue(entry, nowMs));
				if (due.length === 0) continue;
				claimed = due;
				saveFeedbackQueue(
					options.agentDir,
					entries.filter((entry) => !due.includes(entry)),
				);
			} finally {
				claimLock.release();
			}
			if (claimed.length === 0) continue;
			const combined = combinedFeedback(claimed);
			const startedAt = now();
			const mode = claimed.every((entry) => entry.kind === "conversation") ? "conversation" : "feedback";
			const run = await runMicroReview({
				agentDir: options.agentDir,
				store: options.store,
				now: startedAt,
				feedback: combined.feedback,
				reply: combined.reply,
				...(combined.context ? { context: combined.context } : {}),
				mode,
				...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
				...(options.agentTurn ? { agentTurn: options.agentTurn } : {}),
			});
			result.runs += 1;
			if (run.ok) {
				result.processed += claimed.length;
				const summary = summarizeFeedbackChanges(run.changes);
				for (const entry of claimed) {
					if (entry.kind === "conversation") continue;
					try {
						await updateFeedbackStatus(
							options.agentDir,
							entry.id,
							{ status: "done", summary, attempts: entry.attempts ?? 0, error: "" },
							now(),
						);
					} catch {
						// Feedback status is best effort.
					}
				}
				continue;
			}
			const error = (run.error ?? "未知错误").slice(0, 500);
			result.errors.push(error);
			result.failed += claimed.length;
			const failedAt = now();
			const retryEntries: FeedbackQueueEntry[] = [];
			const abandonedEntries: FailedFeedbackEntry[] = [];
			for (const entry of claimed) {
				const attempt = (entry.attempts ?? 0) + 1;
				const annotated: FeedbackQueueEntry = {
					...entry,
					attempts: attempt,
					last_attempt_at: failedAt.toISOString(),
					last_error: error,
				};
				if (attempt >= MAX_FEEDBACK_ATTEMPTS) {
					delete annotated.next_attempt_at;
					abandonedEntries.push({
						...annotated,
						failed_at: failedAt.toISOString(),
						last_error: error,
					});
					continue;
				}
				const delay = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] ?? 60_000;
				annotated.next_attempt_at = new Date(failedAt.getTime() + delay).toISOString();
				retryEntries.push(annotated);
			}
			appendFailedFeedback(options.agentDir, abandonedEntries);
			result.abandoned += abandonedEntries.length;
			const abandonedIds = new Set(abandonedEntries.map((entry) => entry.id));
			if (retryEntries.length > 0) {
				const requeued = await requeueFeedback(options.agentDir, retryEntries);
				if (requeued) result.requeued += retryEntries.length;
				else {
					const failedRetry = retryEntries.map((entry) => ({
						...entry,
						failed_at: failedAt.toISOString(),
					}));
					appendFailedFeedback(options.agentDir, failedRetry);
					for (const entry of failedRetry) abandonedIds.add(entry.id);
					result.abandoned += failedRetry.length;
				}
			}
			for (const entry of claimed) {
				if (entry.kind === "conversation") continue;
				const attempt = (entry.attempts ?? 0) + 1;
				const finalFailure = attempt >= MAX_FEEDBACK_ATTEMPTS || abandonedIds.has(entry.id);
				try {
					await updateFeedbackStatus(
						options.agentDir,
						entry.id,
						{
							status: finalFailure ? "failed" : "pending",
							attempts: attempt,
							error: finalFailure ? error : "",
						},
						failedAt,
					);
				} catch {
					// Feedback status is best effort.
				}
			}
		}
	} finally {
		lock.release();
	}
	return result;
}
