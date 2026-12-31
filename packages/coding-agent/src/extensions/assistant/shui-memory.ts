/**
 * Shui's lightweight long-term memory: short durable notes distilled from conversations and
 * maintenance reviews (preferences, follow-ups, important summaries). Kept separate from the
 * evolving self-model, the user profile, and `lessons.md` (auto-task instructions).
 */

import { createHash } from "node:crypto";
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

export const SHUI_MEMORY_FILENAME = "shui-memory.json";
const SHUI_MEMORY_ARCHIVE_FILENAME = "shui-memory-archive.json";
const MAX_ENTRIES = 80;
const MAX_ARCHIVE_ENTRIES = 500;
const MAX_TEXT = 600;
const DAY_MS = 24 * 60 * 60_000;

export type ShuiMemoryKind = "summary" | "preference" | "followup" | "fact" | "note";
const KINDS: readonly ShuiMemoryKind[] = ["summary", "preference", "followup", "fact", "note"];
/** Durable kinds stay in the prompt even when daily summaries fill the recent window. */
const DURABLE_KINDS = new Set<ShuiMemoryKind>(["preference", "followup", "fact"]);

export interface ShuiMemoryEntry {
	id: string;
	at: string;
	kind: ShuiMemoryKind;
	text: string;
	/** Where this memory came from (chat, a task title, review, manual...). */
	source?: string;
	use_count?: number;
	last_used_at?: string;
}

export interface ArchivedShuiMemoryEntry extends ShuiMemoryEntry {
	archived_at: string;
	archive_reason: string;
}

export function memorySemanticText(entry: Pick<ShuiMemoryEntry, "kind" | "text">): string {
	return `${entry.kind} ${entry.text}`;
}

export function shuiMemoryPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), SHUI_MEMORY_FILENAME);
}

export function shuiMemoryArchivePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), SHUI_MEMORY_ARCHIVE_FILENAME);
}

export function loadShuiMemoryArchive(agentDir: string): ArchivedShuiMemoryEntry[] {
	const path = shuiMemoryArchivePath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { entries?: unknown };
		return Array.isArray(parsed.entries) ? (parsed.entries as ArchivedShuiMemoryEntry[]) : [];
	} catch {
		return [];
	}
}

function writeShuiMemoryArchive(agentDir: string, entries: ArchivedShuiMemoryEntry[]): void {
	atomicWriteFile(
		shuiMemoryArchivePath(agentDir),
		`${JSON.stringify({ schema: 1, entries: entries.slice(-MAX_ARCHIVE_ENTRIES) }, null, 2)}\n`,
	);
}

function normalizeKind(value: unknown): ShuiMemoryKind {
	return typeof value === "string" && (KINDS as readonly string[]).includes(value)
		? (value as ShuiMemoryKind)
		: "note";
}

/** Stable ids for hand-edited or legacy entries that were written without one. */
function fallbackMemoryId(entry: { at: string; kind: string; text: string }): string {
	const hash = createHash("sha1")
		.update(`${entry.at}\u0000${entry.kind}\u0000${entry.text}`)
		.digest("hex")
		.slice(0, 16);
	return `mem_${hash}`;
}

export function loadShuiMemory(agentDir: string): ShuiMemoryEntry[] {
	const path = shuiMemoryPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || !Array.isArray(raw.entries)) return [];
		return raw.entries
			.filter((entry): entry is Record<string, unknown> => isRecord(entry))
			.map((entry) => {
				const at = str(entry.at) || new Date(0).toISOString();
				const kind = normalizeKind(entry.kind);
				const text = str(entry.text).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
				const id = str(entry.id).trim() || fallbackMemoryId({ at, kind, text });
				const source = str(entry.source).trim().slice(0, 120);
				const useCount =
					typeof entry.use_count === "number" && Number.isFinite(entry.use_count) && entry.use_count > 0
						? Math.floor(entry.use_count)
						: undefined;
				const lastUsedAt = str(entry.last_used_at).trim().slice(0, 80);
				return {
					id,
					at,
					kind,
					text,
					...(source ? { source } : {}),
					...(useCount ? { use_count: useCount } : {}),
					...(lastUsedAt ? { last_used_at: lastUsedAt } : {}),
				};
			})
			.filter((entry) => entry.text.length > 0)
			.slice(-MAX_ENTRIES);
	} catch {
		return [];
	}
}

