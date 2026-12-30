/** Baseline and follow-up metrics for each self-model change, so evolution can be judged by outcomes. */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ulid } from "../time.ts";
import { listEvolutionSnapshotsDetailed } from "./evolution-snapshots.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import type { SelfModel } from "./self.ts";
import { collectSelfMetrics, type SelfOutcomeMetrics } from "./self-mirror.ts";

const DAY_MS = 24 * 60 * 60_000;
const BASELINE_DAYS = 7;
const AFTER_DAYS = 7;
const DEFAULT_MIN_AGE_HOURS = 6;
const MAX_CHECKS = 40;
const MAX_EVALUATIONS_PER_CHECK = 20;
const EVALUATION_MIN_INTERVAL_MS = 12 * 60 * 60_000;

const SELF_MODEL_FIELDS = [
	["narrative", "自述"],
	["intro", "自我介绍"],
	["embodiment", "形象"],
	["traits", "性格"],
	["values", "价值观"],
	["boundaries", "边界"],
	["voice", "说话方式"],
	["hobbies", "爱好"],
	["limits", "限制"],
	["goals", "目标"],
	["current_focus", "最近琢磨"],
	["open_questions", "开放问题"],
	["tensions", "矛盾"],
] as const;

const IDENTITY_FIELD = "identity" as const;
export type TrackedSelfField = (typeof SELF_MODEL_FIELDS)[number][0] | typeof IDENTITY_FIELD;
const FIELD_LABELS = new Map<string, string>([...SELF_MODEL_FIELDS, [IDENTITY_FIELD, "身份设定"]]);

export interface SelfChangeCheck {
	id: string;
	at: string;
	revision_before: number;
	revision_after: number;
	writer: string;
	fields: TrackedSelfField[];
	/** Pre-change identity snapshot name (for rollback). */
	identity_snapshot?: string;
	baseline: SelfOutcomeMetrics;
}

export type SelfChangeVerdict = "pending" | "worse" | "better" | "same";

export interface SelfChangeEvaluation {
	at: string;
	elapsed_hours: number;
	verdict: Exclude<SelfChangeVerdict, "pending">;
	summary: string;
	after: SelfOutcomeMetrics;
}

export interface SelfChangeEffect {
	check: SelfChangeCheck;
	fields: { field: string; label: string }[];
	compared: boolean;
	elapsed_hours: number;
	verdict: SelfChangeVerdict;
	before: SelfOutcomeMetrics;
	after: SelfOutcomeMetrics;
	summary: string;
	history: SelfChangeEvaluation[];
	worse: boolean;
	better: boolean;
	suggest_revert: boolean;
	snapshot_available: boolean;
	can_revert: boolean;
}

function checksPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "self-change-checks.json");
}

function evaluationsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "self-change-effects.json");
}

function loadEvaluationMap(agentDir: string): Record<string, SelfChangeEvaluation[]> {
	const path = evaluationsPath(agentDir);
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { evaluations?: unknown };
		if (!parsed?.evaluations || typeof parsed.evaluations !== "object" || Array.isArray(parsed.evaluations))
			return {};
		const map: Record<string, SelfChangeEvaluation[]> = {};
		for (const [id, value] of Object.entries(parsed.evaluations as Record<string, unknown>)) {
			if (!Array.isArray(value)) continue;
			const list: SelfChangeEvaluation[] = [];
			for (const raw of value) {
				if (!raw || typeof raw !== "object") continue;
				const entry = raw as Partial<SelfChangeEvaluation>;
				if (
					typeof entry.at !== "string" ||
					!Number.isFinite(Date.parse(entry.at)) ||
					(entry.verdict !== "worse" && entry.verdict !== "better" && entry.verdict !== "same") ||
					typeof entry.summary !== "string" ||
					!entry.after
				) {
					continue;
				}
				list.push({
					at: entry.at,
					elapsed_hours: typeof entry.elapsed_hours === "number" ? entry.elapsed_hours : 0,
					verdict: entry.verdict,
					summary: entry.summary,
					after: entry.after,
				});
			}
			if (list.length > 0) map[id] = list.slice(-MAX_EVALUATIONS_PER_CHECK);
		}
		return map;
	} catch {
		return {};
	}
}

