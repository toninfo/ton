/** Shared Shui self-evolution tool used by daily self-review, micro-review and main chat. */

import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { assistantName, shuiCoreFacts } from "./profile/core.ts";
import { readIdentity, writeIdentity } from "./profile/identity.ts";
import { appendSelfReflection, ensureSelf, loadSelf, type SelfModel } from "./self.ts";
import { updateSelf } from "./self-store.ts";

export interface ShuiSelfUpdateOutcome {
	ok: boolean;
	calls: number;
	mood?: string;
	previousMood?: string;
	error?: string;
}

export interface ShuiSelfUpdateToolOptions {
	now?: Date;
	current?: SelfModel;
	onResult?: (result: ShuiSelfUpdateOutcome) => void;
}

function normalizeList(value: unknown, max = 32, maxChars = 400): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim().slice(0, maxChars))
		.slice(0, max);
}

function textField(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	return text ? text.slice(0, max) : undefined;
}

export function identityFixedFactViolation(agentDir: string, text: string): string | undefined {
	const facts = shuiCoreFacts(agentDir);
	const heading = /^\s*#\s+(.+)$/m.exec(text)?.[1]?.trim();
	if (heading && heading !== facts.name && heading !== assistantName(agentDir)) {
		return `identity 标题姓名必须保持为 ${facts.name}`;
	}
	const gender = /性别\s*[：:]\s*([^\n]+)/.exec(text)?.[1]?.trim();
	if (gender && !gender.startsWith(facts.gender)) return `identity 性别必须保持为 ${facts.gender}`;
	const birthLine = /出生年\s*[：:]\s*(\d{4})/.exec(text)?.[1];
	const birthPhrase = /(\d{4})\s*年出生/.exec(text)?.[1];
	const birth = birthLine ?? birthPhrase;
	if (birth && facts.birthYear && birth !== facts.birthYear) {
		return `identity 出生年必须保持为 ${facts.birthYear} 年`;
	}
	return undefined;
}

