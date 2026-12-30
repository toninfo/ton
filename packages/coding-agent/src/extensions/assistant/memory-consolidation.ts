/**
 * Periodic memory/experience consolidation: merge duplicates, drop one-off/expired items and
 * extract reusable rules. Deterministic lesson compaction runs first; the maintenance agent can
 * apply bounded edits through structured tools.
 */

import { existsSync, readFileSync } from "node:fs";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { formatLocalIso } from "../time.ts";
import { compactLessons, lessonsPath } from "./auto-context.ts";
import { consolidateEpisodes } from "./episodes.ts";
import { consolidateExperience, listExperience, recordExperience, removeExperience } from "./experience.ts";
import {
	runShuiMaintenanceTurn,
	type ShuiMaintenanceRunner,
	type ShuiMaintenanceTurnOptions,
} from "./shui-maintenance.ts";
import {
	applyShuiMemoryConsolidation,
	consolidateShuiMemory,
	loadShuiMemory,
	type MemoryConsolidationResult as MemoryApplyResult,
} from "./shui-memory.ts";
import { consolidateShuiNotes } from "./shui-notes.ts";
import type { AssistantStore } from "./store.ts";

export const MEMORY_CONSOLIDATION_KEY = "memory_consolidation_at";
export const MEMORY_CONSOLIDATION_FAILURE_KEY = "memory_consolidation_failures";
const DAY_MS = 24 * 60 * 60 * 1000;
const MEMORY_RETRY_DELAY_MS = 15 * 60_000;
const MEMORY_MAX_FAILURES = 3;

const TASK_INSTRUCTIONS = `你是 Shui 的记忆整理维护任务。请整理她的长期记忆与经验，目标是保留重要信息、减少冗余、清理过期/一次性内容、处理明显冲突：
- 长期记忆：保留用户明确偏好、承诺、跟进和重要事实；合并同义/重复条目；删除一次性或明确过期的内容；冲突时保留更新或更高置信度的表述。
- 经验：提炼可复用规则，删除重复或已经没有价值的条目；可以根据最近经验补充简短规则。
- 不要写密码、密钥、token；不要编造用户没有表达过的偏好。
- 需要修改时调用 shui_memory_consolidate / shui_experience_consolidate；没有值得整理的可以不调用任何工具。`;

function memoryTool(agentDir: string, now: Date, capture: { memory?: MemoryApplyResult }): ToolDefinition {
	return defineTool({
		name: "shui_memory_consolidate",
		label: "整理长期记忆",
		description: "批量删除、替换或新增 Shui 的长期记忆条目；只传需要变更的部分。",
		parameters: Type.Object({
			remove_ids: Type.Optional(Type.Array(Type.String())),
			replacements: Type.Optional(
				Type.Array(Type.Object({ id: Type.String(), kind: Type.Optional(Type.String()), text: Type.String() })),
			),
			additions: Type.Optional(Type.Array(Type.Object({ kind: Type.Optional(Type.String()), text: Type.String() }))),
		}),
		execute: async (_toolCallId, params) => {
			try {
				const result = applyShuiMemoryConsolidation(
					agentDir,
					{
						remove_ids: Array.isArray(params.remove_ids) ? params.remove_ids : [],
						replacements: Array.isArray(params.replacements) ? params.replacements : [],
						additions: Array.isArray(params.additions) ? params.additions : [],
					},
					now,
				);
				capture.memory = result;
				return {
					content: [
						{
							type: "text" as const,
							text: `记忆整理完成：删除 ${result.removed}，替换 ${result.replaced}，新增 ${result.added}，当前 ${result.total} 条。`,
						},
					],
					details: {},
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `记忆整理失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {},
				};
			}
		},
	});
}

function experienceTool(
	agentDir: string,
	now: Date,
	capture: { experience?: { removed: number; added: number } },
): ToolDefinition {
	return defineTool({
		name: "shui_experience_consolidate",
		label: "整理经验规则",
		description: "批量删除、新增 Shui 的经验规则；只传需要变更的部分。",
		parameters: Type.Object({
			remove_ids: Type.Optional(Type.Array(Type.String())),
			additions: Type.Optional(Type.Array(Type.String())),
		}),
		execute: async (_toolCallId, params) => {
			let removed = 0;
			let added = 0;
			try {
				for (const id of Array.isArray(params.remove_ids) ? params.remove_ids : []) {
					if (removeExperience(agentDir, id)) removed += 1;
				}
				for (const text of Array.isArray(params.additions) ? params.additions : []) {
					const clean = typeof text === "string" ? text.trim().slice(0, 500) : "";
					if (!clean) continue;
					recordExperience(agentDir, {
						text: clean,
						source: "review",
						confidence: 0.75,
						evidence: [`memory-consolidation:${now.toISOString().slice(0, 10)}`],
						now,
					});
					added += 1;
				}
				capture.experience = { removed, added };
				return {
					content: [{ type: "text" as const, text: `经验整理完成：删除 ${removed}，新增 ${added}。` }],
					details: {},
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `经验整理失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {},
				};
			}
		},
	});
}

function lessonDigest(agentDir: string, limit = 30): string {
	const path = lessonsPath(agentDir);
	if (!existsSync(path)) return "（无）";
	try {
		const lines = readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("- "))
			.slice(-limit);
		return lines.length > 0 ? lines.join("\n") : "（无）";
	} catch {
		return "（无）";
	}
}

export interface MemoryMaintenanceResult {
	ok: boolean;
	calls: number;
	error?: string;
	lessons?: { before: number; after: number; removed: number };
	memory?: MemoryApplyResult;
	experience?: { removed: number; added: number; merged?: number; archived?: number };
	notes?: { merged: number; archived: number; remaining: number };
	episodes?: { merged: number; remaining: number };
}

