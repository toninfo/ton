/** Objective behavior mirror for self-review: what actually happened in the recent window. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lessonsPath } from "./auto-context.ts";
import { loadChatMessages } from "./chat.ts";
import { listEpisodes } from "./episodes.ts";
import { listExperience } from "./experience.ts";
import { getAssistantDir } from "./paths.ts";
import { DEFAULT_WORK_AGENT_NAME } from "./profile/names.ts";
import { loadSelf, type SelfListHistoryEntry } from "./self.ts";
import { readAgentCallLog } from "./shui-agent-log.ts";
import { detectUserFeedback } from "./shui-feedback-detect.ts";
import { readShuiMaintenanceLog } from "./shui-maintenance.ts";
import { loadShuiMemory } from "./shui-memory.ts";
import { AssistantStore } from "./store.ts";

const DAY_MS = 24 * 60 * 60_000;

export interface SelfMirror {
	schema: 1;
	window_days: number;
	from: string;
	agent_notes: { done: number; failed: number; blocked: number; waiting_user: number; total: number };
	verifications: { done: number; blocked: number; needs_user: number; unknown: number; total: number };
	auto_dispatches: { launched: number; failed: number };
	approvals: { approved: number; rejected: number };
	agent_calls: { total: number; failed: number; timeouts: number; avg_ms: number };
	user_corrections: number;
	maintenance: { total: number; ok: number; failed: number };
	accumulation: { memory: number; experience: number; episodes: number; lessons_lines: number };
	self_changes: Array<{ field: string; label: string; count: number }>;
	recent_changes: Array<{ at: string; field: string; label: string; preview: string }>;
	since_last?: {
		from: string;
		user_corrections: number;
		verifications_not_done: number;
		failed_agent_calls: number;
	};
}

const FIELD_LABELS: Record<string, string> = {
	intro: "自我介绍",
	traits: "性格",
	values: "价值观",
	boundaries: "边界",
	voice: "说话方式",
	hobbies: "爱好",
	limits: "限制",
	goals: "目标",
};

function parseDetail(raw: string | null): Record<string, unknown> {
	try {
		const parsed = JSON.parse(raw ?? "{}");
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function eventWindow(store: AssistantStore, from: string, to: string) {
	const notes = { done: 0, failed: 0, blocked: 0, waiting_user: 0, total: 0 };
	const verifications = { done: 0, blocked: 0, needs_user: 0, unknown: 0, total: 0 };
	const autoDispatches = { launched: 0, failed: 0 };
	const approvals = { approved: 0, rejected: 0 };
	try {
		const rows = store.db
			.prepare(
				`SELECT action, detail FROM events
				  WHERE ts >= ? AND ts <= ?
				    AND action IN ('agent_note', 'agent_verified', 'auto_handle', 'approval', 'approval_rejected')`,
			)
			.all(from, to) as Array<{ action: string; detail: string | null }>;
		for (const row of rows) {
			const detail = parseDetail(row.detail);
			if (row.action === "agent_note") {
				const status = String(detail.status ?? "");
				if (status === "done") notes.done += 1;
				else if (status === "failed") notes.failed += 1;
				else if (status === "blocked") notes.blocked += 1;
				else if (status === "waiting_user") notes.waiting_user += 1;
				if (["done", "failed", "blocked", "waiting_user"].includes(status)) notes.total += 1;
			} else if (row.action === "agent_verified") {
				const verdict = String(detail.verdict ?? "");
				if (verdict === "done") verifications.done += 1;
				else if (verdict === "blocked") verifications.blocked += 1;
				else if (verdict === "needs_user") verifications.needs_user += 1;
				else verifications.unknown += 1;
				verifications.total += 1;
			} else if (row.action === "auto_handle") {
				const result = String(detail.result ?? "");
				if (result === "launched") autoDispatches.launched += 1;
				else if (result === "failed") autoDispatches.failed += 1;
			} else if (row.action === "approval") approvals.approved += 1;
			else if (row.action === "approval_rejected") approvals.rejected += 1;
		}
	} catch {
		// Missing DB or schema differences simply yield zeroed counters.
	}
	return { notes, verifications, autoDispatches, approvals };
}

function callWindow(agentDir: string, from: string, to: string) {
	const entries = readAgentCallLog(agentDir, 1000).filter((entry) => entry.at >= from && entry.at <= to);
	const failed = entries.filter((entry) => !entry.ok).length;
	const timeouts = entries.filter((entry) => /超时|timeout/i.test(entry.error ?? "")).length;
	const avg =
		entries.length > 0 ? Math.round(entries.reduce((sum, entry) => sum + entry.duration_ms, 0) / entries.length) : 0;
	return { total: entries.length, failed, timeouts, avg_ms: avg };
}

function correctionsSince(agentDir: string, from: string, to: string): number {
	return loadChatMessages(agentDir).filter(
		(message) =>
			message.author === "user" &&
			typeof message.at === "string" &&
			message.at >= from &&
			message.at <= to &&
			detectUserFeedback(message.text),
	).length;
}

function selfHistory(model: ReturnType<typeof loadSelf>, from: string): SelfMirror["recent_changes"] {
	if (!model) return [];
	const changes: SelfMirror["recent_changes"] = [];
	const push = (field: string, at: string, raw: string) => {
		if (!at || at < from) return;
		const preview = raw.replace(/\s+/g, " ").trim().slice(0, 120);
		changes.push({ at, field, label: FIELD_LABELS[field] ?? field, preview });
	};
	for (const entry of model.intro_history ?? []) push("intro", entry.at, entry.text);
	const lists: Array<[string, SelfListHistoryEntry[] | undefined]> = [
		["traits", model.traits_history],
		["values", model.values_history],
		["boundaries", model.boundaries_history],
		["voice", model.voice_history],
		["hobbies", model.hobbies_history],
		["limits", model.limits_history],
		["goals", model.goals_history],
	];
	for (const [field, history] of lists) {
		for (const entry of history ?? []) push(field, entry.at, (entry.items ?? []).join("；"));
	}
	return changes.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12);
}

export interface SelfOutcomeMetrics {
	from: string;
	to: string;
	days: number;
	user_corrections: number;
	notes_failed: number;
	notes_total: number;
	verifications_failed: number;
	verifications_total: number;
	failed_agent_calls: number;
	agent_calls_total: number;
	maintenance_failed: number;
	maintenance_total: number;
}

/** Normalized counts for an arbitrary window; used before/after a self change. */
export function collectSelfMetrics(agentDir: string, fromDate: Date, toDate: Date): SelfOutcomeMetrics {
	const from = fromDate.toISOString();
	const to = toDate.toISOString();
	const days = Math.max((toDate.getTime() - fromDate.getTime()) / DAY_MS, 1 / 24);
	let eventStats = {
		notes: { done: 0, failed: 0, blocked: 0, waiting_user: 0, total: 0 },
		verifications: { done: 0, blocked: 0, needs_user: 0, unknown: 0, total: 0 },
		autoDispatches: { launched: 0, failed: 0 },
		approvals: { approved: 0, rejected: 0 },
	};
	if (existsSync(join(getAssistantDir(agentDir), "state.db"))) {
		let store: AssistantStore | undefined;
		try {
			store = AssistantStore.open(agentDir);
			eventStats = eventWindow(store, from, to);
		} catch {
			// Missing DB or schema differences simply yield zeroed counters.
		} finally {
			try {
				store?.close();
			} catch {
				// Ignore close errors.
			}
		}
	}
	const calls = callWindow(agentDir, from, to);
	const maintenance = readShuiMaintenanceLog(agentDir, 500).filter((entry) => entry.at >= from && entry.at <= to);
	const verdictTotal =
		eventStats.verifications.done + eventStats.verifications.blocked + eventStats.verifications.needs_user;
	const verdictFailed = eventStats.verifications.blocked + eventStats.verifications.needs_user;
	return {
		from,
		to,
		days,
		user_corrections: correctionsSince(agentDir, from, to),
		notes_failed: eventStats.notes.failed + eventStats.notes.blocked,
		notes_total: eventStats.notes.total,
		verifications_failed: verdictFailed,
		verifications_total: verdictTotal,
		failed_agent_calls: calls.failed,
		agent_calls_total: calls.total,
		maintenance_failed: maintenance.filter((entry) => !entry.ok).length,
		maintenance_total: maintenance.length,
	};
}

