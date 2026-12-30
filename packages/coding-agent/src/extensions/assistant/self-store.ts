/**
 * Serialized read-modify-write for `self.json`.
 *
 * Multiple producers update the self model (review, mood, manual CLI). A named lock plus a
 * revision check keeps one producer from overwriting another producer's field changes.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import {
	listEvolutionSnapshotsDetailed,
	restoreEvolutionSnapshot,
	snapshotAssistantFile,
} from "./evolution-snapshots.ts";
import { acquireNamedLock } from "./locks.ts";
import { getIdentityPath } from "./paths.ts";
import { markPortraitStale } from "./portrait-flags.ts";
import { getSelfPath, loadSelf, type SelfModel, saveSelf } from "./self.ts";
import {
	changedSelfFields,
	isTrackedSelfField,
	recordIdentityChange,
	recordSelfChange,
	type SelfChangeCheck,
	type TrackedSelfField,
} from "./self-change-checks.ts";

export type SelfWriter = "review" | "mood" | "manual" | "seed";

export interface SelfUpdateOptions {
	owner: SelfWriter;
	mutate: (draft: SelfModel, current: SelfModel) => void;
	/** Reject if the file changed after the caller read this revision. */
	expectedRevision?: number;
	/** Optional reason recorded for goal additions/removals. */
	reason?: string;
	waitMs?: number;
	maxAgeMs?: number;
}

export interface SelfUpdateResult {
	ok: boolean;
	model?: SelfModel;
	previous?: SelfModel;
	conflict?: boolean;
	error?: string;
}

export async function updateSelf(agentDir: string, options: SelfUpdateOptions): Promise<SelfUpdateResult> {
	const lock = await acquireNamedLock(
		agentDir,
		"self",
		{ owner: options.owner },
		options.waitMs ?? 0,
		options.maxAgeMs ?? 45 * 60_000,
	);
	if (!lock) return { ok: false, error: "self update is busy" };
	try {
		const current = loadSelf(agentDir);
		if (!current) return { ok: false, error: "self.json 不存在" };
		if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
			return { ok: false, conflict: true, error: "self.json revision changed" };
		}
		const draft = structuredClone(current);
		options.mutate(draft, current);
		const changedFields = changedSelfFields(current, draft);
		draft.revision = current.revision + 1;
		const previousUpdated = Date.parse(current.updated_at);
		const nextUpdated = Number.isFinite(previousUpdated) ? Math.max(Date.now(), previousUpdated + 1) : Date.now();
		draft.updated_at = new Date(nextUpdated).toISOString();
		if (draft.intro !== current.intro && draft.intro.trim()) {
			draft.intro_updated_at = draft.updated_at;
			draft.intro_history = [...(current.intro_history ?? []), { at: draft.updated_at, text: draft.intro }].slice(
				-50,
			);
		}
		const textHistoryFields = [
			["embodiment", "embodiment_history"],
			["current_focus", "current_focus_history"],
		] as const;
		for (const [field, historyKey] of textHistoryFields) {
			const before = current[field] ?? "";
			const after = draft[field] ?? "";
			if (after !== before && after.trim()) {
				draft[historyKey] = [
					...(current[historyKey] ?? []),
					{ at: draft.updated_at, text: after.slice(0, 2000) },
				].slice(-50);
			}
		}
		const listHistoryFields = [
			["traits", "traits_history"],
			["values", "values_history"],
			["boundaries", "boundaries_history"],
			["voice", "voice_history"],
			["hobbies", "hobbies_history"],
			["limits", "limits_history"],
			["open_questions", "open_questions_history"],
			["tensions", "tensions_history"],
			["goals", "goals_history"],
		] as const;
		for (const [field, historyKey] of listHistoryFields) {
			const before = current[field] ?? [];
			const after = draft[field] ?? [];
			if (JSON.stringify(after) !== JSON.stringify(before)) {
				draft[historyKey] = [...(current[historyKey] ?? []), { at: draft.updated_at, items: [...after] }].slice(
					-50,
				);
			}
		}
		const previousGoals = current.goals ?? [];
		const nextGoals = draft.goals ?? [];
		if (JSON.stringify(previousGoals) !== JSON.stringify(nextGoals)) {
			const before = new Set(previousGoals);
			const after = new Set(nextGoals);
			const reason = options.reason?.trim().slice(0, 300);
			const changes = [
				...nextGoals
					.filter((goal) => !before.has(goal))
					.map((text) => ({
						at: draft.updated_at,
						text,
						change: "added" as const,
						...(reason ? { reason } : {}),
					})),
				...previousGoals
					.filter((goal) => !after.has(goal))
					.map((text) => ({
						at: draft.updated_at,
						text,
						change: "abandoned" as const,
						...(reason ? { reason } : {}),
					})),
			];
			if (changes.length > 0) {
				draft.goal_history = [...(current.goal_history ?? []), ...changes].slice(-50);
			}
		}
		if (draft.narrative !== current.narrative && draft.narrative.trim()) {
			draft.narrative_history = [
				...(draft.narrative_history ?? current.narrative_history ?? []),
				{ at: draft.updated_at, text: draft.narrative.slice(0, 2000) },
			].slice(-50);
		}
		snapshotAssistantFile(agentDir, "self", getSelfPath(agentDir), `rev${current.revision}`);
		saveSelf(agentDir, draft);
		if (changedFields.includes("embodiment")) {
			try {
				markPortraitStale(agentDir, "self", new Date(draft.updated_at));
			} catch {
				// Portrait flag is best effort.
			}
		}
		if (changedFields.length > 0) {
			try {
				recordSelfChange(agentDir, {
					at: draft.updated_at,
					revisionBefore: current.revision,
					revisionAfter: draft.revision,
					writer: options.owner,
					fields: changedFields,
				});
			} catch {
				// Change tracking is best effort; the self update itself already succeeded.
			}
		}
		return { ok: true, model: draft, previous: current };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		lock.release();
	}
}