function saveEvaluationMap(agentDir: string, map: Record<string, SelfChangeEvaluation[]>): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWriteFile(evaluationsPath(agentDir), `${JSON.stringify({ schema: 1, evaluations: map }, null, 2)}\n`);
}

export function isTrackedSelfField(field: string): field is TrackedSelfField {
	return FIELD_LABELS.has(field);
}

export function selfFieldLabel(field: string): string {
	return FIELD_LABELS.get(field) ?? field;
}

export function changedSelfFields(before: SelfModel, after: SelfModel): TrackedSelfField[] {
	const changed: TrackedSelfField[] = [];
	for (const [field] of SELF_MODEL_FIELDS) {
		if (JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null)) changed.push(field);
	}
	return changed;
}

export function loadSelfChangeChecks(agentDir: string): SelfChangeCheck[] {
	const path = checksPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { checks?: unknown } | unknown[];
		const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.checks) ? parsed.checks : [];
		const checks: SelfChangeCheck[] = [];
		for (const item of raw) {
			if (!item || typeof item !== "object") continue;
			const entry = item as Partial<SelfChangeCheck>;
			if (
				typeof entry.id !== "string" ||
				typeof entry.at !== "string" ||
				!Number.isFinite(Date.parse(entry.at)) ||
				typeof entry.revision_before !== "number" ||
				typeof entry.revision_after !== "number"
			) {
				continue;
			}
			const fields = Array.isArray(entry.fields)
				? entry.fields.filter(
						(field): field is TrackedSelfField => typeof field === "string" && isTrackedSelfField(field),
					)
				: [];
			if (fields.length === 0 || !entry.baseline) continue;
			checks.push({
				id: entry.id,
				at: entry.at,
				revision_before: entry.revision_before,
				revision_after: entry.revision_after,
				writer: typeof entry.writer === "string" ? entry.writer : "unknown",
				fields,
				...(typeof entry.identity_snapshot === "string" && entry.identity_snapshot.trim()
					? { identity_snapshot: entry.identity_snapshot.trim() }
					: {}),
				baseline: entry.baseline,
			});
		}
		return checks;
	} catch {
		return [];
	}
}

function saveSelfChangeChecks(agentDir: string, checks: SelfChangeCheck[]): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWriteFile(
		checksPath(agentDir),
		`${JSON.stringify({ schema: 1, checks: checks.slice(-MAX_CHECKS) }, null, 2)}\n`,
	);
}

/** Record a self update and the 7-day behavior baseline that preceded it. */
export function recordSelfChange(
	agentDir: string,
	input: {
		at: string;
		revisionBefore: number;
		revisionAfter: number;
		writer: string;
		fields: readonly TrackedSelfField[];
		identitySnapshot?: string;
	},
): SelfChangeCheck | undefined {
	if (input.fields.length === 0) return undefined;
	const atMs = Date.parse(input.at);
	if (!Number.isFinite(atMs)) return undefined;
	const at = new Date(atMs);
	const baseline = collectSelfMetrics(agentDir, new Date(atMs - BASELINE_DAYS * DAY_MS), at);
	const check: SelfChangeCheck = {
		id: `chg_${ulid()}`,
		at: at.toISOString(),
		revision_before: input.revisionBefore,
		revision_after: input.revisionAfter,
		writer: input.writer,
		fields: [...input.fields],
		...(input.identitySnapshot?.trim() ? { identity_snapshot: input.identitySnapshot.trim() } : {}),
		baseline,
	};
	const checks = loadSelfChangeChecks(agentDir);
	checks.push(check);
	saveSelfChangeChecks(agentDir, checks);
	return check;
}