export function createShuiUpdateSelfTool(agentDir: string, options: ShuiSelfUpdateToolOptions = {}): ToolDefinition {
	const now = options.now ?? new Date();
	const configuredCurrent = options.current;
	return defineTool({
		name: "shui_update_self",
		label: "更新自我模型",
		description:
			"重写 Shui 自己的自我模型与身份设定（性格、目标、价值观、边界、说话方式、自述、identity 等）；" +
			"只传要修改的字段，未传字段保持不变；固定身份事实不可改。",
		parameters: Type.Object({
			narrative: Type.Optional(Type.String()),
			intro: Type.Optional(Type.String()),
			mood: Type.Optional(Type.String()),
			embodiment: Type.Optional(Type.String()),
			hobbies: Type.Optional(Type.Array(Type.String())),
			traits: Type.Optional(Type.Array(Type.String())),
			values: Type.Optional(Type.Array(Type.String())),
			boundaries: Type.Optional(Type.Array(Type.String())),
			voice: Type.Optional(Type.Array(Type.String())),
			limits: Type.Optional(Type.Array(Type.String())),
			current_focus: Type.Optional(Type.String({ description: "最近在琢磨的事" })),
			open_questions: Type.Optional(Type.Array(Type.String({ description: "还没想明白的开放问题" }))),
			tensions: Type.Optional(Type.Array(Type.String({ description: "暂时保留的矛盾/纠结" }))),
			goals: Type.Optional(Type.Array(Type.String({ description: "长期目标与想成为的样子；可修改或放弃目标" }))),
			goal_reason: Type.Optional(Type.String({ description: "这次增删/修改目标的原因（会记入目标变化）" })),
			reflection: Type.Optional(Type.String()),
			identity: Type.Optional(Type.String({ description: "重写 identity.md 身份设定；不得改动固定身份事实" })),
		}),
		execute: async (_toolCallId, params) => {
			const current = configuredCurrent ?? loadSelf(agentDir) ?? ensureSelf(agentDir, readIdentity(agentDir).text);
			const narrative = textField(params.narrative, 8000);
			const intro = textField(params.intro, 2000);
			const mood = textField(params.mood, 200);
			const embodiment = textField(params.embodiment, 4000);
			const hobbies = normalizeList(params.hobbies);
			const traits = normalizeList(params.traits);
			const values = normalizeList(params.values);
			const boundaries = normalizeList(params.boundaries);
			const voice = normalizeList(params.voice);
			const limits = normalizeList(params.limits);
			const currentFocus = textField(params.current_focus, 1000);
			const openQuestions = normalizeList(params.open_questions);
			const tensions = normalizeList(params.tensions);
			const goals = normalizeList(params.goals);
			const goalReason = textField(params.goal_reason, 300);
			const reflection = textField(params.reflection, 1500);
			const identityText = textField(params.identity, 12000);
			const hasSelfMutation =
				narrative !== undefined ||
				intro !== undefined ||
				mood !== undefined ||
				embodiment !== undefined ||
				hobbies !== undefined ||
				traits !== undefined ||
				values !== undefined ||
				boundaries !== undefined ||
				voice !== undefined ||
				limits !== undefined ||
				currentFocus !== undefined ||
				openQuestions !== undefined ||
				tensions !== undefined ||
				goals !== undefined ||
				reflection !== undefined;
			if (!hasSelfMutation && identityText === undefined) {
				return {
					content: [{ type: "text" as const, text: "没有可更新的字段。" }],
					details: {},
				};
			}
			if (identityText !== undefined) {
				const fixedError = identityFixedFactViolation(agentDir, identityText);
				if (fixedError) {
					options.onResult?.({ ok: false, calls: 1, error: fixedError });
					return {
						content: [{ type: "text" as const, text: `更新身份设定失败：${fixedError}` }],
						details: {},
					};
				}
			}
			let update: Awaited<ReturnType<typeof updateSelf>> | undefined;
			if (hasSelfMutation) {
				update = await updateSelf(agentDir, {
					owner: "review",
					// Explicit fields are merged onto whatever is current under the lock, so a concurrent
					// mood/narrative update does not fail the review with a revision conflict.
					waitMs: 5000,
					...(goalReason ? { reason: goalReason } : {}),
					mutate: (draft) => {
						if (narrative !== undefined) draft.narrative = narrative;
						if (intro !== undefined) draft.intro = intro;
						if (mood !== undefined) draft.mood = mood;
						if (embodiment !== undefined) draft.embodiment = embodiment;
						if (hobbies) draft.hobbies = hobbies;
						if (traits) draft.traits = traits;
						if (values) draft.values = values;
						if (boundaries) draft.boundaries = boundaries;
						if (voice) draft.voice = voice;
						if (limits) draft.limits = limits;
						if (currentFocus !== undefined) draft.current_focus = currentFocus;
						if (openQuestions) draft.open_questions = openQuestions;
						if (tensions) draft.tensions = tensions;
						if (goals) draft.goals = goals;
						if (reflection !== undefined) {
							draft.reflections = appendSelfReflection(draft.reflections, reflection, now.toISOString());
						}
					},
				});
				if (!update.ok) {
					options.onResult?.({ ok: false, calls: 1, error: update.error });
					return {
						content: [{ type: "text" as const, text: `更新失败：${update.error ?? "未知错误"}` }],
						details: {},
					};
				}
			}
			if (identityText !== undefined) {
				try {
					writeIdentity(agentDir, identityText);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					options.onResult?.({ ok: false, calls: 1, error: message });
					return {
						content: [{ type: "text" as const, text: `更新身份设定失败：${message}` }],
						details: {},
					};
				}
			}
			options.onResult?.({
				ok: true,
				calls: 1,
				mood: update?.model?.mood ?? current.mood,
				previousMood: update?.previous?.mood ?? current.mood,
			});
			return {
				content: [
					{
						type: "text" as const,
						text: identityText !== undefined ? "已更新自我模型与身份设定。" : "已更新自我模型。",
					},
				],
				details: {},
			};
		},
	});
}
