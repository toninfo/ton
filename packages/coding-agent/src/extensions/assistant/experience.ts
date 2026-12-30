/**
 * Shui's own experience memory.
 *
 * Deliberately separate from `identity.md` (her persona, hand-authored) and from the user profile
 * (facts about the boss). Entries here are lessons she learned from feedback: "this group is noise",
 * "this was not mine", "this rule kept firing". They are scoped, evidence-backed and human-editable.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ulid } from "../time.ts";
import { snapshotAssistantFile } from "./evolution-snapshots.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import { retrievalTerms, scoreRetrieval } from "./shui-retrieval.ts";
import { semanticScoreText } from "./shui-semantic.ts";
import { textSimilarity } from "./text-similarity.ts";

export interface ExperienceScope {
	server?: string;
	stream?: string;
	peer?: string;
	sender?: string;
	keywords?: string[];
}

export interface ExperienceEntry {
	id: string;
	created_at: string;
	updated_at: string;
	text: string;
	scope: ExperienceScope;
	evidence: string[];
	hits: number;
	confidence: number;
	source: "not_mine" | "manual" | "review";
}

interface ExperienceFile {
	version: 1;
	entries: ExperienceEntry[];
}

const MAX_ENTRIES = 200;
const MAX_PROMPT_ENTRIES = 20;
const MAX_PROMPT_BYTES = 2000;
const MIN_PROMPT_CONFIDENCE = 0.1;
const DAY_MS = 24 * 60 * 60_000;
const MAX_ARCHIVE_ENTRIES = 500;

function filePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "experience.json");
}

export function experienceArchivePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "experience-archive.json");
}

export interface ArchivedExperienceEntry extends ExperienceEntry {
	archived_at: string;
	archive_reason: string;
}

export function loadExperienceArchive(agentDir: string): ArchivedExperienceEntry[] {
	const path = experienceArchivePath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { entries?: unknown };
		return Array.isArray(parsed.entries) ? (parsed.entries as ArchivedExperienceEntry[]) : [];
	} catch {
		return [];
	}
}

function writeExperienceArchive(agentDir: string, entries: ArchivedExperienceEntry[]): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWriteFile(
		experienceArchivePath(agentDir),
		`${JSON.stringify({ version: 1, entries: entries.slice(-MAX_ARCHIVE_ENTRIES) }, null, 2)}\n`,
	);
}

function read(agentDir: string): ExperienceFile {
	const path = filePath(agentDir);
	if (!existsSync(path)) return { version: 1, entries: [] };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as ExperienceFile;
		return { version: 1, entries: Array.isArray(parsed.entries) ? parsed.entries : [] };
	} catch {
		return { version: 1, entries: [] };
	}
}

function write(agentDir: string, file: ExperienceFile, snapshotLabel = ""): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	const path = filePath(agentDir);
	if (snapshotLabel) snapshotAssistantFile(agentDir, "experience", path, snapshotLabel);
	writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
}

export function listExperience(agentDir: string): ExperienceEntry[] {
	return read(agentDir).entries;
}

function sameEntry(entry: ExperienceEntry, text: string, scope: ExperienceScope): boolean {
	return entry.text.trim() === text.trim() && JSON.stringify(entry.scope) === JSON.stringify(scope);
}

/** Record a lesson; identical text+scope increments hits instead of creating duplicates. */
export function recordExperience(
	agentDir: string,
	input: {
		text: string;
		scope?: ExperienceScope;
		evidence?: string[];
		source?: ExperienceEntry["source"];
		confidence?: number;
		now?: Date;
	},
): ExperienceEntry {
	const now = input.now ?? new Date();
	const timestamp = now.toISOString();
	const text = input.text.trim();
	const scope = input.scope ?? {};
	const file = read(agentDir);
	const existing = file.entries.find((entry) => sameEntry(entry, text, scope));
	if (existing) {
		existing.hits += 1;
		existing.confidence = Math.max(0, Math.min(1, existing.confidence + 0.05));
		existing.updated_at = timestamp;
		existing.evidence = [...new Set([...existing.evidence, ...(input.evidence ?? [])])].slice(-10);
		write(agentDir, file, "record");
		return existing;
	}
	const entry: ExperienceEntry = {
		id: `exp_${ulid()}`,
		created_at: timestamp,
		updated_at: timestamp,
		text,
		scope,
		evidence: (input.evidence ?? []).slice(-10),
		hits: 1,
		confidence: Math.max(0, Math.min(1, input.confidence ?? 0.7)),
		source: input.source ?? "manual",
	};
	file.entries.push(entry);
	if (file.entries.length > MAX_ENTRIES) file.entries.splice(0, file.entries.length - MAX_ENTRIES);
	write(agentDir, file, "record");
	return entry;
}

