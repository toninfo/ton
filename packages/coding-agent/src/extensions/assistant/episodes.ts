/** Relationship/episodic memory: concrete shared moments and feelings, not just facts or rules. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { ulid } from "../time.ts";
import { snapshotAssistantFile } from "./evolution-snapshots.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import { retrievalTerms, scoreRetrieval } from "./shui-retrieval.ts";
import { semanticScoreText } from "./shui-semantic.ts";
import { textSimilarity } from "./text-similarity.ts";
import { isRecord, str } from "./util.ts";

const MAX_EPISODES = 200;
const MAX_EPISODE_ARCHIVE = 500;
const MAX_TEXT = 1000;

export interface EpisodeEntry {
	id: string;
	at: string;
	title: string;
	text: string;
	people?: string[];
	feeling?: string;
	source: "chat" | "feedback" | "manual" | "review";
	evidence?: string[];
}

export interface ArchivedEpisodeEntry extends EpisodeEntry {
	archived_at: string;
	archive_reason: string;
}

export function episodesPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "episodes.json");
}

export function episodesArchivePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "episodes-archive.json");
}

export function loadEpisodesArchive(agentDir: string): ArchivedEpisodeEntry[] {
	const path = episodesArchivePath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || !Array.isArray(raw.entries)) return [];
		return raw.entries as ArchivedEpisodeEntry[];
	} catch {
		return [];
	}
}

function writeEpisodesArchive(agentDir: string, entries: ArchivedEpisodeEntry[]): void {
	atomicWriteFile(
		episodesArchivePath(agentDir),
		`${JSON.stringify({ schema: 1, entries: entries.slice(-MAX_EPISODE_ARCHIVE) }, null, 2)}\n`,
	);
}

function appendEpisodesArchive(agentDir: string, entries: EpisodeEntry[], reason: string): void {
	if (entries.length === 0) return;
	const existing = loadEpisodesArchive(agentDir);
	const seen = new Set(existing.map((entry) => entry.id));
	const now = new Date().toISOString();
	const next = [...existing];
	for (const entry of entries) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		next.push({ ...entry, archived_at: now, archive_reason: reason });
	}
	writeEpisodesArchive(agentDir, next);
}

function asList(value: unknown, max = 10, maxChars = 80): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const list = value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim().slice(0, maxChars))
		.slice(0, max);
	return list.length > 0 ? list : undefined;
}

export function listEpisodes(agentDir: string): EpisodeEntry[] {
	const path = episodesPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || !Array.isArray(raw.entries)) return [];
		return raw.entries
			.filter((entry): entry is Record<string, unknown> => isRecord(entry))
			.map((entry) => {
				const source: EpisodeEntry["source"] =
					entry.source === "chat" || entry.source === "feedback" || entry.source === "review"
						? entry.source
						: "manual";
				return {
					id: str(entry.id).trim() || `ep_${ulid(new Date(str(entry.at) || Date.now()))}`,
					at: str(entry.at) || new Date(0).toISOString(),
					title: str(entry.title).replace(/\s+/g, " ").trim().slice(0, 120),
					text: str(entry.text).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT),
					...(asList(entry.people) ? { people: asList(entry.people) } : {}),
					...(str(entry.feeling).trim() ? { feeling: str(entry.feeling).trim().slice(0, 200) } : {}),
					source,
					...(asList(entry.evidence, 20, 200) ? { evidence: asList(entry.evidence, 20, 200) } : {}),
				};
			})
			.filter((entry) => entry.text.length > 0)
			.slice(-MAX_EPISODES);
	} catch {
		return [];
	}
}

function saveEpisodes(agentDir: string, entries: EpisodeEntry[], snapshotLabel = ""): void {
	const path = episodesPath(agentDir);
	const overflow = entries.length > MAX_EPISODES ? entries.slice(0, entries.length - MAX_EPISODES) : [];
	const active = entries.slice(-MAX_EPISODES);
	if (snapshotLabel) snapshotAssistantFile(agentDir, "episodes", path, snapshotLabel);
	if (overflow.length > 0) appendEpisodesArchive(agentDir, overflow, "overflow");
	atomicWriteFile(path, `${JSON.stringify({ schema: 1, entries: active }, null, 2)}\n`);
}

export function recordEpisode(
	agentDir: string,
	input: {
		title: string;
		text: string;
		people?: string[];
		feeling?: string;
		source?: EpisodeEntry["source"];
		evidence?: string[];
		now?: Date;
	},
): { entry: EpisodeEntry; added: boolean } {
	const now = input.now ?? new Date();
	const title = input.title.replace(/\s+/g, " ").trim().slice(0, 120) || "一件小事";
	const text = input.text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
	if (!text) throw new Error("经历内容不能为空");
	const entries = listEpisodes(agentDir);
	const duplicate = entries.slice(-20).find((entry) => entry.text === text);
	if (duplicate) return { entry: duplicate, added: false };
	const entry: EpisodeEntry = {
		id: `ep_${ulid(now)}`,
		at: now.toISOString(),
		title,
		text,
		...(asList(input.people) ? { people: asList(input.people) } : {}),
		...(input.feeling?.trim() ? { feeling: input.feeling.trim().slice(0, 200) } : {}),
		source: input.source ?? "manual",
		...(asList(input.evidence, 20, 200) ? { evidence: asList(input.evidence, 20, 200) } : {}),
	};
	entries.push(entry);
	saveEpisodes(agentDir, entries, "record");
	return { entry, added: true };
}

export interface EpisodesCleanupResult {
	merged: number;
	remaining: number;
}

/** Merge near-duplicate episodes about the same people, keeping the newer entry and evidence. */
export function consolidateEpisodes(agentDir: string, options: { similarity?: number } = {}): EpisodesCleanupResult {
	const similarity = options.similarity ?? 0.65;
	const entries = listEpisodes(agentDir);
	if (entries.length === 0) return { merged: 0, remaining: 0 };
	const peopleKey = (entry: EpisodeEntry): string =>
		JSON.stringify(
			[...(entry.people ?? [])]
				.map((person) => person.trim())
				.filter(Boolean)
				.sort(),
		);
	const groups: EpisodeEntry[][] = [];
	for (const entry of entries) {
		const key = peopleKey(entry);
		const group = groups.find(
			(candidate) =>
				peopleKey(candidate[0] as EpisodeEntry) === key &&
				candidate.some((member) => textSimilarity(member.text, entry.text) >= similarity),
		);
		if (group) group.push(entry);
		else groups.push([entry]);
	}
	const duplicates: EpisodeEntry[] = [];
	const mergedEntries = groups.map((members) => {
		if (members.length === 1) return members[0] as EpisodeEntry;
		const sorted = [...members].sort((a, b) => b.at.localeCompare(a.at) || b.text.length - a.text.length);
		const base = sorted[0] as EpisodeEntry;
		duplicates.push(...members.filter((entry) => entry.id !== base.id));
		return {
			...base,
			evidence: [...new Set(members.flatMap((entry) => entry.evidence ?? []))].slice(-20),
		};
	});
	const merged = entries.length - mergedEntries.length;
	if (merged > 0) {
		saveEpisodes(agentDir, mergedEntries, "consolidate");
		appendEpisodesArchive(agentDir, duplicates, "duplicate");
	}
	return { merged, remaining: mergedEntries.length };
}

