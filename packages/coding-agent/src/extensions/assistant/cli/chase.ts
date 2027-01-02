import { APP_NAME } from "../../../config.ts";
import {
	CHASE_EMAIL_COOLDOWN_HOURS,
	type ChaseEntry,
	collectChaseEntries,
	formatChaseTime,
	type SendChaseResult,
	sendChase,
} from "../chase.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { parse, parseNow, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

function entryLine(entry: ChaseEntry): string {
	const bits = [`已等 ${entry.waiting_text}`];
	if (entry.due) bits.push(`${entry.overdue ? "已过约定" : "约定"} ${entry.due}`);
	if (entry.reply.state === "replied") bits.push("对方可能已回复");
	else if (entry.reply.state === "waiting") bits.push("对方还没回复");
	else bits.push("无法自动核对回复");
	if (entry.chases > 0) {
		const when = entry.last_chased_at ? `（最近 ${formatChaseTime(entry.last_chased_at)}）` : "";
		bits.push(`已催办 ${entry.chases} 次${when}`);
	}
	return `- ${entry.id} 等 ${entry.peer || "对方"}：${entry.title} · ${bits.join(" · ")}`;
}

function sendFailureText(result: SendChaseResult): string {
	switch (result.reason) {
		case "already-replied":
			return `未发送：对方可能已回复${result.last_at ? `（${formatChaseTime(result.last_at)}）` : ""}，先确认再决定要不要追。`;
		case "no-email":
			return `未发送：没有可用的内部邮箱，请用 --to <邮箱> 指定，或把下面的文案发给对方：\n${result.draft ?? ""}`;
		case "external-recipient":
			return `未发送：${result.to ?? "目标"} 不在公司内部邮箱（@opennews.com.cn），催办只代发给内部同事。`;
		case "cooldown":
			return `未发送：这个任务${result.last_at ? ` ${formatChaseTime(result.last_at)} ` : "刚"}催过，${CHASE_EMAIL_COOLDOWN_HOURS} 小时内不重复发送。`;
		case "duplicate":
			return `未发送（防重复）：${result.existing?.subject ?? "同样的邮件"} 已发过。`;
		case "ambiguous":
			return "找到多个匹配任务，请用完整的任务 id。";
		default:
			return `未发送：任务不存在或不是待回执任务（${result.reason ?? "not-found"}）。`;
	}
}

export async function runChaseCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		now: "value",
		to: "value",
		account: "value",
		reason: "value",
	});
	const [sub, id] = parsed.positionals;
	const action = sub ?? "list";
	if (action === "list") {
		const now = parseNow(parsed);
		const chases = await collectChaseEntries(service.agentDir, now);
		out({ schema: 1, chases }, () =>
			chases.length === 0 ? "没有待回执的任务" : chases.map((entry) => entryLine(entry)).join("\n"),
		);
		return 0;
	}
	if (action === "draft") {
		const now = parseNow(parsed);
		const ref = id?.trim();
		if (!ref) throw new AssistantError("chase draft 需要任务 id");
		const chases = await collectChaseEntries(service.agentDir, now);
		const entry = chases.find((item) => item.id === ref) ?? chases.find((item) => item.id.startsWith(ref));
		if (!entry) {
			out({ schema: 1, ok: false, reason: "not-found" }, () => `找不到待回执任务：${ref}`);
			return 1;
		}
		const hint =
			entry.channel === "email"
				? `\n\n（公司内部同事可发：${APP_NAME} assistant chase send ${entry.id}${entry.email ? ` --to ${entry.email}` : " --to <邮箱>"}）`
				: "";
		out(
			{
				schema: 1,
				ok: true,
				id: entry.id,
				peer: entry.peer,
				channel: entry.channel,
				...(entry.email ? { email: entry.email } : {}),
				waiting_text: entry.waiting_text,
				reply: entry.reply,
				draft: entry.draft,
				hint: hint.trim(),
			},
			() => `${entryLine(entry)}\n\n${entry.draft}${hint}`,
		);
		return 0;
	}
	if (action === "send") {
		const now = parseNow(parsed);
		const ref = id?.trim();
		if (!ref) throw new AssistantError("chase send 需要任务 id");
		const result = await sendChase({
			agentDir: service.agentDir,
			store: service.store,
			id: ref,
			now,
			...(text(parsed, "to") ? { to: text(parsed, "to") } : {}),
			...(text(parsed, "account") ? { account: text(parsed, "account") } : {}),
			...(text(parsed, "reason") ? { reason: text(parsed, "reason") } : {}),
		});
		out({ schema: 1, ...result }, () =>
			result.ok
				? `已催办：${result.subject} → ${result.to}${result.message_id ? `（message-id ${result.message_id}）` : ""}`
				: sendFailureText(result),
		);
		return result.ok ? 0 : 1;
	}
	throw new AssistantError(
		`Usage: ${APP_NAME} assistant chase [list | draft <id> | send <id> [--to <email>]] [--now <iso>] [--json]`,
	);
}