/** Record an identity.md rewrite with the same baseline/effect tracking as self fields. */
export function recordIdentityChange(
	agentDir: string,
	input: { at: string; revision: number; writer: string; snapshot?: string; fields?: readonly TrackedSelfField[] },
): SelfChangeCheck | undefined {
	const fields = input.fields?.length ? input.fields : ([IDENTITY_FIELD] as const);
	return recordSelfChange(agentDir, {
		at: input.at,
		revisionBefore: input.revision,
		revisionAfter: input.revision,
		writer: input.writer,
		fields,
		...(input.snapshot ? { identitySnapshot: input.snapshot } : {}),
	});
}

function zeroMetrics(from: string, to: string): SelfOutcomeMetrics {
	return {
		from,
		to,
		days: 0,
		user_corrections: 0,
		notes_failed: 0,
		notes_total: 0,
		verifications_failed: 0,
		verifications_total: 0,
		failed_agent_calls: 0,
		agent_calls_total: 0,
		maintenance_failed: 0,
		maintenance_total: 0,
	};
}

function rate(failed: number, total: number): number {
	return total > 0 ? failed / total : 0;
}

function pct(value: number): string {
	return `${Math.round(value * 100)}%`;
}

function round1(value: number): string {
	return value.toFixed(1);
}

/** Compare each recent change's post-change window against its stored baseline. */
export function evaluateSelfChangeEffects(
	agentDir: string,
	now = new Date(),
	options: { limit?: number; minAgeHours?: number; persist?: boolean } = {},
): SelfChangeEffect[] {
	const checks = loadSelfChangeChecks(agentDir);
	const limit = Math.max(1, options.limit ?? 5);
	const evaluationMap = loadEvaluationMap(agentDir);
	const minAgeMs = Math.max(0, options.minAgeHours ?? DEFAULT_MIN_AGE_HOURS) * 60 * 60_000;
	const latestCheckId = checks.at(-1)?.id;
	let snapshots: ReturnType<typeof listEvolutionSnapshotsDetailed> | undefined;
	let identitySnapshots: ReturnType<typeof listEvolutionSnapshotsDetailed> | undefined;
	const snapshotAvailable = (check: SelfChangeCheck): boolean => {
		if (check.fields.includes(IDENTITY_FIELD)) {
			identitySnapshots ??= listEvolutionSnapshotsDetailed(agentDir, "identity");
			if (!check.identity_snapshot || !identitySnapshots.some((entry) => entry.name === check.identity_snapshot)) {
				return false;
			}
		}
		if (check.fields.some((field) => field !== IDENTITY_FIELD)) {
			snapshots ??= listEvolutionSnapshotsDetailed(agentDir, "self");
			if (!snapshots.some((entry) => entry.name.endsWith(`-rev${check.revision_before}.json`))) return false;
		}
		return true;
	};
	const effects: SelfChangeEffect[] = [];
	let evaluationChanged = false;
	for (const check of checks.slice(-limit).reverse()) {
		const atMs = Date.parse(check.at);
		if (!Number.isFinite(atMs)) continue;
		const elapsedMs = now.getTime() - atMs;
		const compared = elapsedMs >= minAgeMs;
		const afterEnd = Math.min(now.getTime(), atMs + AFTER_DAYS * DAY_MS);
		const after =
			compared && afterEnd > atMs
				? collectSelfMetrics(agentDir, new Date(atMs), new Date(afterEnd))
				: zeroMetrics(new Date(atMs).toISOString(), new Date(Math.max(atMs, afterEnd)).toISOString());
		const before = check.baseline;
		const beforeDays = Math.max(before.days, 1 / 24);
		const afterDays = Math.max(after.days, 1 / 24);
		const beforeCorrRate = before.user_corrections / beforeDays;
		const afterCorrRate = after.user_corrections / afterDays;
		const beforeV = rate(before.verifications_failed, before.verifications_total);
		const afterV = rate(after.verifications_failed, after.verifications_total);
		const beforeCalls = rate(before.failed_agent_calls, before.agent_calls_total);
		const afterCalls = rate(after.failed_agent_calls, after.agent_calls_total);
		const beforeNotes = rate(before.notes_failed, before.notes_total);
		const afterNotes = rate(after.notes_failed, after.notes_total);
		const beforeMaint = rate(before.maintenance_failed, before.maintenance_total);
		const afterMaint = rate(after.maintenance_failed, after.maintenance_total);
		let worse = false;
		let better = false;
		if (compared) {
			if (after.user_corrections > 0 && afterCorrRate - beforeCorrRate >= 0.5) worse = true;
			if (before.user_corrections > 0 && beforeCorrRate - afterCorrRate >= 0.5) better = true;
			if (after.verifications_total >= 2) {
				const delta = afterV - beforeV;
				if (delta >= 0.25) worse = true;
				else if (delta <= -0.25) better = true;
			}
			if (after.agent_calls_total >= 3) {
				const delta = afterCalls - beforeCalls;
				if (delta >= 0.2) worse = true;
				else if (delta <= -0.2) better = true;
			}
			if (after.notes_total >= 2) {
				const delta = afterNotes - beforeNotes;
				if (delta >= 0.25) worse = true;
				else if (delta <= -0.25) better = true;
			}
			if (after.maintenance_total >= 2) {
				const delta = afterMaint - beforeMaint;
				if (delta >= 0.25) worse = true;
				else if (delta <= -0.25) better = true;
			}
		}
		const parts = [`用户纠正 ${round1(beforeCorrRate)}→${round1(afterCorrRate)} 次/天`];
		if (after.verifications_total > 0) {
			parts.push(`验收未通过 ${pct(beforeV)}→${pct(afterV)}`);
		}
		if (after.agent_calls_total > 0) parts.push(`Agent 失败率 ${pct(beforeCalls)}→${pct(afterCalls)}`);
		if (after.notes_total > 0) parts.push(`自动任务失败率 ${pct(beforeNotes)}→${pct(afterNotes)}`);
		if (after.maintenance_total > 0) parts.push(`维护失败率 ${pct(beforeMaint)}→${pct(afterMaint)}`);
		const elapsedHours = Math.round(Math.max(0, elapsedMs) / 36_000) / 100;
		const verdict: SelfChangeVerdict = !compared ? "pending" : worse ? "worse" : better ? "better" : "same";
		const summary = compared
			? parts.join("；")
			: elapsedMs <= 0
				? "尚未到观察期"
				: `改动后观察中（已过 ${round1(elapsedHours)} 小时，满 ${round1(minAgeMs / 3_600_000)} 小时后再评估）`;
		const suggestRevert = compared && worse && check.id === latestCheckId;
		const available = snapshotAvailable(check);
		const effect: SelfChangeEffect = {
			check,
			fields: check.fields.map((field) => ({ field, label: FIELD_LABELS.get(field) ?? field })),
			compared,
			elapsed_hours: elapsedHours,
			verdict,
			before,
			after,
			summary,
			history: [...(evaluationMap[check.id] ?? [])],
			worse,
			better,
			suggest_revert: suggestRevert,
			snapshot_available: available,
			can_revert: suggestRevert && available,
		};
		if (compared && verdict !== "pending" && options.persist !== false) {
			const history = effect.history;
			const last = history.at(-1);
			const lastAt = last ? Date.parse(last.at) : Number.NaN;
			const due =
				!last ||
				last.verdict !== verdict ||
				!Number.isFinite(lastAt) ||
				now.getTime() - lastAt >= EVALUATION_MIN_INTERVAL_MS;
			if (due) {
				const snapshot: SelfChangeEvaluation = {
					at: now.toISOString(),
					elapsed_hours: elapsedHours,
					verdict,
					summary,
					after,
				};
				const next = [...history, snapshot].slice(-MAX_EVALUATIONS_PER_CHECK);
				evaluationMap[check.id] = next;
				effect.history = next;
				evaluationChanged = true;
			}
		}
		effects.push(effect);
	}
	if (evaluationChanged) {
		const activeIds = new Set(checks.map((check) => check.id));
		for (const id of Object.keys(evaluationMap)) {
			if (!activeIds.has(id)) delete evaluationMap[id];
		}
		saveEvaluationMap(agentDir, evaluationMap);
	}
	return effects;
}