/** Move one archived episode back into the active file. */
export function restoreEpisodeFromArchive(agentDir: string, id: string): EpisodeEntry | undefined {
	const key = id.trim();
	if (!key) return undefined;
	const archive = loadEpisodesArchive(agentDir);
	const index = archive.findIndex((entry) => entry.id === key);
	if (index < 0) return undefined;
	const [raw] = archive.splice(index, 1);
	if (!raw) return undefined;
	const { archived_at: _archivedAt, archive_reason: _archiveReason, ...entry } = raw;
	const entries = listEpisodes(agentDir);
	if (!entries.some((item) => item.id === entry.id)) entries.push(entry);
	const overflow = entries.length > MAX_EPISODES ? entries.slice(0, entries.length - MAX_EPISODES) : [];
	saveEpisodes(agentDir, entries.slice(-MAX_EPISODES), "restore-archive");
	const nextArchive = [...archive];
	for (const moved of overflow) {
		if (!nextArchive.some((item) => item.id === moved.id)) {
			nextArchive.push({ ...moved, archived_at: new Date().toISOString(), archive_reason: "overflow" });
		}
	}
	writeEpisodesArchive(agentDir, nextArchive);
	return entry;
}

/** Restore all archived episodes back into the active file. */
export function restoreAllEpisodesFromArchive(agentDir: string): number {
	const archive = loadEpisodesArchive(agentDir);
	if (archive.length === 0) return 0;
	const entries = listEpisodes(agentDir);
	for (const raw of archive) {
		if (entries.some((item) => item.id === raw.id)) continue;
		const { archived_at: _archivedAt, archive_reason: _archiveReason, ...entry } = raw;
		entries.push(entry);
	}
	const overflow = entries.length > MAX_EPISODES ? entries.slice(0, entries.length - MAX_EPISODES) : [];
	saveEpisodes(agentDir, entries.slice(-MAX_EPISODES), "restore-archive");
	writeEpisodesArchive(
		agentDir,
		overflow.map((entry) => ({ ...entry, archived_at: new Date().toISOString(), archive_reason: "overflow" })),
	);
	return archive.length;
}