/** Nudge an experience rule's confidence after a real outcome; returns the updated entry. */
export function adjustExperienceConfidence(
	agentDir: string,
	id: string,
	delta: number,
	evidence?: string,
	now = new Date(),
): ExperienceEntry | undefined {
	const file = read(agentDir);
	const entry = file.entries.find((item) => item.id === id);
	if (!entry) return undefined;
	entry.confidence = Math.max(0, Math.min(1, entry.confidence + delta));
	entry.updated_at = now.toISOString();
	if (evidence?.trim()) entry.evidence = [...new Set([...entry.evidence, evidence.trim().slice(0, 200)])].slice(-10);
	write(agentDir, file, "confidence");
	return entry;
}

/** Lower confidence of experience rules that overlap a user correction (best effort, max 2 rules). */
export function penalizeExperienceForFeedback(agentDir: string, feedbackText: string, now = new Date()): number {
	const terms = retrievalTerms(feedbackText);
	if (terms.length < 2) return 0;
	const file = read(agentDir);
	const matched = file.entries
		.map((entry) => ({
			entry,
			score: scoreRetrieval(`${entry.text}${scopeLabel(entry.scope)}`, terms),
		}))
		.filter((item) => item.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, 2);
	if (matched.length === 0) return 0;
	const evidence = `feedback:${now.toISOString().slice(0, 10)}`;
	for (const { entry } of matched) {
		entry.confidence = Math.max(0, entry.confidence - 0.15);
		entry.updated_at = now.toISOString();
		entry.evidence = [...new Set([...entry.evidence, evidence])].slice(-10);
	}
	write(agentDir, file, "feedback-penalty");
	return matched.length;
}

export function removeExperience(agentDir: string, id: string): boolean {
	const key = id.trim();
	if (!key) return false;
	const file = read(agentDir);
	const before = file.entries.length;
	file.entries = file.entries.filter((entry) => entry.id !== key);
	if (file.entries.length === before) return false;
	write(agentDir, file, "remove");
	return true;
}

export function experienceSemanticText(entry: Pick<ExperienceEntry, "text" | "scope">): string {
	return `${entry.text}${scopeLabel(entry.scope)}`;
}

function scopeLabel(scope: ExperienceScope): string {
	const parts: string[] = [];
	if (scope.server) parts.push(scope.server);
	if (scope.stream) parts.push(scope.stream);
	if (scope.peer) parts.push(`peer=${scope.peer}`);
	if (scope.sender) parts.push(`from=${scope.sender}`);
	if (scope.keywords?.length) parts.push(`keywords=${scope.keywords.join("/")}`);
	return parts.length ? ` [${parts.join(" ")}]` : "";
}

export interface RenderedExperience {
	text: string;
	ids: string[];
}

/** Pick the same bounded experience set a prompt will see, returning both text and entry ids. */
export function renderExperienceForPromptDetailed(
	agentDir: string,
	maxEntries = MAX_PROMPT_ENTRIES,
	maxBytes = MAX_PROMPT_BYTES,
	query?: string,
): RenderedExperience {
	const all = listExperience(agentDir).filter((entry) => entry.confidence > MIN_PROMPT_CONFIDENCE);
	const queryText = query?.trim() ?? "";
	const terms = queryText ? retrievalTerms(queryText) : [];
	let entries = all.slice(-maxEntries).reverse();
	if (queryText) {
		const relevant = all
			.map((entry) => {
				const semantic = semanticScoreText(agentDir, queryText, experienceSemanticText(entry));
				const lexical = terms.length > 0 ? scoreRetrieval(experienceSemanticText(entry), terms) : 0;
				const raw = semantic !== undefined ? semantic * 50 + Math.min(lexical, 30) : lexical;
				const confidence = Math.max(0, Math.min(1, typeof entry.confidence === "number" ? entry.confidence : 0.7));
				return { entry, semantic, lexical, score: raw * (0.5 + confidence) };
			})
			.filter((item) => (item.semantic !== undefined && item.semantic >= 0.35) || item.lexical > 0)
			.sort((a, b) => b.score - a.score || b.entry.updated_at.localeCompare(a.entry.updated_at))
			.slice(0, Math.max(1, Math.floor(maxEntries / 2)))
			.map((item) => item.entry);
		const seen = new Set(relevant.map((entry) => entry.id));
		entries = [...relevant, ...entries.filter((entry) => !seen.has(entry.id))].slice(0, maxEntries);
	}
	const lines: string[] = [];
	const ids: string[] = [];
	for (const entry of entries) {
		const line = `- ${entry.text}${scopeLabel(entry.scope)}`;
		if (Buffer.byteLength([...lines, line].join("\n")) > maxBytes) break;
		lines.push(line);
		ids.push(entry.id);
	}
	return { text: lines.join("\n"), ids };
}

