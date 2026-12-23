import { readFileSync } from "node:fs";
import { APP_NAME } from "../../../config.ts";
import { describeMailAccounts, sendAssistantMail, verifyAssistantMailAccount } from "../mail.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { parse, parsePositiveInt, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

function parseList(value: string | null): string[] {
	if (!value) return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

export async function runMailCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const [sub, ...args] = rest;
	if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
		out({ schema: 1, usage: `${APP_NAME} assistant mail <accounts|verify|send|sent>` }, () =>
			[
				`Usage: ${APP_NAME} assistant mail accounts [--json]`,
				`       ${APP_NAME} assistant mail verify [--account <name|email>] [--json]`,
				`       ${APP_NAME} assistant mail sent [--limit <n>] [--json]`,
				`       ${APP_NAME} assistant mail send --to <a,b> [--cc <a,b>] [--bcc <a,b>] --subject <text> --body <text>|--body-file <path> [--account <name|email>] [--item <id>] [--dedupe-key <key>] [--reply] [--in-reply-to <message-id>] [--reason <why safe>] [--json]`,
			].join("\n"),
		);
		return 0;
	}
	if (sub === "accounts" || sub === "list") {
		parse(args, { json: "flag" });
		const accounts = describeMailAccounts(service.agentDir);
		out({ schema: 1, accounts }, () =>
			accounts.length === 0
				? "没有配置邮箱账号（collectors.json）"
				: accounts
						.map(
							(account) =>
								`${account.usable ? "✓" : "✗"} ${account.name} <${account.user || "无地址"}> ${account.smtpHost || "?"}:${account.smtpPort}${account.smtpSecure ? " SSL" : ""}${account.defaultSend ? " [default]" : ""}${account.reason ? ` — ${account.reason}` : ""}`,
						)
						.join("\n"),
		);
		return 0;
	}
	if (sub === "sent") {
		const parsed = parse(args, { json: "flag", limit: "value" });
		const limit = parsePositiveInt(parsed, "limit", 20);
		const rows = service.store.recentOutboundMail(limit);
		out({ schema: 1, mail: rows }, () =>
			rows.length === 0
				? "还没有发出过邮件"
				: rows
						.map((row) => {
							const to = parseList(row.to_addrs).join(", ");
							return `${row.ts}  ${to}  ${row.subject}  [${row.account}] ${row.dedupe_key}`;
						})
						.join("\n"),
		);
		return 0;
	}
	if (sub === "verify") {
		const parsed = parse(args, { json: "flag", account: "value" });
		const account = await verifyAssistantMailAccount(service.agentDir, text(parsed, "account"));
		out(
			{ schema: 1, ok: true, account },
			() => `发信连接正常：${account.name} <${account.user}> ${account.smtpHost}:${account.smtpPort}`,
		);
		return 0;
	}
	if (sub === "send") {
		const parsed = parse(args, {
			json: "flag",
			to: "value",
			cc: "value",
			bcc: "value",
			subject: "value",
			body: "value",
			"body-file": "value",
			account: "value",
			item: "value",
			"dedupe-key": "value",
			reply: "flag",
			"in-reply-to": "value",
			reason: "value",
		});
		const to = text(parsed, "to")?.trim() ?? "";
		const subject = text(parsed, "subject")?.trim() ?? "";
		if (!to || !subject) throw new AssistantError("--to 和 --subject are required");
		let body = text(parsed, "body") ?? "";
		const bodyFile = text(parsed, "body-file");
		if (bodyFile) {
			try {
				body = readFileSync(bodyFile, "utf8");
			} catch (error) {
				throw new AssistantError(
					`无法读取 --body-file ${bodyFile}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (!body.trim()) throw new AssistantError("--body 或 --body-file 不能为空");
		const itemRef = text(parsed, "item")?.trim();
		let itemId: string | undefined;
		if (itemRef) {
			const item = service.store.resolveItemId(itemRef);
			if (!item) throw new AssistantError(`unknown item ${itemRef}`);
			itemId = item.id;
		}
		const result = await sendAssistantMail(
			service.agentDir,
			service.store,
			{
				to,
				cc: text(parsed, "cc"),
				bcc: text(parsed, "bcc"),
				subject,
				body,
				account: text(parsed, "account"),
				itemId,
				dedupeKey: text(parsed, "dedupe-key"),
				reply: parsed.flag("reply"),
				inReplyTo: text(parsed, "in-reply-to"),
				reason: text(parsed, "reason"),
			},
			new Date(),
		);
		if (result.duplicate) {
			out(
				{ schema: 1, ...result },
				() =>
					`未发送（防重复）：${result.existing?.subject ?? ""} 已于 ${result.existing?.ts ?? "近期"} 发给 ${result.existing?.to.join(", ") ?? ""}；同一事项/收件人在 ${result.cooldownHours} 小时内不重复发送。`,
			);
			return 1;
		}
		out(
			{ schema: 1, ...result },
			() =>
				`已发送：${result.subject} → ${(result.to ?? []).join(", ")}${result.cc?.length ? `（抄送 ${result.cc.join(", ")}）` : ""} [账号 ${result.account}] message-id ${result.messageId}`,
		);
		return 0;
	}
	throw new AssistantError(`unknown assistant mail command "${sub}"`);
}
