/**
 * Serialized read-modify-write for `self.json`.
 *
 * Multiple producers update the self model (review, mood, manual CLI). A named lock plus a
 * revision check keeps one producer from overwriting another producer's field changes.
 */

import { snapshotAssistantFile } from "./evolution-snapshots.ts";
import { acquireNamedLock } from "./locks.ts";
import { getSelfPath, loadSelf, type SelfModel, saveSelf } from "./self.ts";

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
		const listHistoryFields = [
			["traits", "traits_history"],
			["values", "values_history"],
			["boundaries", "boundaries_history"],
			["voice", "voice_history"],
			["hobbies", "hobbies_history"],
			["limits", "limits_history"],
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
			].slice(-12);
		}
		snapshotAssistantFile(agentDir, "self", getSelfPath(agentDir), `rev${current.revision}`);
		saveSelf(agentDir, draft);
		return { ok: true, model: draft, previous: current };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		lock.release();
	}
}

export type SelfRestorableField =
	| "intro"
	| "traits"
	| "values"
	| "boundaries"
	| "voice"
	| "hobbies"
	| "limits"
	| "goals";

/** Restore a field from the change history (latest prior value by default). */
export async function restoreSelfField(
	agentDir: string,
	field: SelfRestorableField,
	at?: string,
): Promise<SelfUpdateResult & { restored_from?: string }> {
	const current = loadSelf(agentDir);
	if (!current) return { ok: false, error: "self.json 不存在" };
	if (field === "intro") {
		const history = current.intro_history ?? [];
		const entry = at ? [...history].reverse().find((item) => item.at === at) : history.at(-1);
		if (!entry) return { ok: false, error: "没有可恢复的自我介绍历史" };
		const result = await updateSelf(agentDir, {
			owner: "manual",
			waitMs: 5000,
			mutate: (draft) => {
				draft.intro = entry.text;
			},
		});
		return { ...result, restored_from: entry.at };
	}
	const listHistory: Record<Exclude<SelfRestorableField, "intro">, { items: string[]; at: string }[] | undefined> = {
		traits: current.traits_history,
		values: current.values_history,
		boundaries: current.boundaries_history,
		voice: current.voice_history,
		hobbies: current.hobbies_history,
		limits: current.limits_history,
		goals: current.goals_history,
	};
	const labels: Record<Exclude<SelfRestorableField, "intro">, string> = {
		traits: "性格",
		values: "价值观",
		boundaries: "边界",
		voice: "说话方式",
		hobbies: "爱好",
		limits: "限制",
		goals: "目标",
	};
	const history = listHistory[field] ?? [];
	const entry = at ? [...history].reverse().find((item) => item.at === at) : history.at(-1);
	if (!entry) return { ok: false, error: `没有可恢复的${labels[field]}历史` };
	const result = await updateSelf(agentDir, {
		owner: "manual",
		waitMs: 5000,
		mutate: (draft) => {
			draft[field] = [...entry.items];
		},
	});
	return { ...result, restored_from: entry.at };
}
