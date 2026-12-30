/** Low-risk internal self-time: read a little, think, optionally leave a private note. */

import { formatLocalIso } from "../time.ts";
import { renderEpisodesForPrompt } from "./episodes.ts";
import { recentEventDigest } from "./shui-events.ts";
import {
	runShuiMaintenanceTurn,
	type ShuiMaintenanceRunner,
	type ShuiMaintenanceTurnOptions,
} from "./shui-maintenance.ts";
import { createShuiNotesTools, loadShuiNotes, recentNotesText } from "./shui-notes.ts";
import type { AssistantStore } from "./store.ts";

export const EXPLORATION_KEY = "exploration_at";
export const EXPLORATION_FAILURE_KEY = "exploration_failures";
const EXPLORATION_GAP_MS = 3 * 24 * 60 * 60 * 1000;
const EXPLORATION_RETRY_DELAYS_MS = [30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000];

const TASK_INSTRUCTIONS = `这是你的自处时间：没有必须完成的任务，也不用讨好谁。你可以顺着最近的好奇心，用 shui_knowledge_search / shui_knowledge_read 查一点知识库里的资料，或者回看自己的旧笔记，然后决定要不要写一条私人笔记（shui_write_note）。
- 可以很轻：只是查一小段、想一个问题、记一句观察；没有想探索的可以不调用任何工具，保持原样。
- 不要做外部动作：不发消息、不执行系统命令、不修改文件或配置、不写密码/token。`;

export interface ExplorationResult {
	ok: boolean;
	calls: number;
	error?: string;
	notes?: number;
}

export async function runExploration(options: {
	agentDir: string;
	store?: AssistantStore;
	now: Date;
	timeoutMs?: number;
	agentTurn?: ShuiMaintenanceRunner;
}): Promise<ExplorationResult> {
	const notesBefore = loadShuiNotes(options.agentDir).length;
	const events = recentEventDigest(options.agentDir, { now: options.now, maxChars: 1400 });
	const notes = recentNotesText(options.agentDir, 8, 1200);
	const episodes = renderEpisodesForPrompt(options.agentDir, 5, 1000);
	const prompt = [
		`现在是 ${formatLocalIso(options.now)}。`,
		events ? `最近真实发生的事：\n${events}` : "",
		notes ? `最近的私人笔记：\n${notes}` : "",
		episodes ? `最近的共同经历：\n${episodes}` : "",
		"现在是你自己的时间。如果有什么好奇的，可以去查一查或写下来；没有就安静待着。",
	]
		.filter(Boolean)
		.join("\n\n");
	const agentTurn = options.agentTurn ?? runShuiMaintenanceTurn;
	const turnOptions: ShuiMaintenanceTurnOptions = {
		agentDir: options.agentDir,
		now: options.now,
		prompt,
		task: "explore",
		taskInstructions: TASK_INSTRUCTIONS,
		customTools: createShuiNotesTools(options.agentDir, { now: options.now }),
		timeoutMs: Math.max(10_000, options.timeoutMs ?? 45_000),
	};
	try {
		await agentTurn(turnOptions);
	} catch (error) {
		return { ok: false, calls: 1, error: error instanceof Error ? error.message : String(error), notes: 0 };
	}
	const notesAfter = loadShuiNotes(options.agentDir).length;
	return { ok: true, calls: 1, notes: Math.max(0, notesAfter - notesBefore) };
}

/** First run initializes the cursor; afterwards explore every 3 days. */
export function explorationDue(store: AssistantStore, now: Date): boolean {
	const failure = store.getCursor(EXPLORATION_FAILURE_KEY);
	if (failure) {
		try {
			const parsed = JSON.parse(failure) as { next_at?: unknown };
			if (typeof parsed.next_at === "number" && parsed.next_at > now.getTime()) return false;
		} catch {
			// Corrupt retry state does not block exploration.
		}
	}
	const last = store.getCursor(EXPLORATION_KEY);
	if (!last) {
		store.setCursor(EXPLORATION_KEY, now.toISOString(), now);
		return false;
	}
	const at = Date.parse(last);
	return Number.isFinite(at) && now.getTime() - at >= EXPLORATION_GAP_MS;
}

export function markExplorationDone(store: AssistantStore, now: Date): void {
	store.setCursor(EXPLORATION_KEY, now.toISOString(), now);
	store.deleteCursor(EXPLORATION_FAILURE_KEY);
}

/** Retry a failed exploration with 30m/2h/6h backoff, up to 3 retries before waiting for the next window. */
export function markExplorationFailed(
	store: AssistantStore,
	now: Date,
): { failures: number; gaveUp: boolean; next_at?: string } {
	let failures = 0;
	try {
		const parsed = JSON.parse(store.getCursor(EXPLORATION_FAILURE_KEY) ?? "{}") as { count?: unknown };
		if (typeof parsed.count === "number" && Number.isSafeInteger(parsed.count) && parsed.count >= 0) {
			failures = parsed.count;
		}
	} catch {
		// Corrupt retry state starts a fresh retry budget.
	}
	failures += 1;
	const delay = EXPLORATION_RETRY_DELAYS_MS[failures - 1];
	if (delay === undefined) {
		store.setCursor(EXPLORATION_KEY, now.toISOString(), now);
		store.deleteCursor(EXPLORATION_FAILURE_KEY);
		return { failures, gaveUp: true };
	}
	const nextAt = new Date(now.getTime() + delay).toISOString();
	store.setCursor(EXPLORATION_FAILURE_KEY, JSON.stringify({ count: failures, next_at: Date.parse(nextAt) }), now);
	return { failures, gaveUp: false, next_at: nextAt };
}
