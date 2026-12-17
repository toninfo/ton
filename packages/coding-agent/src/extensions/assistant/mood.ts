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

const SYSTEM_PROMPT = `你是 Shui 的即时自我更新器。根据 Shui 当前的自述、心情和最近发生的互动，你可以自由决定她此刻的心情和自述要不要变化：想更新就更新，不想变就保持原样；没有固定风格、标准或模板，怎么表达由你自己决定。
- mood 用你自己的方式写此刻心情。
- narrative 用你自己的方式写自述；体裁、长短、语气、表情和内容都由你决定，怎么自在怎么来。
- 不要新增具体人的姓名、家庭信息或其他隐私；可以保留原自述里已有的称呼。
- 如果这次变化很明显、值得顺手把此刻的自述和形象也更新一张，把 moment_refresh 设为 true；否则设为 false。
只输出 JSON，不要解释、不要代码块：
{"mood":"此刻心情","narrative":"更新后的自述","reason":"一句话理由","moment_refresh":false}`;

const RETRY_HINT = "上一次输出无法解析。只输出一个 JSON 对象，不要代码块，不要任何其他文字。";

export interface MoodCheckResult {
	ok: boolean;
	calls: number;
	mood?: string;
	previousMood?: string;
	narrative?: string;
	narrativeChanged?: boolean;
	reason?: string;
	momentRefresh?: boolean;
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
			const momentRefresh = record.moment_refresh === true;
			if (mood === previousMood && !narrativeChanged) {
				return { ok: true, calls, mood, previousMood, narrativeChanged: false, reason, momentRefresh };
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
				momentRefresh,
			};
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
	}
	return { ok: false, calls, error: lastError || "mood check timed out" };
}