function saveShuiMemory(agentDir: string, entries: ShuiMemoryEntry[], snapshotLabel = ""): void {
	const path = shuiMemoryPath(agentDir);
	if (snapshotLabel) snapshotAssistantFile(agentDir, "memory", path, snapshotLabel);
	atomicWriteFile(path, `${JSON.stringify({ schema: 1, entries: entries.slice(-MAX_ENTRIES) }, null, 2)}\n`);
}

export function appendShuiMemory(
	agentDir: string,
	input: { text: string; kind?: ShuiMemoryKind | string; now?: Date; source?: string },
): { entry: ShuiMemoryEntry; added: boolean } {
	const text = input.text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
	if (!text) throw new Error("记忆内容不能为空");
	const kind = normalizeKind(input.kind);
	const now = input.now ?? new Date();
	const entries = loadShuiMemory(agentDir);
	const duplicate = entries.slice(-20).find((entry) => entry.text === text);
	if (duplicate) return { entry: duplicate, added: false };
	const source = input.source?.trim().slice(0, 120);
	const entry: ShuiMemoryEntry = {
		id: `mem_${ulid(now)}`,
		at: now.toISOString(),
		kind,
		text,
		...(source ? { source } : {}),
	};
	entries.push(entry);
	saveShuiMemory(agentDir, entries, `add-${kind}`);
	return { entry, added: true };
}

export interface MemoryConsolidationOps {
	remove_ids?: string[];
	replacements?: { id: string; kind?: string; text: string }[];
	additions?: { kind?: string; text: string }[];
}

export interface MemoryConsolidationResult {
	removed: number;
	replaced: number;
	added: number;
	total: number;
	merged?: number;
	archived?: number;
}

/** Apply a batch of consolidation edits atomically, preserving ids/timestamps and deduping text. */
export function applyShuiMemoryConsolidation(
	agentDir: string,
	ops: MemoryConsolidationOps,
	now = new Date(),
): MemoryConsolidationResult {
	const removeIds = new Set((ops.remove_ids ?? []).map((id) => id.trim()).filter(Boolean));
	let removed = 0;
	let replaced = 0;
	let added = 0;
	const before = loadShuiMemory(agentDir);
	const beforeCount = before.length;
	const entries = before.filter((entry) => {
		if (!removeIds.has(entry.id)) return true;
		removed += 1;
		return false;
	});
	for (const change of ops.replacements ?? []) {
		const entry = entries.find((item) => item.id === change.id);
		const text = change.text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
		if (!entry || !text) continue;
		entry.kind = normalizeKind(change.kind ?? entry.kind);
		entry.text = text;
		entry.at = now.toISOString();
		replaced += 1;
	}
	// Deduplicate exact normalized texts after edits (keep the newest occurrence).
	const seen = new Set<string>();
	let deduped = 0;
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (!entry) continue;
		const key = entry.text.replace(/\s+/g, " ").trim().toLowerCase();
		if (!key || seen.has(key)) {
			entries.splice(index, 1);
			deduped += 1;
			continue;
		}
		seen.add(key);
	}
	for (const addition of ops.additions ?? []) {
		const text = addition.text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
		if (!text) continue;
		const key = text.toLowerCase();
		if (seen.has(key)) continue;
		entries.push({
			id: `mem_${ulid(now)}`,
			at: now.toISOString(),
			kind: normalizeKind(addition.kind),
			text,
		});
		seen.add(key);
		added += 1;
	}
	const changed = removed > 0 || replaced > 0 || added > 0 || deduped > 0 || beforeCount !== entries.length;
	saveShuiMemory(agentDir, entries, changed ? "consolidate" : "");
	return { removed, replaced, added, total: Math.min(entries.length, MAX_ENTRIES) };
}

/** Remove one long-term memory entry by its stable id. */
export function removeShuiMemory(agentDir: string, id: string): ShuiMemoryEntry | null {
	const key = id.trim();
	if (!key) return null;
	const entries = loadShuiMemory(agentDir);
	const index = entries.findIndex((entry) => entry.id === key);
	if (index < 0) return null;
	const [removed] = entries.splice(index, 1);
	saveShuiMemory(agentDir, entries, "remove");
	return removed ?? null;
}

export interface ShuiMemoryCleanupResult {
	merged: number;
	archived: number;
	remaining: number;
}

/**
 * Deterministic long-term memory cleanup: merge near-duplicate entries of the same kind (keeping
 * the newest) and archive old one-off summaries/notes. Reversible via the memory snapshot.
 */