export type SelfRestorableField =
	| "intro"
	| "narrative"
	| "embodiment"
	| "current_focus"
	| "traits"
	| "values"
	| "boundaries"
	| "voice"
	| "hobbies"
	| "limits"
	| "open_questions"
	| "tensions"
	| "goals";

const SELF_FIELD_LABELS: Record<SelfRestorableField, string> = {
	intro: "自我介绍",
	narrative: "自述",
	embodiment: "形象",
	current_focus: "最近琢磨",
	traits: "性格",
	values: "价值观",
	boundaries: "边界",
	voice: "说话方式",
	hobbies: "爱好",
	limits: "限制",
	open_questions: "开放问题",
	tensions: "矛盾",
	goals: "目标",
};

const SELF_TEXT_FIELDS = ["intro", "narrative", "embodiment", "current_focus"] as const;

/** Restore a field from the change history (latest prior value by default). */
export async function restoreSelfField(
	agentDir: string,
	field: SelfRestorableField,
	at?: string,
): Promise<SelfUpdateResult & { restored_from?: string }> {
	const current = loadSelf(agentDir);
	if (!current) return { ok: false, error: "self.json 不存在" };
	if ((SELF_TEXT_FIELDS as readonly string[]).includes(field)) {
		const textHistory: Record<(typeof SELF_TEXT_FIELDS)[number], { at: string; text: string }[] | undefined> = {
			intro: current.intro_history,
			narrative: current.narrative_history,
			embodiment: current.embodiment_history,
			current_focus: current.current_focus_history,
		};
		const history = textHistory[field as (typeof SELF_TEXT_FIELDS)[number]] ?? [];
		const entry = at ? [...history].reverse().find((item) => item.at === at) : history.at(-1);
		if (!entry) return { ok: false, error: `没有可恢复的${SELF_FIELD_LABELS[field]}历史` };
		const result = await updateSelf(agentDir, {
			owner: "manual",
			waitMs: 5000,
			mutate: (draft) => {
				(draft as unknown as Record<string, unknown>)[field] = entry.text;
			},
		});
		return { ...result, restored_from: entry.at };
	}
	const listHistory: Record<
		Exclude<SelfRestorableField, (typeof SELF_TEXT_FIELDS)[number]>,
		{ items: string[]; at: string }[] | undefined
	> = {
		traits: current.traits_history,
		values: current.values_history,
		boundaries: current.boundaries_history,
		voice: current.voice_history,
		hobbies: current.hobbies_history,
		limits: current.limits_history,
		open_questions: current.open_questions_history,
		tensions: current.tensions_history,
		goals: current.goals_history,
	};
	const history = listHistory[field as Exclude<SelfRestorableField, (typeof SELF_TEXT_FIELDS)[number]>] ?? [];
	const entry = at ? [...history].reverse().find((item) => item.at === at) : history.at(-1);
	if (!entry) return { ok: false, error: `没有可恢复的${SELF_FIELD_LABELS[field]}历史` };
	const result = await updateSelf(agentDir, {
		owner: "manual",
		waitMs: 5000,
		mutate: (draft) => {
			(draft as unknown as Record<string, unknown>)[field] = [...entry.items];
		},
	});
	return { ...result, restored_from: entry.at };
}

