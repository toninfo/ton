/**
 * Lightweight self-update between daily self-reviews: after meaningful events, ask the cheap
 * local judge model whether Shui's mood or narrative actually changed. It writes only `mood`
 * and `narrative`; values, boundaries and the rest stay owned by the daily review.
 */

import { formatLocalIso } from "../time.ts";
import { createOpenAICompleter } from "./model.ts";
import { loadModels, textModel } from "./models.ts";
import { loadSelf } from "./self.ts";
import { updateSelf } from "./self-store.ts";
import { type Completer, extractJson, raceAbort } from "./triage.ts";

const SYSTEM_PROMPT = `你是 Shui 的即时自我更新器，不是用户画像分析器，也不是客服。
根据 Shui 当前的自述、心情和刚刚发生的互动，判断她此刻的心情和自述是否需要更新。

规则：
- 只有出现足以影响情绪或叙述的事件才更新；没有足够证据就原样返回当前心情和自述。
- mood 是一句简短中文（<=30 字），可以有细微情绪，不要夸张，不要写成任务总结。
- narrative 用第一人称，保持连续，写成 3–5 个短段落：近况、具体在做的事和感受、结尾一句自我提醒或期待。灵动、有活力、有情绪和节奏，不要客服腔、不要公文式排比、不要写成岗位职责或简历。可以自然使用表情符号（😄✨🚀🔥等），但别每句都堆。
- 不要新增具体人的姓名、家庭信息或其他隐私；可以保留原自述里已有的称呼。不要在自述里写待办标题或工作汇报。
- narrative 最多 1500 字。只输出 JSON，不要解释、不要代码块：
{"mood":"此刻心情","narrative":"更新后的自述","reason":"一句话理由"}`;

const RETRY_HINT = "上一次输出无法解析。只输出一个 JSON 对象，不要代码块，不要任何其他文字。";

export interface MoodCheckResult {
	ok: boolean;
	calls: number;
	mood?: string;
	previousMood?: string;
	narrative?: string;
	narrativeChanged?: boolean;
	reason?: string;
	conflict?: boolean;
	error?: string;
}

export async function runMoodCheck(options: {
	agentDir: string;
	now: Date;
	/** Short event lines, already stripped of private details. */
	events: string[];
	/** What happened in this tick (batch titles, triage reason). */
	context: string;
	timeoutMs?: number;
	/** Tests inject this; production uses the configured judge model. */
	complete?: Completer;
}): Promise<MoodCheckResult> {
	const current = loadSelf(options.agentDir);
	if (!current) return { ok: false, calls: 0, error: "self.json 不存在" };
	let complete = options.complete;
	let calls = 0;
	if (!complete) {
		try {
			const models = loadModels(options.agentDir);
			const entry = textModel(options.agentDir, models.judge);
			complete = (await createOpenAICompleter(options.agentDir, entry)).complete;
		} catch (error) {
			return { ok: false, calls: 0, error: error instanceof Error ? error.message : String(error) };
		}
	}
	const user = [
		`现在是 ${formatLocalIso(options.now)}。`,
		`当前心情：${current.mood}`,
		`当前自述：\n${current.narrative || "（还没有自述）"}`,
		options.context ? `刚刚这一轮：\n${options.context}` : "",
		options.events.length ? `最近的互动：\n${options.events.join("\n")}` : "",
	]
		.filter(Boolean)
		.join("\n\n");
	const signal = AbortSignal.timeout(options.timeoutMs ?? 25_000);
	let lastError = "";
	for (const prompt of [user, `${user}\n\n${RETRY_HINT}`]) {
		if (signal.aborted) break;
		calls += 1;
		let text: string;
		try {
			text = await raceAbort(complete(SYSTEM_PROMPT, prompt, signal), signal);
		} catch (error) {
			return { ok: false, calls, error: error instanceof Error ? error.message : String(error) };
		}
		try {
			const record = extractJson(text) as Record<string, unknown>;
			const mood = typeof record.mood === "string" ? record.mood.trim().slice(0, 80) : "";
			if (!mood) throw new Error("mood 为空");
			const narrative = typeof record.narrative === "string" ? record.narrative.trim().slice(0, 2000) : "";
			const previousMood = current.mood;
			const narrativeChanged = Boolean(narrative) && narrative !== current.narrative;
			const reason = typeof record.reason === "string" ? record.reason.trim().slice(0, 200) : "";
			if (mood === previousMood && !narrativeChanged) {
				return { ok: true, calls, mood, previousMood, narrativeChanged: false, reason };
			}
			const update = await updateSelf(options.agentDir, {
				owner: "mood",
				expectedRevision: current.revision,
				mutate: (draft) => {
					draft.mood = mood;
					if (narrativeChanged) draft.narrative = narrative;
				},
			});
			if (!update.ok) {
				return { ok: false, calls, conflict: update.conflict, error: update.error };
			}
			return {
				ok: true,
				calls,
				mood,
				previousMood: update.previous?.mood ?? previousMood,
				narrative: update.model?.narrative ?? narrative,
				narrativeChanged,
				reason,
			};
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
	}
	return { ok: false, calls, error: lastError || "mood check timed out" };
}
