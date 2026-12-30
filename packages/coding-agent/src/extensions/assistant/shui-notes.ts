/** Shui's private notes: small thoughts, observations, questions and interests kept for herself. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { ulid } from "../time.ts";
import { snapshotAssistantFile } from "./evolution-snapshots.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import { retrievalTerms, scoreRetrieval } from "./shui-retrieval.ts";
import { textSimilarity } from "./text-similarity.ts";
import { isRecord, str } from "./util.ts";

export type ShuiNoteKind = "thought" | "observation" | "question" | "interest" | "note";
const KINDS: readonly ShuiNoteKind[] = ["thought", "observation", "question", "interest", "note"];
const MAX_NOTES = 240;
const MAX_NOTE_ARCHIVE = 500;
const MAX_TEXT = 1500;
const DAY_MS = 24 * 60 * 60_000;

export interface ShuiNote {
	id: string;
	at: string;
	kind: ShuiNoteKind;
	text: string;
}

export interface ArchivedShuiNote extends ShuiNote {
	archived_at: string;
	archive_reason: string;
}

export function shuiNotesPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "shui-notes.json");
}

export function shuiNotesArchivePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "shui-notes-archive.json");
}

export function loadShuiNotesArchive(agentDir: string): ArchivedShuiNote[] {
	const path = shuiNotesArchivePath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || !Array.isArray(raw.notes)) return [];
		return raw.notes as ArchivedShuiNote[];
	} catch {
		return [];
	}
}

function writeShuiNotesArchive(agentDir: string, notes: ArchivedShuiNote[]): void {
	atomicWriteFile(
		shuiNotesArchivePath(agentDir),
		`${JSON.stringify({ schema: 1, notes: notes.slice(-MAX_NOTE_ARCHIVE) }, null, 2)}\n`,
	);
}

function normalizeKind(value: unknown): ShuiNoteKind {
	return typeof value === "string" && (KINDS as readonly string[]).includes(value) ? (value as ShuiNoteKind) : "note";
}

export function loadShuiNotes(agentDir: string): ShuiNote[] {
	const path = shuiNotesPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || !Array.isArray(raw.notes)) return [];
		return raw.notes
			.filter((entry): entry is Record<string, unknown> => isRecord(entry))
			.map((entry) => {
				const at = str(entry.at) || new Date(0).toISOString();
				const text = str(entry.text).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
				const id = str(entry.id).trim() || `note_${ulid(new Date(at))}`;
				return { id, at, kind: normalizeKind(entry.kind), text };
			})
			.filter((entry) => entry.text.length > 0)
			.slice(-MAX_NOTES);
	} catch {
		return [];
	}
}

function saveShuiNotes(agentDir: string, notes: ShuiNote[], snapshotLabel = ""): void {
	const path = shuiNotesPath(agentDir);
	if (snapshotLabel) snapshotAssistantFile(agentDir, "notes", path, snapshotLabel);
	atomicWriteFile(path, `${JSON.stringify({ schema: 1, notes: notes.slice(-MAX_NOTES) }, null, 2)}\n`);
}

export function appendShuiNote(
	agentDir: string,
	input: { text: string; kind?: ShuiNoteKind | string; now?: Date },
): { note: ShuiNote; added: boolean } {
	const text = input.text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
	if (!text) throw new Error("笔记内容不能为空");
	const now = input.now ?? new Date();
	const notes = loadShuiNotes(agentDir);
	const duplicate = notes.slice(-10).find((note) => note.text === text);
	if (duplicate) return { note: duplicate, added: false };
	const note: ShuiNote = {
		id: `note_${ulid(now)}`,
		at: now.toISOString(),
		kind: normalizeKind(input.kind),
		text,
	};
	notes.push(note);
	saveShuiNotes(agentDir, notes, "append");
	return { note, added: true };
}

export interface NotesCleanupResult {
	merged: number;
	archived: number;
	remaining: number;
}

/** Merge near-duplicate notes of the same kind and archive old one-off notes. */
export function consolidateShuiNotes(
	agentDir: string,
	now = new Date(),
	options: { similarity?: number; staleDays?: number } = {},
): NotesCleanupResult {
	const similarity = options.similarity ?? 0.65;
	const staleDays = options.staleDays ?? 30;
	const notes = loadShuiNotes(agentDir);
	if (notes.length === 0) return { merged: 0, archived: 0, remaining: 0 };
	const groups: Array<{ kind: ShuiNoteKind; notes: ShuiNote[] }> = [];
	for (const note of notes) {
		const group = groups.find(
			(candidate) =>
				candidate.kind === note.kind &&
				candidate.notes.some((member) => textSimilarity(member.text, note.text) >= similarity),
		);
		if (group) group.notes.push(note);
		else groups.push({ kind: note.kind, notes: [note] });
	}
	const merged = groups.map(({ notes: members }) => {
		if (members.length === 1) return members[0] as ShuiNote;
		return [...members].sort((a, b) => b.at.localeCompare(a.at) || b.text.length - a.text.length)[0] as ShuiNote;
	});
	const removed = notes.length - merged.length;
	const nowMs = now.getTime();
	const active: ShuiNote[] = [];
	const archivedNow: ArchivedShuiNote[] = [];
	for (const note of merged) {
		const atMs = Date.parse(note.at);
		const staleOneOff =
			(note.kind === "note" || note.kind === "observation" || note.kind === "thought") &&
			Number.isFinite(atMs) &&
			atMs <= nowMs - staleDays * DAY_MS;
		if (staleOneOff) {
			archivedNow.push({ ...note, archived_at: now.toISOString(), archive_reason: "stale" });
		} else {
			active.push(note);
		}
	}
	if (removed === 0 && archivedNow.length === 0) return { merged: 0, archived: 0, remaining: notes.length };
	const path = shuiNotesPath(agentDir);
	snapshotAssistantFile(agentDir, "notes", path, "consolidate");
	atomicWriteFile(path, `${JSON.stringify({ schema: 1, notes: active.slice(-MAX_NOTES) }, null, 2)}\n`);
	if (archivedNow.length > 0) writeShuiNotesArchive(agentDir, [...loadShuiNotesArchive(agentDir), ...archivedNow]);
	return { merged: removed, archived: archivedNow.length, remaining: Math.min(active.length, MAX_NOTES) };
}