export function consolidateShuiMemory(
	agentDir: string,
	now = new Date(),
	options: { similarity?: number; staleDays?: number } = {},
): ShuiMemoryCleanupResult {
	const similarity = options.similarity ?? 0.65;
	const staleDays = options.staleDays ?? 30;
	const entries = loadShuiMemory(agentDir);
	if (entries.length === 0) return { merged: 0, archived: 0, remaining: 0 };
	const groups: Array<{ kind: ShuiMemoryKind; entries: ShuiMemoryEntry[] }> = [];
	for (const entry of entries) {
		const group = groups.find(
			(candidate) =>
				candidate.kind === entry.kind &&
				candidate.entries.some((member) => textSimilarity(member.text, entry.text) >= similarity),
		);
		if (group) group.entries.push(entry);
		else groups.push({ kind: entry.kind, entries: [entry] });
	}
	const mergedEntries = groups.map(({ entries: members }) => {
		if (members.length === 1) return members[0] as ShuiMemoryEntry;
		return [...members].sort(
			(a, b) => b.at.localeCompare(a.at) || b.text.length - a.text.length,
		)[0] as ShuiMemoryEntry;
	});
	const merged = entries.length - mergedEntries.length;
	const nowMs = now.getTime();
	const active: ShuiMemoryEntry[] = [];
	const archivedNow: ArchivedShuiMemoryEntry[] = [];
	for (const entry of mergedEntries) {
		const atMs = Date.parse(entry.at);
		const stale =
			(entry.kind === "summary" || entry.kind === "note") &&
			Number.isFinite(atMs) &&
			atMs <= nowMs - staleDays * DAY_MS;
		if (stale) {
			archivedNow.push({ ...entry, archived_at: now.toISOString(), archive_reason: "stale" });
		} else {
			active.push(entry);
		}
	}
	if (merged === 0 && archivedNow.length === 0) {
		return { merged: 0, archived: 0, remaining: entries.length };
	}
	const path = shuiMemoryPath(agentDir);
	snapshotAssistantFile(agentDir, "memory", path, "consolidate");
	atomicWriteFile(path, `${JSON.stringify({ schema: 1, entries: active.slice(-MAX_ENTRIES) }, null, 2)}\n`);
	if (archivedNow.length > 0) writeShuiMemoryArchive(agentDir, [...loadShuiMemoryArchive(agentDir), ...archivedNow]);
	return { merged, archived: archivedNow.length, remaining: Math.min(active.length, MAX_ENTRIES) };
}

/** Move one archived memory back into the active file. */
export function restoreShuiMemoryFromArchive(agentDir: string, id: string): ShuiMemoryEntry | null {
	const key = id.trim();
	if (!key) return null;
	const archive = loadShuiMemoryArchive(agentDir);
	const index = archive.findIndex((entry) => entry.id === key);
	if (index < 0) return null;
	const [entry] = archive.splice(index, 1);
	if (!entry) return null;
	const active = loadShuiMemory(agentDir);
	if (!active.some((item) => item.id === entry.id)) active.push(entry);
	const overflow = active.length > MAX_ENTRIES ? active.slice(0, active.length - MAX_ENTRIES) : [];
	saveShuiMemory(agentDir, active.slice(-MAX_ENTRIES), "restore-archive");
	const nextArchive = [...archive];
	for (const moved of overflow) {
		if (!nextArchive.some((item) => item.id === moved.id)) {
			nextArchive.push({ ...moved, archived_at: new Date().toISOString(), archive_reason: "overflow" });
		}
	}
	writeShuiMemoryArchive(agentDir, nextArchive);
	return entry;
}

/** Restore every archived memory entry back into the active file. */
export function restoreAllShuiMemoryFromArchive(agentDir: string): number {
	const archive = loadShuiMemoryArchive(agentDir);
	if (archive.length === 0) return 0;
	const active = loadShuiMemory(agentDir);
	for (const entry of archive) {
		if (!active.some((item) => item.id === entry.id)) active.push(entry);
	}
	const overflow = active.length > MAX_ENTRIES ? active.slice(0, active.length - MAX_ENTRIES) : [];
	saveShuiMemory(agentDir, active.slice(-MAX_ENTRIES), "restore-archive");
	writeShuiMemoryArchive(
		agentDir,
		overflow.map((entry) => ({ ...entry, archived_at: new Date().toISOString(), archive_reason: "overflow" })),
	);
	return archive.length;
}