/**
 * Roll back selected fields of one self update from the pre-change snapshot (`rev<n>`), leaving
 * everything changed later (mood, later edits) untouched.
 */
export async function restoreSelfRevision(
	agentDir: string,
	revision: number,
	fields: readonly string[],
): Promise<SelfUpdateResult & { restored_from?: string; restored_fields?: string[] }> {
	const entries = listEvolutionSnapshotsDetailed(agentDir, "self");
	const chosen = entries.find((entry) => entry.name.endsWith(`-rev${revision}.json`));
	if (!chosen) return { ok: false, error: `找不到 revision ${revision} 的快照` };
	let snapshot: Record<string, unknown>;
	try {
		const parsed = JSON.parse(readFileSync(chosen.path, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
		snapshot = parsed as Record<string, unknown>;
	} catch {
		return { ok: false, error: "快照文件损坏，无法回滚" };
	}
	const restoreFields = fields.filter(
		(field): field is TrackedSelfField => field !== "identity" && isTrackedSelfField(field),
	);
	if (restoreFields.length === 0) return { ok: false, error: "没有可回滚的字段" };
	const result = await updateSelf(agentDir, {
		owner: "manual",
		waitMs: 5000,
		mutate: (draft) => {
			const target = draft as unknown as Record<string, unknown>;
			for (const field of restoreFields) {
				const value = snapshot[field];
				if (typeof value === "string" || Array.isArray(value)) target[field] = structuredClone(value);
			}
		},
	});
	return { ...result, restored_from: chosen.name, restored_fields: restoreFields };
}

/** Restore all fields recorded by one self change (identity snapshot and/or self-model fields). */
export async function restoreSelfChange(
	agentDir: string,
	check: Pick<SelfChangeCheck, "revision_before" | "fields" | "identity_snapshot">,
): Promise<SelfUpdateResult & { restored_from?: string; restored_fields?: string[] }> {
	const restoredFields: string[] = [];
	let restoredFrom: string | undefined;
	if (check.fields.includes("identity")) {
		if (!check.identity_snapshot) return { ok: false, error: "没有身份设定改动前的快照" };
		const identityPath = getIdentityPath(agentDir);
		let beforeSnapshot: string | undefined;
		if (existsSync(identityPath)) {
			const snap = snapshotAssistantFile(agentDir, "identity", identityPath, "pre-rollback");
			if (snap) beforeSnapshot = basename(snap);
		}
		try {
			const restored = restoreEvolutionSnapshot(agentDir, "identity", check.identity_snapshot);
			restoredFields.push("identity");
			restoredFrom = restored.restored_from;
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		const current = loadSelf(agentDir);
		recordIdentityChange(agentDir, {
			at: new Date().toISOString(),
			revision: current?.revision ?? 0,
			writer: "manual",
			...(beforeSnapshot ? { snapshot: beforeSnapshot } : {}),
		});
	}
	const selfFields = check.fields.filter((field) => field !== "identity");
	if (selfFields.length > 0) {
		const result = await restoreSelfRevision(agentDir, check.revision_before, selfFields);
		if (!result.ok) return result;
		restoredFields.push(...(result.restored_fields ?? selfFields));
		restoredFrom = restoredFrom ?? result.restored_from;
	}
	if (restoredFields.length === 0) return { ok: false, error: "没有可回滚的字段" };
	return {
		ok: true,
		...(restoredFrom ? { restored_from: restoredFrom } : {}),
		restored_fields: restoredFields,
	};
}
