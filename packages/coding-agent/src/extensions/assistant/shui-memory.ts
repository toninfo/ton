/**
 * Shui's lightweight long-term memory: short durable notes distilled from conversations and
 * maintenance reviews (preferences, follow-ups, important summaries). Kept separate from the
 * evolving self-model, the user profile, and `lessons.md` (auto-task instructions).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import { isRecord, str } from "./util.ts";

export const SHUI_MEMORY_FILENAME = "shui-memory.json";
const MAX_ENTRIES = 40;
const MAX_TEXT = 600;

export type ShuiMemoryKind = "summary" | "preference" | "followup" | "fact" | "note";
const KINDS: readonly ShuiMemoryKind[] = ["summary", "preference", "followup", "fact", "note"];

export interface ShuiMemoryEntry {
	at: string;
	kind: ShuiMemoryKind;
	text: string;
}

export function shuiMemoryPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), SHUI_MEMORY_FILENAME);
}

function normalizeKind(value: unknown): ShuiMemoryKind {
	return typeof value === "string" && (KINDS as readonly string[]).includes(value)
		? (value as ShuiMemoryKind)
		: "note";
}

export function loadShuiMemory(agentDir: string): ShuiMemoryEntry[] {
	const path = shuiMemoryPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || !Array.isArray(raw.entries)) return [];
		return raw.entries
			.filter((entry): entry is Record<string, unknown> => isRecord(entry))
			.map((entry) => ({
				at: str(entry.at) || new Date(0).toISOString(),
				kind: normalizeKind(entry.kind),
				text: str(entry.text).trim().slice(0, MAX_TEXT),
			}))
			.filter((entry) => entry.text.length > 0)
			.slice(-MAX_ENTRIES);
	} catch {
		return [];
	}
}

function saveShuiMemory(agentDir: string, entries: ShuiMemoryEntry[]): void {
	atomicWriteFile(
		shuiMemoryPath(agentDir),
		`${JSON.stringify({ schema: 1, entries: entries.slice(-MAX_ENTRIES) }, null, 2)}\n`,
	);
}

export function appendShuiMemory(
	agentDir: string,
	input: { text: string; kind?: ShuiMemoryKind | string; now?: Date },
): { entry: ShuiMemoryEntry; added: boolean } {
	const text = input.text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
	if (!text) throw new Error("记忆内容不能为空");
	const kind = normalizeKind(input.kind);
	const now = input.now ?? new Date();
	const entries = loadShuiMemory(agentDir);
	const duplicate = entries.slice(-20).find((entry) => entry.text === text && entry.kind === kind);
	if (duplicate) return { entry: duplicate, added: false };
	const entry: ShuiMemoryEntry = { at: now.toISOString(), kind, text };
	entries.push(entry);
	saveShuiMemory(agentDir, entries);
	return { entry, added: true };
}

export function renderShuiMemory(agentDir: string, options: { limit?: number; maxBytes?: number } = {}): string {
	const entries = loadShuiMemory(agentDir).slice(-(options.limit ?? 12));
	const maxBytes = options.maxBytes ?? 1600;
	const lines: string[] = [];
	for (const entry of [...entries].reverse()) {
		const line = `- [${entry.kind}] ${entry.at.slice(0, 10)} ${entry.text}`;
		if (Buffer.byteLength([line, ...lines].join("\n")) > maxBytes) break;
		lines.push(line);
	}
	return lines.join("\n");
}

export function shuiRememberTool(
	agentDir: string,
	options: { now?: Date; onRemember?: (entry: ShuiMemoryEntry, added: boolean) => void } = {},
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
