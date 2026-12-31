/** Compact maintenance failure summary for the overview and status CLI. */

import { SHUI_AUTO_BACKUP_FAILURE_KEY } from "./backup.ts";
import { EXPLORATION_FAILURE_KEY, EXPLORATION_KEY } from "./exploration.ts";
import { MEMORY_CONSOLIDATION_FAILURE_KEY, MEMORY_CONSOLIDATION_KEY } from "./memory-consolidation.ts";
import { portraitFailureInfo } from "./portrait-flags.ts";
import { coreIdentityConflicts } from "./profile/core-sync.ts";
import { SELF_REVIEW_FAILURE_KEY, SELF_REVIEW_KEY } from "./self-review.ts";
import { loadFailedFeedback } from "./shui-feedback.ts";
import { type MaintenanceLogEntry, readShuiMaintenanceLog } from "./shui-maintenance.ts";
import type { AssistantStore } from "./store.ts";

const MOOD_FAILURE_KEY = "mood_failures";

export interface MaintenanceHealthIssue {
	key: string;
	label: string;
	failures: number;
	error?: string;
	last_success_at?: string;
}

export interface MaintenanceHealth {
	schema: 1;
	ok: boolean;
	issues: MaintenanceHealthIssue[];
}

const TASKS: Array<{
	key: string;
	label: string;
	logTask: string;
	failureKey: string;
	successKey?: string;
}> = [
	{
		key: "self_review",
		label: "自评",
		logTask: "self-review",
		failureKey: SELF_REVIEW_FAILURE_KEY,
		successKey: SELF_REVIEW_KEY,
	},
	{
		key: "memory_consolidation",
		label: "记忆整理",
		logTask: "memory-consolidation",
		failureKey: MEMORY_CONSOLIDATION_FAILURE_KEY,
		successKey: MEMORY_CONSOLIDATION_KEY,
	},
	{ key: "mood", label: "心情更新", logTask: "mood", failureKey: MOOD_FAILURE_KEY },
	{
		key: "exploration",
		label: "自处探索",
		logTask: "explore",
		failureKey: EXPLORATION_FAILURE_KEY,
		successKey: EXPLORATION_KEY,
	},
];

function failureCount(store: AssistantStore, key: string): number {
	const raw = store.getCursor(key);
	if (!raw) return 0;
	try {
		const parsed = JSON.parse(raw) as { count?: unknown };
		return typeof parsed.count === "number" && Number.isFinite(parsed.count)
			? Math.max(0, Math.floor(parsed.count))
			: 0;
	} catch {
		return 0;
	}
}

function latestForTask(entries: readonly MaintenanceLogEntry[], task: string): MaintenanceLogEntry | undefined {
	return entries.find((entry) => entry.task === task);
}

export function maintenanceHealth(agentDir: string, store: AssistantStore, now = new Date()): MaintenanceHealth {
	const log = readShuiMaintenanceLog(agentDir, 500);
	const issues: MaintenanceHealthIssue[] = [];
	for (const task of TASKS) {
		const latest = latestForTask(log, task.logTask);
		const latestFailed = latest && !latest.ok;
		const failures = Math.max(failureCount(store, task.failureKey), latestFailed ? 1 : 0);
		if (failures === 0) continue;
		let lastSuccess: string | undefined;
		for (const entry of log) {
			if (entry.task === task.logTask && entry.ok) {
				lastSuccess = entry.at;
				break;
			}
		}
		if (!lastSuccess && task.successKey) {
			const cursor = store.getCursor(task.successKey);
			if (cursor && cursor <= now.toISOString()) lastSuccess = cursor;
		}
		issues.push({
			key: task.key,
			label: task.label,
			failures,
			...(latestFailed ? { error: latest.error ?? "失败" } : {}),
			...(lastSuccess ? { last_success_at: lastSuccess } : {}),
		});
	}
	const portrait = portraitFailureInfo(agentDir);
	if (portrait.failures > 0 || portrait.last_error) {
		issues.push({
			key: "portrait",
			label: "形象更新",
			failures: Math.max(1, portrait.failures),
			...(portrait.last_error ? { error: portrait.last_error } : {}),
		});
	}
	const backupFailure = store.getCursor(SHUI_AUTO_BACKUP_FAILURE_KEY);
	if (backupFailure) {
		try {
			const parsed = JSON.parse(backupFailure) as { count?: unknown; error?: unknown };
			const failures =
				typeof parsed.count === "number" && Number.isFinite(parsed.count) && parsed.count > 0
					? Math.floor(parsed.count)
					: 1;
			issues.push({
				key: "auto_backup",
				label: "自动备份",
				failures,
				...(typeof parsed.error === "string" && parsed.error ? { error: parsed.error.slice(0, 300) } : {}),
			});
		} catch {
			// Ignore corrupt backup retry state.
		}
	}
	const coreConflicts = coreIdentityConflicts(agentDir);
	if (coreConflicts.length > 0) {
		issues.push({
			key: "core_identity",
			label: "身份设定",
			failures: 1,
			error: coreConflicts.join("；"),
		});
	}
	const failedFeedback = loadFailedFeedback(agentDir);
	if (failedFeedback.length > 0) {
		const latest = failedFeedback.at(-1);
		issues.push({
			key: "feedback",
			label: "反馈复盘",
			failures: failedFeedback.length,
			...(latest?.last_error ? { error: latest.last_error } : {}),
		});
	}
	return { schema: 1, ok: issues.length === 0, issues };
}