/** Move one archived private note back into the active file. */
export function restoreShuiNoteFromArchive(agentDir: string, id: string): ShuiNote | undefined {
	const key = id.trim();
	if (!key) return undefined;
	const archive = loadShuiNotesArchive(agentDir);
	const index = archive.findIndex((note) => note.id === key);
	if (index < 0) return undefined;
	const [raw] = archive.splice(index, 1);
	if (!raw) return undefined;
	const { archived_at: _archivedAt, archive_reason: _archiveReason, ...note } = raw;
	const notes = loadShuiNotes(agentDir);
	if (!notes.some((item) => item.id === note.id)) notes.push(note);
	const overflow = notes.length > MAX_NOTES ? notes.slice(0, notes.length - MAX_NOTES) : [];
	saveShuiNotes(agentDir, notes.slice(-MAX_NOTES), "restore-archive");
	const nextArchive = [...archive];
	for (const moved of overflow) {
		if (!nextArchive.some((item) => item.id === moved.id)) {
			nextArchive.push({ ...moved, archived_at: new Date().toISOString(), archive_reason: "overflow" });
		}
	}
	writeShuiNotesArchive(agentDir, nextArchive);
	return note;
}

/** Restore every archived private note back into the active file. */
export function restoreAllShuiNotesFromArchive(agentDir: string): number {
	const archive = loadShuiNotesArchive(agentDir);
	if (archive.length === 0) return 0;
	const notes = loadShuiNotes(agentDir);
	for (const raw of archive) {
		if (notes.some((item) => item.id === raw.id)) continue;
		const { archived_at: _archivedAt, archive_reason: _archiveReason, ...note } = raw;
		notes.push(note);
	}
	const overflow = notes.length > MAX_NOTES ? notes.slice(0, notes.length - MAX_NOTES) : [];
	saveShuiNotes(agentDir, notes.slice(-MAX_NOTES), "restore-archive");
	writeShuiNotesArchive(
		agentDir,
		overflow.map((note) => ({ ...note, archived_at: new Date().toISOString(), archive_reason: "overflow" })),
	);
	return archive.length;
}

