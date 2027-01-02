/**
 * Daily brief delivery: post the deterministic brief into the Shui chat and remember that the
 * local day's period was sent so later ticks do not repeat it.
 */

import { type ChatMessage, postShuiNotice } from "./chat.ts";
import {
	type BriefPeriod,
	briefCursorKey,
	buildDailyBrief,
	type DailyBrief,
	localDateKey,
	scheduledBriefPeriod,
} from "./daily-brief.ts";
import type { AssistantStore } from "./store.ts";
import type { AssistantSettings } from "./types.ts";

export interface SendDailyBriefOptions {
	agentDir: string;
	store: AssistantStore;
	period: BriefPeriod;
	now: Date;
	runId?: number;
	/** Default true: records today's period as sent so the scheduled tick skips it. */
	markSent?: boolean;
}

export async function sendDailyBrief(
	options: SendDailyBriefOptions,
): Promise<{ brief: DailyBrief; message: ChatMessage }> {
	const brief = await buildDailyBrief(options.agentDir, { period: options.period, now: options.now });
	const message = await postShuiNotice(options.agentDir, { text: brief.text, now: options.now });
	if (options.markSent !== false) {
		options.store.setCursor(briefCursorKey(options.period), brief.date, options.now);
	}
	options.store.event({
		now: options.now,
		actor: "system",
		action: "briefing",
		...(options.runId !== undefined ? { runId: options.runId } : {}),
		detail: {
			period: options.period,
			date: brief.date,
			chars: brief.text.length,
			counts: brief.counts,
			message_id: message.id,
		},
	});
	return { brief, message };
}

export interface ScheduledBriefResult {
	sent: boolean;
	period?: BriefPeriod;
	reason: string;
	brief?: DailyBrief;
}

/** Send the morning/evening brief when its window is open and it has not gone out today. */
export async function maybeSendScheduledBrief(options: {
	agentDir: string;
	store: AssistantStore;
	settings: AssistantSettings;
	now: Date;
	runId?: number;
}): Promise<ScheduledBriefResult> {
	const period = scheduledBriefPeriod(options.settings.briefing, options.now);
	if (!period) return { sent: false, reason: "outside-window" };
	const date = localDateKey(options.now);
	if (options.store.getCursor(briefCursorKey(period)) === date) {
		return { sent: false, reason: "already-sent", period };
	}
	const { brief } = await sendDailyBrief({
		agentDir: options.agentDir,
		store: options.store,
		period,
		now: options.now,
		...(options.runId !== undefined ? { runId: options.runId } : {}),
	});
	return { sent: true, reason: "sent", period, brief };
}
