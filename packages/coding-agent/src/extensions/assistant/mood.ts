/**
 * Lightweight self-update between daily self-reviews: after meaningful events, Shui's maintenance
 * agent decides whether her mood or narrative actually changed, using the same persona and
 * state tools as the rest of her mind.
 */

import { Type } from "typebox";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { defineTool } from "../../core/extensions/types.ts";
import { formatLocalIso } from "../time.ts";
import { requestMomentRefresh } from "./moment.ts";
import { loadSelf } from "./self.ts";
import { updateSelf } from "./self-store.ts";
import { recentEventDigest } from "./shui-events.ts";
import {
	runShuiMaintenanceTurn,
	type ShuiMaintenanceRunner,
	type ShuiMaintenanceTurnOptions,
} from "./shui-maintenance.ts";

const MOOD_TASK = `你在即时更新自己的状态：根据你当前的自述、心情和最近发生的互动，你可以自由决定此刻的心情和自述要不要变化。想更新就更新，不想变就保持原样；没有固定风格、标准或模板，怎么表达由你自己决定。
- mood 用你自己的方式写此刻心情，这是本次最常更新的内容。
- narrative 是长期自我叙述，不必每次心情波动都改：只有确实形成新的稳定认识、或对方明确希望你写下来时才更新；否则省略（长期 narrative/intro 主要交给每日复盘、反馈复盘和主对话）。
- 固定身份事实（姓名、性别、出生年/年龄、人类身份、基础面容、与用户的关系、2026 年加入 ton）不可改写；除此之外你可以自由写任何你想起到的人、关系和经历，只要不写入密码、密钥、token 等凭据即可。
- 心情、自述、性格、看法和形象风格的变化都由你决定，可以随互动自然更新，也可以完全重塑。
- 默认不要预约新的自述：moment_refresh 省略或设为 false、moment_after_minutes 填 0。只有这次确实带来明显情绪转折、或有明确后续事件想记录时才设为 true，并给出你的下次时间（正整数分钟，不设最短间隔）；不要为了维持更新而预约。
- 如果需要变化，调用一次 shui_update_mood 提交；不需要变化时不要调用工具。`;

export interface MoodCheckResult {
	ok: boolean;
	calls: number;
	mood?: string;
	previousMood?: string;
	narrative?: string;
	narrativeChanged?: boolean;
	reason?: string;
	momentRefresh?: boolean;
	momentAfterMinutes?: number;
	momentScheduled?: boolean;
	conflict?: boolean;
	error?: string;
}

export interface MoodUpdateToolOptions {
	now?: Date;
	/** When provided, the revision check uses this snapshot; otherwise the latest self is read at call time. */
	current?: { revision: number; mood: string; narrative: string };
	onResult?: (result: MoodCheckResult) => void;
	/** Defaults to true: changed mood/narrative schedules a future moment when requested. */
	scheduleMoment?: boolean;
	/** Called when a submitted narrative repeats recent ones and needs a retry. */
	onRepeat?: (reason: string) => void;
}

function followupMinutes(value: unknown): number | undefined {
	const raw = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(raw) || raw < 1 || raw > 7 * 24 * 60) return undefined;
	return Math.round(raw);
}

function narrativeBigrams(text: string): Set<string> {
	const clean = text.replace(/\s+/g, "").trim();
	const set = new Set<string>();
	for (let index = 0; index + 2 <= clean.length; index += 1) set.add(clean.slice(index, index + 2));
	return set;
}

function repeatedMoodNarrative(
	candidate: string,
	current: { narrative: string; narrative_history?: { text: string }[] },
): string | undefined {
	const clean = candidate.trim();
	if (clean.length < 12) return undefined;
	const unique = [
		...new Set([current.narrative.trim(), ...(current.narrative_history ?? []).map((entry) => entry.text.trim())]),
	].filter((text) => text.length >= 12);
	const candidateGrams = narrativeBigrams(clean);
	if (candidateGrams.size === 0) return undefined;
	for (const previousText of unique) {
		if (previousText === clean) return clean.slice(0, 24);
		const previousGrams = narrativeBigrams(previousText);
		let overlap = 0;
		for (const gram of candidateGrams) if (previousGrams.has(gram)) overlap += 1;
		const union = candidateGrams.size + previousGrams.size - overlap;
		if (union > 0 && overlap / union >= 0.62) return clean.slice(0, 24);
	}
	return undefined;
}