export function recentNotesText(agentDir: string, limit = 6, maxBytes = 1200): string {
	const notes = loadShuiNotes(agentDir).slice(-Math.max(1, limit));
	const lines: string[] = [];
	for (const note of notes.reverse()) {
		const line = `- [${note.kind}] ${note.at.slice(0, 10)} ${note.text}`;
		if (Buffer.byteLength([...lines, line].join("\n")) > maxBytes) break;
		lines.push(line);
	}
	return lines.join("\n");
}

export function searchShuiNotes(agentDir: string, query = "", limit = 12): ShuiNote[] {
	const notes = loadShuiNotes(agentDir);
	const terms = retrievalTerms(query);
	if (terms.length === 0) return notes.slice(-Math.max(1, limit)).reverse();
	const scored = notes
		.map((note) => ({ note, score: scoreRetrieval(`${note.kind} ${note.text}`, terms) }))
		.filter((item) => item.score > 0)
		.sort((a, b) => b.score - a.score || b.note.at.localeCompare(a.note.at));
	return scored.slice(0, Math.max(1, limit)).map((item) => item.note);
}

export function createShuiNotesTools(agentDir: string, options: { now?: Date } = {}): ToolDefinition[] {
	const writeTool = defineTool({
		name: "shui_write_note",
		label: "写私人笔记",
		description:
			"写一条只给自己的私人笔记：想法、观察、没想明白的问题或最近感兴趣的事。不要写密码、密钥或 token；不对外发送。",
		parameters: Type.Object({
			text: Type.String({ description: "笔记内容，一两句自然的话即可" }),
			kind: Type.Optional(Type.String({ description: "thought | observation | question | interest | note" })),
		}),
		execute: async (_toolCallId, params) => {
			const content = typeof params.text === "string" ? params.text : "";
			if (!content.trim()) {
				return { content: [{ type: "text" as const, text: "笔记内容不能为空。" }], details: {} };
			}
			try {
				const stored = appendShuiNote(agentDir, {
					text: content,
					kind: typeof params.kind === "string" ? params.kind : undefined,
					now: options.now,
				});
				return {
					content: [
						{
							type: "text" as const,
							text: stored.added ? `已记下私人笔记（${stored.note.id}）。` : "这条笔记已经记过了。",
						},
					],
					details: {},
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `写笔记失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {},
				};
			}
		},
	});
	const readTool = defineTool({
		name: "shui_read_notes",
		label: "查看私人笔记",
		description: "查看自己最近的私人笔记，可按关键词筛选。",
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "可选的关键词；不传则看最近几条" })),
			limit: Type.Optional(Type.Number({ description: "最多返回多少条（默认 8，最大 30）" })),
		}),
		execute: async (_toolCallId, params) => {
			const limit = Math.max(1, Math.min(30, Math.round(Number(params.limit) || 8)));
			const query = typeof params.query === "string" ? params.query.trim() : "";
			const notes = searchShuiNotes(agentDir, query, limit);
			if (notes.length === 0) {
				return {
					content: [
						{ type: "text" as const, text: query ? `没有找到包含「${query}」的笔记。` : "还没有私人笔记。" },
					],
					details: {},
				};
			}
			return {
				content: [
					{
						type: "text" as const,
						text: notes
							.map((note) => `- ${note.id} [${note.kind}] ${note.at.slice(0, 16)} ${note.text}`)
							.join("\n"),
					},
				],
				details: {},
			};
		},
	});
	return [writeTool, readTool];
}
