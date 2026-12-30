/** Read-only evolution visibility: weekly summary, snapshots and recent self-review progress. */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { EVOLUTION_SNAPSHOT_CATEGORIES, listEvolutionSnapshotsDetailed } from "./evolution-snapshots.ts";
import { type NaturalnessMetrics, naturalnessReport } from "./naturalness.ts";
import { getAssistantDir } from "./paths.ts";
import { workAgentName } from "./profile/core.ts";
import { loadSelf, type SelfListHistoryEntry, type SelfTextHistoryEntry } from "./self.ts";
import { evaluateSelfChangeEffects, type SelfChangeEffect } from "./self-change-checks.ts";
import { checkSelfConsistency, type SelfConsistencyReport } from "./self-consistency.ts";
import { buildSelfMirror, renderSelfMirror, type SelfMirror } from "./self-mirror.ts";
import { readShuiMaintenanceLog } from "./shui-maintenance.ts";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const TASK_LABEL: Record<string, string> = {
	mood: "心情",
	"self-review": "每日复盘",
	"feedback-review": "反馈复盘",
	"memory-consolidation": "记忆整理",
	moment: "此刻自述",
	"moment-reply": "留言回复",
	"portrait-direction": "形象方向",
	"conversation-review": "对话复盘",
	explore: "自处探索",
};

function goalsPath(agentDir: string): string {
	return join(dirname(getAssistantDir(agentDir)), "self-iteration", "GOALS.md");
}

function readGoals(agentDir: string): { path: string; exists: boolean; text: string; updated_at: string | null } {
	const path = goalsPath(agentDir);
	if (!existsSync(path)) return { path, exists: false, text: "", updated_at: null };
	try {
		const text = readFileSync(path, "utf8");
		const updatedAt = statSync(path).mtime.toISOString();
		return { path, exists: true, text, updated_at: updatedAt };
	} catch {
		return { path, exists: true, text: "", updated_at: null };
	}
}

export interface EvolutionOverview {
	schema: 1;
	goals: string[];
	reflections: { at: string; text: string }[];
	self_revision: number | null;
	goals_md: { path: string; exists: boolean; excerpt: string };
	snapshots: {
		counts: Record<string, number>;
		new_last_7d: number;
		recent: ReturnType<typeof listEvolutionSnapshotsDetailed>;
	};
	maintenance: {
		week_total: number;
		week_ok: number;
		week_failed: number;
		by_task: Record<string, number>;
	};
	naturalness: NaturalnessMetrics;
	mirror: SelfMirror;
	mirror_lines: string[];
	consistency: SelfConsistencyReport;
	change_effects: SelfChangeEffect[];
	history: {
		intro: SelfTextHistoryEntry[];
		narrative: SelfTextHistoryEntry[];
		embodiment: SelfTextHistoryEntry[];
		current_focus: SelfTextHistoryEntry[];
		traits: SelfListHistoryEntry[];
		values: SelfListHistoryEntry[];
		boundaries: SelfListHistoryEntry[];
		voice: SelfListHistoryEntry[];
		hobbies: SelfListHistoryEntry[];
		limits: SelfListHistoryEntry[];
		open_questions: SelfListHistoryEntry[];
		tensions: SelfListHistoryEntry[];
		goals: SelfListHistoryEntry[];
		identity: { at: string; snapshot: string; text: string }[];
	};
	weekly_summary: string;
}