/** Compact block for judge/triage prompts: latest first, bounded. */
export function renderExperienceForPrompt(
	agentDir: string,
	maxEntries = MAX_PROMPT_ENTRIES,
	maxBytes = MAX_PROMPT_BYTES,
	query?: string,
): string {
	return renderExperienceForPromptDetailed(agentDir, maxEntries, maxBytes, query).text;
}

/**
 * Reward or penalize the experience rules that shaped an outcome. When injected entry ids are
 * known they win; otherwise the top lexically matching rules stand in.
 */
export function reinforceExperienceForOutcome(
	agentDir: string,
	input: {
		ids?: readonly string[];
		text?: string;
		success: boolean;
		evidence?: string;
		now?: Date;
	},
): number {
	const now = input.now ?? new Date();
	const file = read(agentDir);
	const injected = input.ids !== undefined;
	const wanted = new Set((input.ids ?? []).map((id) => id.trim()).filter(Boolean));
	let targets = injected ? file.entries.filter((entry) => wanted.has(entry.id)).slice(0, 4) : [];
	if (!injected) {
		const terms = retrievalTerms(input.text ?? "");
		if (terms.length < 2) return 0;
		targets = file.entries
			.map((entry) => ({
				entry,
				score: scoreRetrieval(`${entry.text}${scopeLabel(entry.scope)}`, terms),
			}))
			.filter((item) => item.score > 0)
			.sort((a, b) => b.score - a.score)
			.slice(0, 2)
			.map((item) => item.entry);
	}
	if (targets.length === 0) return 0;
	const delta = input.success ? 0.08 : -0.12;
	const suffix = input.evidence?.trim().slice(0, 160);
	const evidence = `${input.success ? "outcome:success" : "outcome:failure"}${suffix ? `:${suffix}` : ""}`;
	for (const entry of targets) {
		entry.confidence = Math.max(0, Math.min(1, entry.confidence + delta));
		entry.updated_at = now.toISOString();
		entry.evidence = [...new Set([...entry.evidence, evidence])].slice(-10);
	}
	write(agentDir, file, "outcome");
	return targets.length;
}

/** Move one archived experience rule back into the active file. */
export function restoreExperienceFromArchive(agentDir: string, id: string): ExperienceEntry | undefined {
	const key = id.trim();
	if (!key) return undefined;
	const archive = loadExperienceArchive(agentDir);
	const index = archive.findIndex((entry) => entry.id === key);
	if (index < 0) return undefined;
	const [raw] = archive.splice(index, 1);
	if (!raw) return undefined;
	const { archived_at: _archivedAt, archive_reason: _archiveReason, ...entry } = raw;
	const file = read(agentDir);
	if (!file.entries.some((item) => item.id === entry.id)) file.entries.push(entry);
	const overflow = file.entries.length > MAX_ENTRIES ? file.entries.slice(0, file.entries.length - MAX_ENTRIES) : [];
	file.entries = file.entries.slice(-MAX_ENTRIES);
	write(agentDir, file, "restore-archive");
	const nextArchive = [...archive];
	for (const moved of overflow) {
		if (!nextArchive.some((item) => item.id === moved.id)) {
			nextArchive.push({ ...moved, archived_at: new Date().toISOString(), archive_reason: "overflow" });
		}
	}
	writeExperienceArchive(agentDir, nextArchive);
	return entry;
}

/** Restore all archived experience rules back into the active file. */
export function restoreAllExperienceFromArchive(agentDir: string): number {
	const archive = loadExperienceArchive(agentDir);
	if (archive.length === 0) return 0;
	const file = read(agentDir);
	for (const raw of archive) {
		if (file.entries.some((item) => item.id === raw.id)) continue;
		const { archived_at: _archivedAt, archive_reason: _archiveReason, ...entry } = raw;
		file.entries.push(entry);
	}
	const overflow = file.entries.length > MAX_ENTRIES ? file.entries.slice(0, file.entries.length - MAX_ENTRIES) : [];
	file.entries = file.entries.slice(-MAX_ENTRIES);
	write(agentDir, file, "restore-archive");
	writeExperienceArchive(
		agentDir,
		overflow.map((entry) => ({ ...entry, archived_at: new Date().toISOString(), archive_reason: "overflow" })),
	);
	return archive.length;
}

