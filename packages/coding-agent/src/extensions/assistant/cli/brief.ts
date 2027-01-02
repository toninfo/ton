import { type BriefPeriod, buildDailyBrief, defaultBriefPeriod } from "../daily-brief.ts";
import { sendDailyBrief } from "../daily-brief-delivery.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { parse, parseNow } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

export async function runBriefCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", now: "value", send: "flag" });
	const [rawPeriod] = parsed.positionals;
	if (rawPeriod !== undefined && rawPeriod !== "morning" && rawPeriod !== "evening") {
		throw new AssistantError(`unknown brief period "${rawPeriod}" (expected morning or evening)`);
	}
	const now = parseNow(parsed);
	const period: BriefPeriod = rawPeriod ?? defaultBriefPeriod(now);
	if (parsed.flag("send")) {
		const { brief, message } = await sendDailyBrief({
			agentDir: service.agentDir,
			store: service.store,
			period,
			now,
		});
		out({ schema: 1, ok: true, sent: true, message_id: message.id, brief }, () => brief.text);
		return 0;
	}
	const brief = await buildDailyBrief(service.agentDir, { period, now });
	out({ schema: 1, ok: true, sent: false, brief }, () => brief.text);
	return 0;
}
