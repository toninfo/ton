/** Detect user corrections, coalesce them and run a debounced feedback micro-review worker. */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tonCommand } from "../../utils/ton-command.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { acquireNamedLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";
import { runMicroReview } from "./self-review.ts";
import type { ShuiMaintenanceRunner } from "./shui-maintenance.ts";
import type { AssistantStore } from "./store.ts";

const FEEDBACK_RE =
	/啥好了|什么好了|不合理|不对(?:啊|吧|呀|。|！|!|$)|别老|不要这样|怎么又|又错|没收到|不是这样|重新(?:查|看|做)|你(?:弄|搞)错|确认啊|^\s*[?？]+\s*$|为什么.*(?:没|不)/;
const MEANINGFUL_RE =
	/记住|以后|下次|约定|答应|别忘了|我们|一起|喜欢|不喜欢|希望|担心|难受|生气|谢谢|对不起|其实|我觉得|我想|回忆|上次/;

export const FEEDBACK_QUEUE_FILENAME = "feedback-queue.json";
export const DEFAULT_FEEDBACK_DEBOUNCE_MS = 15_000;
const MAX_QUEUE_ENTRIES = 30;

export interface FeedbackQueueEntry {
	id: string;
	at: string;
	feedback: string;
	reply?: string;
	kind?: "feedback" | "conversation";
}

export function detectUserFeedback(text: string): boolean {
	return FEEDBACK_RE.test(text.trim());
}

/** Whether a normal (non-correction) exchange is substantial enough for a lightweight relationship review. */
export function detectMeaningfulConversation(userText: string, replyText = ""): boolean {
	const clean = userText.trim();
	if (clean.length < 8) return false;
	const taskLike = /^(?:帮我|请你|请|查一下|看看|修复|改一下|运行|执行|部署|发|整理|总结|继续|处理)/.test(clean);
	if (clean.length >= 32 && !taskLike) return true;
	if (MEANINGFUL_RE.test(clean)) return true;
	return replyText.trim().length >= 120 && clean.length >= 16 && !taskLike;
}

export function feedbackQueuePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), FEEDBACK_QUEUE_FILENAME);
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
			.map((entry) => ({
				...entry,
				...(entry.kind === "conversation" ? { kind: "conversation" as const } : {}),
			}))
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

function queueId(now: Date): string {
	return `fb_${now.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function enqueueReview(
	agentDir: string,
	feedback: string,
	reply: string,
	kind: "feedback" | "conversation",
	now: Date,
): Promise<FeedbackQueueEntry | undefined> {
	const text = feedback.trim().slice(0, 1000);
	if (!text) return undefined;
	const lock = await acquireNamedLock(agentDir, "feedback-queue", { owner: "enqueue" }, 2000, 30_000);
	if (!lock) return undefined;
	const entry: FeedbackQueueEntry = {
		id: queueId(now),
		at: now.toISOString(),
		feedback: text,
		...(reply.trim() ? { reply: reply.trim().slice(0, 1000) } : {}),
		...(kind === "conversation" ? { kind: "conversation" as const } : {}),
	};
	try {
		const entries = loadFeedbackQueue(agentDir);
		entries.push(entry);
		saveFeedbackQueue(agentDir, entries);
	} finally {
		lock.release();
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
): Promise<FeedbackQueueEntry | undefined> {
	return enqueueReview(agentDir, feedback, reply, "feedback", now);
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
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function combinedFeedback(entries: readonly FeedbackQueueEntry[]): { feedback: string; reply: string } {
	if (entries.length === 1) {
		const only = entries[0];
		return { feedback: only?.feedback ?? "", reply: only?.reply ?? "" };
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
	return { feedback, reply };
}

/**
 * Drain queued feedback after a quiet window. Corrections arriving within the debounce window
 * coalesce into one micro-review; corrections arriving during a run are picked up next round.
 */
export async function drainFeedbackQueue(options: FeedbackDrainOptions): Promise<FeedbackDrainResult> {
	const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_FEEDBACK_DEBOUNCE_MS);
	const maxRounds = Math.max(1, options.maxRounds ?? 10);
	const now = options.now ?? (() => new Date());
	const sleep = options.sleep ?? defaultSleep;
	const lock = await acquireNamedLock(options.agentDir, "feedback-worker", { owner: "feedback" }, 10_000, 10 * 60_000);
	if (!lock) return { processed: 0, runs: 0, errors: [] };
	const result: FeedbackDrainResult = { processed: 0, runs: 0, errors: [] };
	try {
		for (let round = 0; round < maxRounds; round += 1) {
			const preview = loadFeedbackQueue(options.agentDir);
			if (preview.length === 0) break;
			const latestAt = Math.max(...preview.map((entry) => Date.parse(entry.at) || 0));
			const waitMs = debounceMs - (now().getTime() - latestAt);
			if (waitMs > 0) await sleep(Math.min(waitMs, debounceMs));
			const claimLock = await acquireNamedLock(options.agentDir, "feedback-queue", { owner: "claim" }, 5000, 30_000);
			if (!claimLock) continue;
			let claimed: FeedbackQueueEntry[] = [];
			try {
				const entries = loadFeedbackQueue(options.agentDir);
				if (entries.length === 0) break;
				claimed = entries;
				saveFeedbackQueue(options.agentDir, []);
			} finally {
				claimLock.release();
			}
			if (claimed.length === 0) break;
			const combined = combinedFeedback(claimed);
			const startedAt = now();
			const mode = claimed.every((entry) => entry.kind === "conversation") ? "conversation" : "feedback";
			const run = await runMicroReview({
				agentDir: options.agentDir,
				store: options.store,
				now: startedAt,
				feedback: combined.feedback,
				reply: combined.reply,
				mode,
				...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
				...(options.agentTurn ? { agentTurn: options.agentTurn } : {}),
			});
			result.processed += claimed.length;
			result.runs += 1;
			if (!run.ok && run.error) result.errors.push(run.error);
		}
	} finally {
		lock.release();
	}
	return result;
}
