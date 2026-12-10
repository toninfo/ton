/**
 * Lightweight mood update between daily self-reviews: after meaningful events, ask the cheap
 * local judge model whether Shui's mood actually changed. It only writes `self.json#mood`; the
 * narrative, values and boundaries stay owned by the daily review.
 */

import { formatLocalIso } from "../time.ts";
import { createOpenAICompleter } from "./model.ts";
import { loadModels, textModel } from "./models.ts";
import { loadSelf, saveSelf } from "./self.ts";
import { type Completer, extractJson, raceAbort } from "./triage.ts";

const SYSTEM_PROMPT = `你是 Shui 的即时心情更新器，不是用户画像分析器，也不是客服。
根据 Shui 当前的心情、自己的状态和刚刚发生的互动，判断她此刻的心情。

规则：
- 只有出现足以影响情绪的事件才改变心情；没有足够证据就原样返回当前心情。
- 心情是一句简短中文（<=30 字），可以有细微情绪，不要夸张，不要写成任务总结。
- 不要提及任何具体人的姓名、家庭信息或其他隐私；不要在心情里写待办标题。
- 只输出 JSON，不要解释、不要代码块：
{"mood":"此刻心情","reason":"一句话理由"}`;

const RETRY_HINT = "上一次输出无法解析。只输出一个 JSON 对象，不要代码块，不要任何其他文字。";

export interface MoodCheckResult {
	ok: boolean;
	calls: number;
	mood?: string;
	previousMood?: string;
	reason?: string;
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
		options.context ? `刚刚这一轮：\n${options.context}` : "",
		options.events.length ? `最近的互动：\n${options.events.join("\n")}` : "",
	]
		.filter(Boolean)
		.join("\n\n");
	const signal = AbortSignal.timeout(options.timeoutMs ?? 15_000);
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
			const next = loadSelf(options.agentDir) ?? current;
			const previousMood = next.mood;
			const reason = typeof record.reason === "string" ? record.reason.trim().slice(0, 200) : "";
			if (mood === previousMood) return { ok: true, calls, mood, previousMood, reason };
			next.mood = mood;
			next.revision += 1;
			next.updated_at = options.now.toISOString();
			saveSelf(options.agentDir, next);
			return { ok: true, calls, mood, previousMood, reason };
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
	}
	return { ok: false, calls, error: lastError || "mood check timed out" };
}
