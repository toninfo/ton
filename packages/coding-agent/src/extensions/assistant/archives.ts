/** Read-only views and restore operations for Shui's archived memories, rules, notes and moments. */

import { loadEpisodesArchive, restoreAllEpisodesFromArchive, restoreEpisodeFromArchive } from "./episodes.ts";
import { loadExperienceArchive, restoreAllExperienceFromArchive, restoreExperienceFromArchive } from "./experience.ts";
import { loadArchivedMomentHistory } from "./moment.ts";
import { loadFailedFeedback } from "./shui-feedback.ts";
import { loadShuiMemoryArchive, restoreAllShuiMemoryFromArchive, restoreShuiMemoryFromArchive } from "./shui-memory.ts";
import { loadShuiNotesArchive, restoreAllShuiNotesFromArchive, restoreShuiNoteFromArchive } from "./shui-notes.ts";

export const ARCHIVE_KINDS = ["memory", "experience", "notes", "episodes", "moments", "feedback"] as const;
export type ArchiveKind = (typeof ARCHIVE_KINDS)[number];

const ARCHIVE_LABELS: Record<ArchiveKind, string> = {
	memory: "长期记忆",
	experience: "经验规则",
	notes: "私人笔记",
	episodes: "共同经历",
	moments: "形象日记",
	feedback: "失败反馈",
};

export function isArchiveKind(value: string): value is ArchiveKind {
	return (ARCHIVE_KINDS as readonly string[]).includes(value);
}

export interface ArchiveItemView {
	id: string;
	at: string;
	label?: string;
	text: string;
	reason?: string;
	restorable: boolean;
}

export interface ArchiveCategoryView {
	kind: ArchiveKind;
	label: string;
	total: number;
	items: ArchiveItemView[];
	restorable: boolean;
}

export interface ArchiveOverview {
	schema: 1;
	categories: ArchiveCategoryView[];
}

const RESTORABLE_KINDS = new Set<ArchiveKind>(["memory", "experience", "notes", "episodes"]);

export function archiveOverview(agentDir: string, options: { kind?: string; limit?: number } = {}): ArchiveOverview {
	const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50) || 50));
	const filter = options.kind?.trim();
	if (filter && !isArchiveKind(filter)) throw new Error(`unknown archive kind: ${filter}`);
	const categories: ArchiveCategoryView[] = [];
	const add = (kind: ArchiveKind, items: ArchiveItemView[]) => {
		if (filter && filter !== kind) return;
		const sorted = [...items].sort((a, b) => b.at.localeCompare(a.at));
		categories.push({
			kind,
			label: ARCHIVE_LABELS[kind],
			total: sorted.length,
			items: sorted.slice(0, limit),
			restorable: RESTORABLE_KINDS.has(kind),
		});
	};
	add(
		"memory",
		loadShuiMemoryArchive(agentDir).map((entry) => ({
			id: entry.id,
			at: entry.at,
			label: entry.kind,
			text: entry.text,
			...(entry.archive_reason ? { reason: entry.archive_reason } : {}),
			restorable: true,
		})),
	);
	add(
		"experience",
		loadExperienceArchive(agentDir).map((entry) => ({
			id: entry.id,
			at: entry.updated_at || entry.created_at,
			label: entry.source,
			text: entry.text,
			...(entry.archive_reason ? { reason: entry.archive_reason } : {}),
			restorable: true,
		})),
	);
	add(
		"notes",
		loadShuiNotesArchive(agentDir).map((entry) => ({
			id: entry.id,
			at: entry.at,
			label: entry.kind,
			text: entry.text,
			...(entry.archive_reason ? { reason: entry.archive_reason } : {}),
			restorable: true,
		})),
	);
	add(
		"episodes",
		loadEpisodesArchive(agentDir).map((entry) => ({
			id: entry.id,
			at: entry.at,
			label: entry.source,
			text: `${entry.title}｜${entry.text}`,
			...(entry.archive_reason ? { reason: entry.archive_reason } : {}),
			restorable: true,
		})),
	);
	add(
		"moments",
		loadArchivedMomentHistory(agentDir).map((entry) => ({
			id: entry.id,
			at: entry.at,
			label: entry.duty === "on" ? "上班" : "不在岗",
			text: [entry.activity, entry.narrative].filter(Boolean).join("｜"),
			restorable: false,
		})),
	);
	add(
		"feedback",
		loadFailedFeedback(agentDir).map((entry) => ({
			id: entry.id,
			at: entry.failed_at || entry.at,
			label: "反馈",
			text: entry.feedback,
			...(entry.last_error ? { reason: entry.last_error } : {}),
			restorable: false,
		})),
	);
	return { schema: 1, categories };
}

export function restoreArchiveEntry(
	agentDir: string,
	kind: string,
	id: string,
): { schema: 1; ok: boolean; kind: string; id: string; error?: string } {
	const key = id.trim();
	if (!isArchiveKind(kind)) return { schema: 1, ok: false, kind, id: key, error: `未知归档类型：${kind}` };
	if (!RESTORABLE_KINDS.has(kind)) {
		return { schema: 1, ok: false, kind, id: key, error: "这类归档不能单独恢复" };
	}
	if (!key) return { schema: 1, ok: false, kind, id: key, error: "缺少归档条目 id" };
	const restored =
		kind === "memory"
			? restoreShuiMemoryFromArchive(agentDir, key)
			: kind === "experience"
				? restoreExperienceFromArchive(agentDir, key)
				: kind === "notes"
					? restoreShuiNoteFromArchive(agentDir, key)
					: restoreEpisodeFromArchive(agentDir, key);
	if (!restored) return { schema: 1, ok: false, kind, id: key, error: "归档中没有找到这条记录" };
	return { schema: 1, ok: true, kind, id: key };
}

export function restoreAllArchiveEntries(
	agentDir: string,
	kind: string,
): { schema: 1; ok: boolean; kind: string; restored: number; error?: string } {
	if (!isArchiveKind(kind)) return { schema: 1, ok: false, kind, restored: 0, error: `未知归档类型：${kind}` };
	if (!RESTORABLE_KINDS.has(kind)) {
		return { schema: 1, ok: false, kind, restored: 0, error: "这类归档不能整类恢复" };
	}
	const restored =
		kind === "memory"
			? restoreAllShuiMemoryFromArchive(agentDir)
			: kind === "experience"
				? restoreAllExperienceFromArchive(agentDir)
				: kind === "notes"
					? restoreAllShuiNotesFromArchive(agentDir)
					: restoreAllEpisodesFromArchive(agentDir);
	return { schema: 1, ok: true, kind, restored };
}