/** Record which entries were actually shown to a prompt, throttled to once a minute per entry. */
export function recordShuiMemoryUsage(agentDir: string, ids: readonly string[], now = new Date()): void {
	const wanted = new Set(ids);
	if (wanted.size === 0) return;
	const entries = loadShuiMemory(agentDir);
	let changed = false;
	for (const entry of entries) {
		if (!wanted.has(entry.id)) continue;
		const last = entry.last_used_at ? Date.parse(entry.last_used_at) : 0;
		if (Number.isFinite(last) && now.getTime() - last < 60_000) continue;
		entry.use_count = (entry.use_count ?? 0) + 1;
		entry.last_used_at = now.toISOString();
		changed = true;
	}
	if (changed) saveShuiMemory(agentDir, entries);
}

export function renderShuiMemory(
	agentDir: string,
	options: { limit?: number; maxBytes?: number; query?: string } = {},
): string {
	const limit = Math.max(1, options.limit ?? 12);
	const maxBytes = options.maxBytes ?? 1600;
	const entries = loadShuiMemory(agentDir);
	const selected = new Set<string>();
	const query = options.query?.trim() ?? "";
	const terms = query ? retrievalTerms(query) : [];
	if (query) {
		const scored = entries
			.map((entry) => {
				const semantic = semanticScoreText(agentDir, query, memorySemanticText(entry));
				const lexical = terms.length > 0 ? scoreRetrieval(`${entry.kind} ${entry.text}`, terms) : 0;
				return { entry, semantic, lexical };
			})
			.filter((item) => (item.semantic !== undefined && item.semantic >= 0.35) || item.lexical > 0)
			.sort((a, b) => {
				const semanticDelta = (b.semantic ?? 0) - (a.semantic ?? 0);
				if (Math.abs(semanticDelta) > 0.05) return semanticDelta;
				const combined =
					(b.semantic ?? 0) * 50 + Math.min(b.lexical, 30) - ((a.semantic ?? 0) * 50 + Math.min(a.lexical, 30));
				return combined || b.entry.at.localeCompare(a.entry.at);
			})
			.slice(0, Math.max(1, Math.floor(limit / 2)));
		for (const item of scored) selected.add(item.entry.id);
	}
	for (let index = entries.length - 1; index >= 0 && selected.size < limit; index -= 1) {
		const entry = entries[index];
		if (entry && DURABLE_KINDS.has(entry.kind)) selected.add(entry.id);
	}
	for (let index = entries.length - 1; index >= 0 && selected.size < limit; index -= 1) {
		const entry = entries[index];
		if (entry) selected.add(entry.id);
	}
	const lines: string[] = [];
	const used: string[] = [];
	for (const entry of [...entries].reverse()) {
		if (!selected.has(entry.id)) continue;
		const line = `- [${entry.kind}] ${entry.at.slice(0, 10)} ${entry.text}`;
		if (Buffer.byteLength([line, ...lines].join("\n")) > maxBytes) break;
		lines.push(line);
		used.push(entry.id);
	}
	if (used.length > 0) recordShuiMemoryUsage(agentDir, used);
	return lines.join("\n");
}

export function shuiRememberTool(
	agentDir: string,
	options: {
		now?: Date;
		source?: string;
		onRemember?: (entry: ShuiMemoryEntry, added: boolean) => void;
	} = {},
): ToolDefinition {
	return defineTool({
		name: "shui_remember",
		label: "记住长期事项",
		description:
			"把值得长期记住的简短事项写入 Shui 的长期记忆（偏好、跟进、重要结论或近期摘要）；只写精炼事实/安排，不要写密码或敏感凭证。",
		parameters: Type.Object({
			text: Type.String({ description: "要记住的内容，一句或几句精炼中文" }),
			kind: Type.Optional(Type.String({ description: "summary | preference | followup | fact | note；默认 note" })),
		}),
		execute: async (_toolCallId, params) => {
			const text = typeof params.text === "string" ? params.text : "";
			if (!text.trim()) {
				return { content: [{ type: "text" as const, text: "记忆内容不能为空。" }], details: {} };
			}
			try {
				const stored = appendShuiMemory(agentDir, {
					text,
					kind: typeof params.kind === "string" ? params.kind : undefined,
					now: options.now ?? new Date(),
					source: options.source ?? "对话",
				});
				options.onRemember?.(stored.entry, stored.added);
				return {
					content: [
						{
							type: "text" as const,
							text: stored.added ? "已记入长期记忆。" : "这条长期记忆已经存在。",
						},
					],
					details: {},
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `记忆保存失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {},
				};
			}
		},
	});
}