export function buildSelfMirror(
	agentDir: string,
	now = new Date(),
	options: { days?: number; sinceLast?: Date } = {},
): SelfMirror {
	const days = Math.max(1, Math.round(options.days ?? 7));
	const fromDate = new Date(now.getTime() - days * DAY_MS);
	const from = fromDate.toISOString();
	const to = now.toISOString();
	const model = loadSelf(agentDir);
	let eventStats = {
		notes: { done: 0, failed: 0, blocked: 0, waiting_user: 0, total: 0 },
		verifications: { done: 0, blocked: 0, needs_user: 0, unknown: 0, total: 0 },
		autoDispatches: { launched: 0, failed: 0 },
		approvals: { approved: 0, rejected: 0 },
	};
	const store = (() => {
		try {
			return AssistantStore.open(agentDir);
		} catch {
			return undefined;
		}
	})();
	if (store) {
		try {
			eventStats = eventWindow(store, from, to);
		} finally {
			store.close();
		}
	}
	const calls = callWindow(agentDir, from, to);
	const maintenanceEntries = readShuiMaintenanceLog(agentDir, 200).filter(
		(entry) => entry.at >= from && entry.at <= to,
	);
	let lessonsLines = 0;
	try {
		const path = lessonsPath(agentDir);
		if (existsSync(path)) {
			lessonsLines = readFileSync(path, "utf8")
				.split("\n")
				.filter((line) => line.startsWith("- ")).length;
		}
	} catch {
		// Optional lessons file.
	}
	const recentChanges = selfHistory(model, from);
	const selfChanges = Object.entries(FIELD_LABELS).flatMap(([field, label]) => {
		const count = recentChanges.filter((change) => change.field === field).length;
		return count > 0 ? [{ field, label, count }] : [];
	});
	let sinceLast: SelfMirror["since_last"];
	if (options.sinceLast && Number.isFinite(options.sinceLast.getTime()) && options.sinceLast < now) {
		const lastFrom = options.sinceLast.toISOString();
		let verificationsNotDone = 0;
		let notesFailed = 0;
		let approvalsRejected = 0;
		const lastStore = (() => {
			try {
				return AssistantStore.open(agentDir);
			} catch {
				return undefined;
			}
		})();
		if (lastStore) {
			try {
				const lastEvents = eventWindow(lastStore, lastFrom, to);
				verificationsNotDone =
					lastEvents.verifications.blocked +
					lastEvents.verifications.needs_user +
					lastEvents.verifications.unknown;
				notesFailed = lastEvents.notes.failed + lastEvents.notes.blocked;
				approvalsRejected = lastEvents.approvals.rejected;
			} finally {
				lastStore.close();
			}
		}
		sinceLast = {
			from: lastFrom,
			user_corrections: correctionsSince(agentDir, lastFrom, to),
			verifications_not_done: verificationsNotDone + approvalsRejected,
			failed_agent_calls: callWindow(agentDir, lastFrom, to).failed + notesFailed,
		};
	}
	return {
		schema: 1,
		window_days: days,
		from,
		agent_notes: eventStats.notes,
		verifications: eventStats.verifications,
		auto_dispatches: eventStats.autoDispatches,
		approvals: eventStats.approvals,
		agent_calls: calls,
		user_corrections: correctionsSince(agentDir, from, to),
		maintenance: {
			total: maintenanceEntries.length,
			ok: maintenanceEntries.filter((entry) => entry.ok).length,
			failed: maintenanceEntries.filter((entry) => !entry.ok).length,
		},
		accumulation: {
			memory: loadShuiMemory(agentDir).length,
			experience: listExperience(agentDir).length,
			episodes: listEpisodes(agentDir).length,
			lessons_lines: lessonsLines,
		},
		self_changes: selfChanges,
		recent_changes: recentChanges,
		...(sinceLast ? { since_last: sinceLast } : {}),
	};
}