function ruleScopeKey(scope: ExperienceScope): string {
	const keywords = [...(scope.keywords ?? [])]
		.map((keyword) => keyword.trim())
		.filter(Boolean)
		.sort();
	return JSON.stringify([scope.server ?? "", scope.stream ?? "", scope.peer ?? "", scope.sender ?? "", keywords]);
}

export interface ExperienceConsolidationResult {
	merged: number;
	archived: number;
	remaining: number;
}

/**
 * Deterministic experience cleanup: merge near-duplicate rules with the same scope (keeping the
 * combined hits/evidence) and archive rules that stayed low-confidence for a long time.
 */
export function consolidateExperience(
	agentDir: string,
	now = new Date(),
	options: { minConfidence?: number; staleDays?: number; similarity?: number } = {},
): ExperienceConsolidationResult {
	const minConfidence = options.minConfidence ?? 0.25;
	const staleDays = options.staleDays ?? 30;
	const similarity = options.similarity ?? 0.65;
	const file = read(agentDir);
	if (file.entries.length === 0) return { merged: 0, archived: 0, remaining: 0 };
	const groups: Array<{ key: string; entries: ExperienceEntry[] }> = [];
	for (const entry of file.entries) {
		const key = ruleScopeKey(entry.scope ?? {});
		const group = groups.find(
			(candidate) =>
				candidate.key === key &&
				candidate.entries.some((member) => textSimilarity(member.text, entry.text) >= similarity),
		);
		if (group) group.entries.push(entry);
		else groups.push({ key, entries: [entry] });
	}
	const mergedEntries = groups.map(({ entries }) => {
		if (entries.length === 1) return entries[0] as ExperienceEntry;
		const sorted = [...entries].sort(
			(a, b) =>
				(b.confidence ?? 0.7) - (a.confidence ?? 0.7) ||
				b.updated_at.localeCompare(a.updated_at) ||
				b.text.length - a.text.length,
		);
		const base = sorted[0] as ExperienceEntry;
		return {
			...base,
			created_at:
				[...entries]
					.map((entry) => entry.created_at)
					.filter(Boolean)
					.sort()[0] ?? base.created_at,
			updated_at:
				[...entries]
					.map((entry) => entry.updated_at)
					.filter(Boolean)
					.sort()
					.at(-1) ?? base.updated_at,
			hits: entries.reduce((sum, entry) => sum + (Number.isFinite(entry.hits) ? entry.hits : 1), 0),
			confidence: Math.max(...entries.map((entry) => (Number.isFinite(entry.confidence) ? entry.confidence : 0.7))),
			evidence: [
				...new Set(entries.flatMap((entry) => (Array.isArray(entry.evidence) ? entry.evidence : []))),
			].slice(-10),
		};
	});
	const merged = file.entries.length - mergedEntries.length;
	const nowMs = now.getTime();
	const active: ExperienceEntry[] = [];
	const archivedNow: ArchivedExperienceEntry[] = [];
	for (const entry of mergedEntries) {
		const updatedMs = Date.parse(entry.updated_at);
		const ageMs = Number.isFinite(updatedMs) ? nowMs - updatedMs : 0;
		const confidence = Number.isFinite(entry.confidence) ? entry.confidence : 0.7;
		const stale =
			Number.isFinite(updatedMs) &&
			((confidence <= minConfidence && updatedMs <= nowMs - staleDays * DAY_MS) ||
				(confidence <= 0.1 && ageMs >= 14 * DAY_MS));
		if (stale) {
			archivedNow.push({ ...entry, archived_at: now.toISOString(), archive_reason: "low_confidence" });
		} else {
			active.push(entry);
		}
	}
	if (merged === 0 && archivedNow.length === 0) {
		return { merged: 0, archived: 0, remaining: file.entries.length };
	}
	snapshotAssistantFile(agentDir, "experience", filePath(agentDir), "consolidate");
	writeFileSync(filePath(agentDir), `${JSON.stringify({ version: 1, entries: active }, null, 2)}\n`, {
		mode: 0o600,
	});
	if (archivedNow.length > 0) {
		writeExperienceArchive(agentDir, [...loadExperienceArchive(agentDir), ...archivedNow]);
	}
	return { merged, archived: archivedNow.length, remaining: active.length };
}
