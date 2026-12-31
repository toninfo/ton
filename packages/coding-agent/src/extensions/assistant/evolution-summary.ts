/** Read-only evolution visibility: weekly summary, snapshots and recent self-review progress. */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadApprovalRules } from "./approval-rules.ts";
import { EVOLUTION_SNAPSHOT_CATEGORIES, listEvolutionSnapshotsDetailed } from "./evolution-snapshots.ts";
import { listExperience } from "./experience.ts";
import { type NaturalnessMetrics, naturalnessReport } from "./naturalness.ts";
import { getAssistantDir } from "./paths.ts";
import { workAgentName } from "./profile/core.ts";
import { loadSelf, type SelfListHistoryEntry, type SelfTextHistoryEntry } from "./self.ts";
import { evaluateSelfChangeEffects, type SelfChangeEffect } from "./self-change-checks.ts";
import { checkSelfConsistency, type SelfConsistencyReport } from "./self-consistency.ts";
import { buildSelfMirror, renderSelfMirror, type SelfMirror } from "./self-mirror.ts";
import { readShuiMaintenanceLog } from "./shui-maintenance.ts";
import { loadShuiMemory } from "./shui-memory.ts";
import { listSuppressions } from "./suppress.ts";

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

const DIGEST_SELF_FIELDS = [
	["intro", "自我介绍"],
	["narrative", "自述"],
	["embodiment", "形象"],
	["current_focus", "最近琢磨"],
	["traits", "性格"],
	["values", "价值观"],
	["boundaries", "边界"],
	["voice", "说话方式"],
	["hobbies", "爱好"],
	["limits", "限制"],
	["open_questions", "开放问题"],
	["tensions", "矛盾"],
	["goals", "目标"],
] as const;

export interface WeeklyEvolutionDigest {
	schema: 1;
	since: string;
	until: string;
	summary: string;
	changes: {
		self_fields: string[];
		identity: number;
		memories: number;
		approvals: number;
		ignores: number;
		experience: number;
		maintenance_ok: number;
		maintenance_failed: number;
	};
	rollback: { id: string; at: string; summary: string; fields: string[] }[];
}

/** A short rolling seven-day summary of what Shui changed in her self, memory and rules. */
export function weeklyEvolutionDigest(agentDir: string, now = new Date()): WeeklyEvolutionDigest {
	const since = now.getTime() - WEEK_MS;
	const within = (value: unknown): boolean => {
		const at = Date.parse(String(value ?? ""));
		return Number.isFinite(at) && at >= since && at <= now.getTime() + 60_000;
	};
	const self = loadSelf(agentDir);
	const rawSelf = self as unknown as Record<string, unknown>;
	const selfFields = DIGEST_SELF_FIELDS.filter(([field]) => {
		const history = rawSelf[`${field}_history`];
		return (
			Array.isArray(history) &&
			history.some((entry) => entry && typeof entry === "object" && within((entry as { at?: unknown }).at))
		);
	}).map(([, label]) => label);
	const identity = listEvolutionSnapshotsDetailed(agentDir, "identity").filter((entry) =>
		within(entry.modifiedAt),
	).length;
	const memories = loadShuiMemory(agentDir).filter((entry) => within(entry.at)).length;
	const approvals = loadApprovalRules(agentDir).filter((rule) => within(rule.createdAt)).length;
	const ignores = listSuppressions(agentDir).filter((rule) => within(rule.createdAt)).length;
	const experience = listExperience(agentDir).filter((entry) => within(entry.updated_at ?? entry.created_at)).length;
	const maintenance = readShuiMaintenanceLog(agentDir, 200).filter((entry) => within(entry.at));
	const parts: string[] = [];
	if (selfFields.length > 0) {
		const shown = selfFields.slice(0, 4).join("、");
		parts.push(selfFields.length > 4 ? `调整了${shown}等 ${selfFields.length} 项设定` : `调整了${shown}`);
	}
	if (identity > 0) parts.push("身份设定有更新");
	if (memories > 0) parts.push(`记下 ${memories} 条长期记忆`);
	if (approvals > 0) parts.push(`新增 ${approvals} 条自动放行规则`);
	if (ignores > 0) parts.push(`新增 ${ignores} 条默认忽略规则`);
	if (experience > 0) parts.push(`学到或更新 ${experience} 条经验`);
	const ok = maintenance.filter((entry) => entry.ok).length;
	if (parts.length === 0) {
		parts.push(maintenance.length > 0 ? `后台整理 ${maintenance.length} 次，没有明显设定变化` : "没有明显变化");
	}
	const rollback = evaluateSelfChangeEffects(agentDir, now, { limit: 8 })
		.filter((effect) => effect.can_revert && within(effect.check.at))
		.map((effect) => ({
			id: effect.check.id,
			at: effect.check.at,
			summary: effect.summary,
			fields: effect.fields.map((field) => field.label),
		}));
	return {
		schema: 1,
		since: new Date(since).toISOString(),
		until: now.toISOString(),
		summary: `这周（${new Date(since).toISOString().slice(5, 10)} ~ ${now.toISOString().slice(5, 10)}）：${parts.join("；")}。`,
		changes: {
			self_fields: selfFields,
			identity,
			memories,
			approvals,
			ignores,
			experience,
			maintenance_ok: ok,
			maintenance_failed: maintenance.length - ok,
		},
		rollback,
	};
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