export function weeklyEvolutionSummary(agentDir: string, now = new Date()): string {
	const since = now.getTime() - WEEK_MS;
	const entries = readShuiMaintenanceLog(agentDir, 200).filter((entry) => {
		const at = Date.parse(entry.at);
		return Number.isFinite(at) && at >= since;
	});
	const ok = entries.filter((entry) => entry.ok).length;
	const failed = entries.length - ok;
	const byTask: Record<string, number> = {};
	for (const entry of entries) byTask[entry.task] = (byTask[entry.task] ?? 0) + 1;
	const snapshots = listEvolutionSnapshotsDetailed(agentDir).filter((entry) => {
		const at = Date.parse(entry.modifiedAt);
		return Number.isFinite(at) && at >= since;
	});
	const self = loadSelf(agentDir);
	const recentReflections = (self?.reflections ?? []).filter((entry) => {
		const at = Date.parse(entry.at);
		return Number.isFinite(at) && at >= since;
	});
	const goals = self?.goals ?? [];
	const goalDoc = readGoals(agentDir);
	const naturalness = naturalnessReport(agentDir, now);
	const lines = [
		`最近 7 天（截至 ${now.toISOString().slice(0, 10)}）：`,
		`- 后台维护 ${entries.length} 次（成功 ${ok}，失败 ${failed}）${
			entries.length
				? `：${Object.entries(byTask)
						.map(([task, count]) => `${TASK_LABEL[task] ?? task} ${count}`)
						.join("、")}`
				: ""
		}`,
		`- 自我模型 revision ${self?.revision ?? "未生成"}，新增反思 ${recentReflections.length} 条，当前长期目标 ${goals.length} 条`,
		`- 快照新增 ${snapshots.length} 个${
			snapshots.length
				? `（${Object.entries(
						snapshots.reduce<Record<string, number>>((acc, entry) => {
							acc[entry.category] = (acc[entry.category] ?? 0) + 1;
							return acc;
						}, {}),
					)
						.map(([category, count]) => `${category} ${count}`)
						.join("、")}）`
				: ""
		}`,
		`- GOALS.md：${goalDoc.exists ? `已维护（${goalDoc.text.length} 字符）` : "未创建"}`,
		`- 自述自然度：${naturalness.lines.join("；")}`,
	];
	return lines.join("\n");
}

export function evolutionOverview(agentDir: string, now = new Date()): EvolutionOverview {
	const self = loadSelf(agentDir);
	const allSnapshots = listEvolutionSnapshotsDetailed(agentDir);
	const counts: Record<string, number> = {};
	for (const category of EVOLUTION_SNAPSHOT_CATEGORIES) counts[category] = 0;
	for (const entry of allSnapshots) counts[entry.category] = (counts[entry.category] ?? 0) + 1;
	const since = now.getTime() - WEEK_MS;
	const week = readShuiMaintenanceLog(agentDir, 200).filter((entry) => {
		const at = Date.parse(entry.at);
		return Number.isFinite(at) && at >= since;
	});
	const byTask: Record<string, number> = {};
	for (const entry of week) byTask[entry.task] = (byTask[entry.task] ?? 0) + 1;
	const goalDoc = readGoals(agentDir);
	const mirror = buildSelfMirror(agentDir, now);
	const mirrorLines = renderSelfMirror(mirror, workAgentName(agentDir)).split("\n");
	const consistency = checkSelfConsistency(self);
	const changeEffects = evaluateSelfChangeEffects(agentDir, now, { limit: 8 });
	return {
		schema: 1,
		goals: self?.goals ?? [],
		reflections: (self?.reflections ?? []).slice(-12),
		self_revision: self?.revision ?? null,
		goals_md: {
			path: goalDoc.path,
			exists: goalDoc.exists,
			excerpt: goalDoc.text.slice(0, 4000),
		},
		snapshots: {
			counts,
			new_last_7d: allSnapshots.filter((entry) => Date.parse(entry.modifiedAt) >= since).length,
			recent: allSnapshots.slice(0, 12),
		},
		maintenance: {
			week_total: week.length,
			week_ok: week.filter((entry) => entry.ok).length,
			week_failed: week.filter((entry) => !entry.ok).length,
			by_task: byTask,
		},
		naturalness: naturalnessReport(agentDir, now),
		mirror,
		mirror_lines: mirrorLines,
		consistency,
		change_effects: changeEffects,
		history: {
			intro: self?.intro_history ?? [],
			narrative: self?.narrative_history ?? [],
			embodiment: self?.embodiment_history ?? [],
			current_focus: self?.current_focus_history ?? [],
			traits: self?.traits_history ?? [],
			values: self?.values_history ?? [],
			boundaries: self?.boundaries_history ?? [],
			voice: self?.voice_history ?? [],
			hobbies: self?.hobbies_history ?? [],
			limits: self?.limits_history ?? [],
			open_questions: self?.open_questions_history ?? [],
			tensions: self?.tensions_history ?? [],
			goals: self?.goals_history ?? [],
			identity: listEvolutionSnapshotsDetailed(agentDir, "identity")
				.slice(0, 12)
				.flatMap((entry) => {
					try {
						const text = readFileSync(entry.path, "utf8").replace(/\s+/g, " ").trim().slice(0, 1200);
						return [{ at: entry.modifiedAt, snapshot: entry.name, text }];
					} catch {
						return [];
					}
				}),
		},
		weekly_summary: weeklyEvolutionSummary(agentDir, now),
	};
}