export function renderSelfMirror(mirror: SelfMirror, workAgent = DEFAULT_WORK_AGENT_NAME): string {
	const lines = [
		`最近 ${mirror.window_days} 天（镜子，不是评分或规则）：`,
		`- 自动任务回报：完成 ${mirror.agent_notes.done}，失败 ${mirror.agent_notes.failed}，阻塞 ${mirror.agent_notes.blocked}，等用户 ${mirror.agent_notes.waiting_user}`,
		`- 验收结果：通过 ${mirror.verifications.done}，阻塞 ${mirror.verifications.blocked}，需用户 ${mirror.verifications.needs_user}，无结论 ${mirror.verifications.unknown}`,
		`- ${workAgent}调用：${mirror.agent_calls.total} 次，失败/超时 ${mirror.agent_calls.failed}/${mirror.agent_calls.timeouts}，平均 ${(mirror.agent_calls.avg_ms / 1000).toFixed(1)}s；派发 ${mirror.auto_dispatches.launched} 启动 / ${mirror.auto_dispatches.failed} 失败`,
		`- 用户纠正 ${mirror.user_corrections} 次；维护回合 ${mirror.maintenance.total} 次（成功 ${mirror.maintenance.ok}，失败 ${mirror.maintenance.failed}）`,
		`- 积累：记忆 ${mirror.accumulation.memory} 条，经验 ${mirror.accumulation.experience} 条，共同经历 ${mirror.accumulation.episodes} 条，lessons ${mirror.accumulation.lessons_lines} 行`,
		mirror.self_changes.length > 0
			? `- 自我改动：${mirror.self_changes.map((item) => `${item.label} ${item.count}`).join("，")}`
			: "- 自我改动：无",
	];
	if (mirror.since_last) {
		const gap = mirror.since_last;
		lines.push(
			`- 上次自评以来：用户纠正 ${gap.user_corrections} 次，验收/审批未通过 ${gap.verifications_not_done} 次，Agent 失败 ${gap.failed_agent_calls} 次`,
		);
	}
	return lines.join("\n");
}

export function renderRecentSelfChanges(mirror: SelfMirror): string {
	if (mirror.recent_changes.length === 0) return "（最近没有改动）";
	return mirror.recent_changes
		.slice(0, 6)
		.map((change) => `- ${change.at.slice(0, 16).replace("T", " ")} ${change.label}：${change.preview}`)
		.join("\n");
}