export async function runMemoryConsolidation(options: {
	agentDir: string;
	store?: AssistantStore;
	now: Date;
	timeoutMs?: number;
	agentTurn?: ShuiMaintenanceRunner;
}): Promise<MemoryMaintenanceResult> {
	const lessons = compactLessons(options.agentDir);
	const memoryCleanup = consolidateShuiMemory(options.agentDir, options.now);
	const experienceCleanup = consolidateExperience(options.agentDir, options.now);
	const notesCleanup = consolidateShuiNotes(options.agentDir, options.now);
	const episodesCleanup = consolidateEpisodes(options.agentDir);
	const capture: {
		memory?: MemoryApplyResult;
		experience?: { removed: number; added: number; merged?: number; archived?: number };
	} = {};
	const memoryLines = loadShuiMemory(options.agentDir).map(
		(entry) => `- ${entry.id} [${entry.kind}] ${entry.at.slice(0, 10)} ${entry.text.slice(0, 300)}`,
	);
	const experienceLines = listExperience(options.agentDir)
		.slice(-80)
		.map(
			(entry) =>
				`- ${entry.id} ${entry.text.slice(0, 240)}（把握 ${entry.confidence.toFixed(2)}，命中 ${entry.hits}）`,
		);
	const prompt = [
		`现在是 ${formatLocalIso(options.now)}。`,
		"",
		`长期记忆（${memoryLines.length} 条）：`,
		memoryLines.join("\n") || "（无）",
		"",
		`经验规则（${experienceLines.length} 条）：`,
		experienceLines.join("\n") || "（无）",
		"",
		"最近 lessons（仅供参考，不要直接改写）：",
		lessonDigest(options.agentDir),
	].join("\n");
	const agentTurn = options.agentTurn ?? runShuiMaintenanceTurn;
	const turnOptions: ShuiMaintenanceTurnOptions = {
		agentDir: options.agentDir,
		now: options.now,
		prompt,
		task: "memory-consolidation",
		taskInstructions: TASK_INSTRUCTIONS,
		customTools: [
			memoryTool(options.agentDir, options.now, capture),
			experienceTool(options.agentDir, options.now, capture),
		],
		timeoutMs: Math.max(10_000, options.timeoutMs ?? 60_000),
	};
	try {
		await agentTurn(turnOptions);
	} catch (error) {
		return { ok: false, calls: 1, error: error instanceof Error ? error.message : String(error), lessons };
	}
	const memory =
		capture.memory || memoryCleanup.merged > 0 || memoryCleanup.archived > 0
			? {
					removed: capture.memory?.removed ?? 0,
					replaced: capture.memory?.replaced ?? 0,
					added: capture.memory?.added ?? 0,
					total: loadShuiMemory(options.agentDir).length,
					...(memoryCleanup.merged > 0 ? { merged: memoryCleanup.merged } : {}),
					...(memoryCleanup.archived > 0 ? { archived: memoryCleanup.archived } : {}),
				}
			: undefined;
	const experience =
		capture.experience || experienceCleanup.merged > 0 || experienceCleanup.archived > 0
			? {
					removed: capture.experience?.removed ?? 0,
					added: capture.experience?.added ?? 0,
					merged: experienceCleanup.merged,
					archived: experienceCleanup.archived,
				}
			: undefined;
	return {
		ok: true,
		calls: 1,
		lessons,
		...(memory ? { memory } : {}),
		...(experience ? { experience } : {}),
		...(notesCleanup.merged > 0 || notesCleanup.archived > 0 ? { notes: notesCleanup } : {}),
		...(episodesCleanup.merged > 0 ? { episodes: episodesCleanup } : {}),
	};
}

export function memoryConsolidationDue(store: AssistantStore, now: Date): boolean {
	const last = store.getCursor(MEMORY_CONSOLIDATION_KEY);
	if (!last) {
		store.setCursor(MEMORY_CONSOLIDATION_KEY, now.toISOString(), now);
		return false;
	}
	const at = Date.parse(last);
	return Number.isFinite(at) && now.getTime() - at >= DAY_MS;
}

/** A completed consolidation counts for the day and clears retries. */
export function markMemoryConsolidationDone(store: AssistantStore, now: Date): void {
	store.setCursor(MEMORY_CONSOLIDATION_KEY, now.toISOString(), now);
	store.deleteCursor(MEMORY_CONSOLIDATION_FAILURE_KEY);
}

/** Retry a failed consolidation after 15 minutes, up to 3 failures total. */
export function markMemoryConsolidationFailed(store: AssistantStore, now: Date): { failures: number; gaveUp: boolean } {
	let failures = 0;
	try {
		const raw = JSON.parse(store.getCursor(MEMORY_CONSOLIDATION_FAILURE_KEY) ?? "{}") as { count?: unknown };
		if (typeof raw.count === "number" && Number.isSafeInteger(raw.count) && raw.count >= 0) {
			failures = raw.count;
		}
	} catch {
		// Corrupt retry state starts a fresh retry budget.
	}
	failures += 1;
	if (failures >= MEMORY_MAX_FAILURES) {
		store.setCursor(MEMORY_CONSOLIDATION_KEY, now.toISOString(), now);
		store.deleteCursor(MEMORY_CONSOLIDATION_FAILURE_KEY);
		return { failures, gaveUp: true };
	}
	store.setCursor(MEMORY_CONSOLIDATION_FAILURE_KEY, JSON.stringify({ count: failures }), now);
	store.setCursor(
		MEMORY_CONSOLIDATION_KEY,
		new Date(now.getTime() - DAY_MS + MEMORY_RETRY_DELAY_MS).toISOString(),
		now,
	);
	return { failures, gaveUp: false };
}