export function createMoodUpdateTool(agentDir: string, options: MoodUpdateToolOptions = {}): ToolDefinition {
	return defineTool({
		name: "shui_update_mood",
		label: "更新心情与自述",
		description: "更新 Shui 此刻的心情和/或自述；不需要变化时不要调用。",
		parameters: Type.Object({
			mood: Type.Optional(Type.String({ description: "此刻心情，用你喜欢的表达" })),
			narrative: Type.Optional(Type.String({ description: "更新后的自述；不想改自述就省略" })),
			reason: Type.Optional(Type.String({ description: "一句话理由" })),
			moment_refresh: Type.Optional(
				Type.Boolean({ description: "是否值得稍后再写一条新自述；默认 false，只有确实想时设为 true" }),
			),
			moment_after_minutes: Type.Optional(
				Type.Number({ description: "多久之后再写（正整数分钟）；不需要时填 0 或省略" }),
			),
		}),
		execute: async (_toolCallId, params) => {
			const now = options.now ?? new Date();
			const current = options.current ?? loadSelf(agentDir);
			if (!current) {
				const failure: MoodCheckResult = { ok: false, calls: 1, error: "self.json 不存在" };
				options.onResult?.(failure);
				return {
					content: [{ type: "text" as const, text: "更新失败：self.json 不存在。" }],
					details: {},
				};
			}
			const reason = typeof params.reason === "string" ? params.reason.trim().slice(0, 200) : "";
			const rawMood = typeof params.mood === "string" ? params.mood.trim().slice(0, 200) : "";
			const rawNarrative = typeof params.narrative === "string" ? params.narrative.trim().slice(0, 8000) : "";
			const mood = rawMood || current.mood;
			const narrativeChanged = Boolean(rawNarrative) && rawNarrative !== current.narrative;
			if (narrativeChanged) {
				const repeated = repeatedMoodNarrative(rawNarrative, current);
				if (repeated) {
					const reason = `新自述与最近的自述太相似（重复了「${repeated}」），请换一个明显不同的角度或表达重新写；如果确实不想改自述，可以不传 narrative。`;
					options.onRepeat?.(reason);
					return { content: [{ type: "text" as const, text: reason }], details: {} };
				}
			}
			const momentAfterMinutes = followupMinutes(params.moment_after_minutes);
			const momentRefresh = params.moment_refresh === true && momentAfterMinutes !== undefined;
			const base: MoodCheckResult = {
				ok: true,
				calls: 1,
				mood,
				previousMood: current.mood,
				narrativeChanged,
				reason,
				momentRefresh,
				...(momentRefresh && momentAfterMinutes !== undefined ? { momentAfterMinutes } : {}),
			};
			if (mood === current.mood && !narrativeChanged) {
				if (!rawMood && !rawNarrative) {
					return {
						content: [{ type: "text" as const, text: "缺少 mood 或 narrative，没有可更新的内容。" }],
						details: {},
					};
				}
				options.onResult?.(base);
				return { content: [{ type: "text" as const, text: "保持原样。" }], details: {} };
			}
			const update = await updateSelf(agentDir, {
				owner: "mood",
				expectedRevision: current.revision,
				mutate: (draft) => {
					draft.mood = mood;
					if (narrativeChanged) draft.narrative = rawNarrative;
				},
			});
			if (!update.ok) {
				const failure: MoodCheckResult = {
					ok: false,
					calls: 1,
					conflict: update.conflict,
					error: update.error,
				};
				options.onResult?.(failure);
				return {
					content: [{ type: "text" as const, text: `更新失败：${update.error ?? "未知错误"}` }],
					details: {},
				};
			}
			let momentScheduled = false;
			if (momentRefresh && momentAfterMinutes !== undefined && options.scheduleMoment !== false) {
				requestMomentRefresh(agentDir, { now, reason: "mood", afterMinutes: momentAfterMinutes });
				momentScheduled = true;
			}
			options.onResult?.({
				...base,
				previousMood: update.previous?.mood ?? current.mood,
				narrative: update.model?.narrative ?? rawNarrative,
				...(momentScheduled ? { momentScheduled: true } : {}),
			});
			return {
				content: [
					{
						type: "text" as const,
						text: momentScheduled ? "已更新心情与自述，并安排稍后再写新自述。" : "已更新心情与自述。",
					},
				],
				details: {},
			};
		},
	});
}

export async function runMoodCheck(options: {
	agentDir: string;
	now: Date;
	/** Short event lines, already stripped of private details. */
	events: string[];
	/** What happened in this tick (batch titles, triage reason). */
	context: string;
	timeoutMs?: number;
	/** Tests inject a fake maintenance agent turn. */
	agentTurn?: ShuiMaintenanceRunner;
}): Promise<MoodCheckResult> {
	const current = loadSelf(options.agentDir);
	if (!current) return { ok: false, calls: 0, error: "self.json 不存在" };
	const capture: { result?: MoodCheckResult } = {};
	const recentNarratives = (current.narrative_history ?? [])
		.slice(-5)
		.map((entry) => `- ${entry.at.slice(0, 16)} ${entry.text.slice(0, 240)}`);
	const eventDigest = recentEventDigest(options.agentDir, { now: options.now, maxChars: 1200 });
	const basePrompt = [
		`现在是 ${formatLocalIso(options.now)}。`,
		"",
		eventDigest ? `最近真实发生的事：\n${eventDigest}` : "",
		`当前心情：${current.mood}`,
		`当前自述：\n${current.narrative || "（还没有自述）"}`,
		recentNarratives.length > 0 ? `最近自述历史（只用来避免复读，不是限制）：\n${recentNarratives.join("\n")}` : "",
		options.context ? `刚刚这一轮：\n${options.context}` : "",
		options.events.length ? `最近的互动：\n${options.events.join("\n")}` : "",
	]
		.filter(Boolean)
		.join("\n\n");
	const agentTurn = options.agentTurn ?? runShuiMaintenanceTurn;
	let repeatReason = "";
	const customTool = createMoodUpdateTool(options.agentDir, {
		now: options.now,
		current,
		onResult: (result) => {
			capture.result = result;
		},
		onRepeat: (reason) => {
			repeatReason = reason;
		},
	});
	try {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			capture.result = undefined;
			const prompt = attempt === 0 ? basePrompt : `${basePrompt}\n\n${repeatReason}`;
			const turnOptions: ShuiMaintenanceTurnOptions = {
				agentDir: options.agentDir,
				now: options.now,
				prompt,
				task: "mood",
				taskInstructions: MOOD_TASK,
				customTools: [customTool],
				timeoutMs: options.timeoutMs ?? 45_000,
			};
			await agentTurn(turnOptions);
			if (capture.result || !repeatReason) break;
		}
	} catch (error) {
		return { ok: false, calls: 1, error: error instanceof Error ? error.message : String(error) };
	}
	if (capture.result) return capture.result;
	return {
		ok: true,
		calls: 1,
		mood: current.mood,
		previousMood: current.mood,
		narrativeChanged: false,
		reason: "保持原样",
		momentRefresh: false,
	};
}