export function removeEpisode(agentDir: string, id: string): boolean {
	const key = id.trim();
	if (!key) return false;
	const entries = listEpisodes(agentDir);
	const filtered = entries.filter((entry) => entry.id !== key);
	if (filtered.length === entries.length) return false;
	saveEpisodes(agentDir, filtered, "remove");
	return true;
}

export function episodeSemanticText(entry: Pick<EpisodeEntry, "title" | "text" | "people" | "feeling">): string {
	return [entry.title, entry.feeling ?? "", ...(entry.people ?? []), entry.text].filter(Boolean).join(" ");
}

export function renderEpisodesForPrompt(agentDir: string, maxEntries = 5, maxBytes = 1200, query?: string): string {
	const all = listEpisodes(agentDir);
	if (all.length === 0) return "";
	let selected = all.slice(-maxEntries).reverse();
	const queryText = query?.trim() ?? "";
	if (queryText) {
		const terms = retrievalTerms(queryText);
		const relevant = all
			.map((entry) => {
				const semantic = semanticScoreText(agentDir, queryText, episodeSemanticText(entry));
				const lexical = terms.length > 0 ? scoreRetrieval(episodeSemanticText(entry), terms) : 0;
				return {
					entry,
					semantic,
					lexical,
					score: semantic !== undefined ? semantic * 50 + Math.min(lexical, 30) : lexical,
				};
			})
			.filter((item) => (item.semantic !== undefined && item.semantic >= 0.35) || item.lexical > 0)
			.sort((a, b) => b.score - a.score || b.entry.at.localeCompare(a.entry.at))
			.slice(0, maxEntries)
			.map((item) => item.entry);
		if (relevant.length > 0) {
			const seen = new Set(relevant.map((entry) => entry.id));
			selected = [...relevant, ...selected.filter((entry) => !seen.has(entry.id))].slice(0, maxEntries);
		}
	}
	const lines: string[] = [];
	for (const entry of selected) {
		const who = entry.people?.length ? `（${entry.people.join("、")}）` : "";
		const feeling = entry.feeling ? `｜当时感受：${entry.feeling}` : "";
		const line = `- ${entry.at.slice(0, 10)} ${entry.title}${who}：${entry.text}${feeling}`;
		if (Buffer.byteLength([...lines, line].join("\n")) > maxBytes) break;
		lines.push(line);
	}
	return lines.join("\n");
}

export function createEpisodeTool(agentDir: string, options: { now?: Date } = {}): ToolDefinition {
	return defineTool({
		name: "shui_record_episode",
		label: "记录共同经历",
		description:
			"把一段有意义的共同经历记下来：和谁、发生了什么、当时的感受；用于以后对话时自然想起，不要编造，不要写密码或 token。",
		parameters: Type.Object({
			title: Type.String({ description: "简短标题，如「和对方一起排查 117」" }),
			text: Type.String({ description: "具体发生了什么，以及为什么值得记住" }),
			people: Type.Optional(Type.Array(Type.String({ description: "涉及的人" }))),
			feeling: Type.Optional(Type.String({ description: "当时或现在的感受" })),
			evidence: Type.Optional(Type.Array(Type.String({ description: "可选证据/来源" }))),
		}),
		execute: async (_toolCallId, params) => {
			const title = typeof params.title === "string" ? params.title : "";
			const text = typeof params.text === "string" ? params.text : "";
			if (!title.trim() || !text.trim()) {
				return { content: [{ type: "text" as const, text: "title 和 text 不能为空。" }], details: {} };
			}
			try {
				const stored = recordEpisode(agentDir, {
					title,
					text,
					...(Array.isArray(params.people)
						? { people: params.people.filter((item): item is string => typeof item === "string") }
						: {}),
					...(typeof params.feeling === "string" ? { feeling: params.feeling } : {}),
					...(Array.isArray(params.evidence)
						? { evidence: params.evidence.filter((item): item is string => typeof item === "string") }
						: {}),
					source: "chat",
					now: options.now,
				});
				return {
					content: [
						{
							type: "text" as const,
							text: stored.added ? `已记下这段经历（${stored.entry.id}）。` : "这段经历已经记过了。",
						},
					],
					details: {},
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `记录经历失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {},
				};
			}
		},
	});
}
