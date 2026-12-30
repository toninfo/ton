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
		draft.updated_at = new Date().toISOString();
		if (draft.intro !== current.intro && draft.intro.trim()) {
			draft.intro_updated_at = draft.updated_at;
			draft.intro_history = [...(current.intro_history ?? []), { at: draft.updated_at, text: draft.intro }].slice(
				-50,
			);
		}
		if (JSON.stringify(draft.traits) !== JSON.stringify(current.traits)) {
			draft.traits_history = [
				...(current.traits_history ?? []),
				{ at: draft.updated_at, items: [...draft.traits] },
			].slice(-50);
		}
		if (JSON.stringify(draft.values) !== JSON.stringify(current.values)) {
			draft.values_history = [
				...(current.values_history ?? []),
				{ at: draft.updated_at, items: [...draft.values] },
			].slice(-50);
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
