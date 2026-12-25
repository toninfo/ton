/**
 * Lightweight metadata for archived email docs fed to triage.
 *
 * Email archives mix marketing/automated notices with real colleague requests. The triage model
 * needs the sender and body to tell them apart, and a colleague request must not be silenced by a
 * blanket "email stream is downgraded" rule. This module parses the archived Markdown front matter
 * and computes small structural flags from it.
 */

import { emailAccounts, loadCollectorsConfig } from "../kb/archive/collectors-config.ts";
import { clip, isRecord, str } from "./util.ts";

export interface EmailMeta {
	subject: string;
	from: string;
	fromEmail: string;
	fromName: string;
	to: string;
	date: string;
	body: string;
	automated: boolean;
	human: boolean;
	internal: boolean;
	request: boolean;
	/** A human colleague who asks the user a concrete question or request. */
	protected: boolean;
}

const FREE_MAIL_DOMAINS = new Set([
	"gmail.com",
	"googlemail.com",
	"qq.com",
	"foxmail.com",
	"163.com",
	"126.com",
	"yeah.net",
	"outlook.com",
	"hotmail.com",
	"live.com",
	"msn.com",
	"yahoo.com",
	"icloud.com",
	"me.com",
	"proton.me",
	"protonmail.com",
]);

const AUTOMATED_LOCAL =
	/^(?:no[-_]?reply|noreply|do[-_]?not[-_]?reply|donotreply|notifications?|notify|mailer-daemon|postmaster|newsletters?|marketing|promotions?|bounces?|alerts?|system|automated|robot|mailer|jenkins|zentao|jira|gitlab|github|gitea|ci|build|support|team|hello|info|admin|billing|sales|service)$/i;

const AUTOMATED_NAME =
	/no.?reply|do.?not.?reply|notification|newsletter|marketing|automated|自动|系统通知|订阅|营销|推广|通知/i;

const REQUEST_RE =
	/[?？]|(?:请|麻烦|请教|帮忙|帮看|帮查|能否|是否方便|可不可以|能不能|需要(?:你|您)?|待(?:你|您)?确认|等你确认|回复|确认一下|确认下|看一下|看下|查一下|查下|处理一下|处理下|排查|提供|发我|发给我|发给|帮我看|帮我查|请问|请确认|请回复|请提供|请处理|please|could you|can you|would you|need (?:you|me) to|let me know|reply|confirm|check|help)/i;

function unquote(raw: string): string {
	const value = raw.trim();
	if (value.startsWith('"') && value.endsWith('"')) {
		try {
			const parsed = JSON.parse(value) as unknown;
			if (typeof parsed === "string") return parsed;
		} catch {
			// Fall through to simple stripping.
		}
		return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	}
	if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
	return value;
}

function frontMatterFields(text: string): { fields: Map<string, string>; body: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	if (!match) return { fields: new Map(), body: text.trim() };
	const fields = new Map<string, string>();
	for (const line of (match[1] ?? "").split(/\r?\n/)) {
		const field = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
		if (!field?.[1]) continue;
		fields.set(field[1].toLowerCase(), unquote(field[2] ?? ""));
	}
	return { fields, body: text.slice(match[0].length).trim() };
}

function splitAddress(raw: string): { name: string; email: string } {
	const email =
		/<([^<>\s]+@[^<>\s]+)>/.exec(raw)?.[1] ?? /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(raw)?.[1] ?? "";
	const name = raw
		.replace(/<[^>]*>/g, "")
		.replace(/^["'\s]+|["'\s]+$/g, "")
		.trim();
	return { name, email: email.trim().toLowerCase() };
}

function isAutomatedSender(localPart: string, displayName: string): boolean {
	if (!localPart) return false;
	if (AUTOMATED_LOCAL.test(localPart)) return true;
	// Role addresses such as "notifications+abcdef" or "noreply-123" are still automated.
	if (/^(?:no[-_]?reply|noreply|notifications?|notify|mailer-daemon|bounces?)[._+-]/i.test(localPart)) return true;
	return AUTOMATED_NAME.test(displayName);
}

function isRequest(body: string): boolean {
	const clean = body
		.split(/\r?\n/)
		.filter((line) => !line.trimStart().startsWith(">"))
		.join("\n")
		.trim();
	if (clean.length < 4) return false;
	return REQUEST_RE.test(clean);
}

/** Domains configured as the owner's mail accounts, excluding public free-mail providers. */
export function loadInternalEmailDomains(agentDir: string): Set<string> {
	const domains = new Set<string>();
	try {
		const accounts = emailAccounts(loadCollectorsConfig(agentDir));
		for (const account of accounts) {
			const user = account.user?.trim() ?? "";
			const at = user.lastIndexOf("@");
			if (at <= 0) continue;
			const domain = user.slice(at + 1).toLowerCase();
			if (!domain || FREE_MAIL_DOMAINS.has(domain)) continue;
			domains.add(domain);
		}
	} catch {
		// Missing collector config is fine; the model still sees sender and body.
	}
	return domains;
}

export function parseEmailMeta(
	snippet: string,
	internalDomains: ReadonlySet<string> = new Set(),
): EmailMeta | undefined {
	const text = snippet.trim();
	if (!text) return undefined;
	const { fields, body } = frontMatterFields(text);
	const subject = fields.get("subject") ?? "";
	const from = fields.get("from") ?? "";
	const to = fields.get("to") ?? "";
	const date = fields.get("date") ?? "";
	if (!subject && !from) return undefined;
	const address = splitAddress(from || to);
	const localPart = address.email.split("@")[0] ?? "";
	const domain = address.email.split("@")[1] ?? "";
	const automated = isAutomatedSender(localPart, address.name);
	const human = Boolean(address.email) && !automated;
	const internal = Boolean(domain) && internalDomains.has(domain);
	const request = isRequest(body);
	const clippedBody = clip(body.replace(/\s+/g, " "), 1200);
	return {
		subject,
		from,
		fromEmail: address.email,
		fromName: address.name,
		to,
		date,
		body: clippedBody,
		automated,
		human,
		internal,
		request,
		protected: human && internal && request,
	};
}

function emailRecord(payload: Record<string, unknown>): Record<string, unknown> | undefined {
	return isRecord(payload.email) ? payload.email : undefined;
}

/** Real human mail from a configured colleague domain. */
export function isColleagueEmailPayload(payload: Record<string, unknown>): boolean {
	const email = emailRecord(payload);
	return email?.human === true && email?.internal === true;
}

/** Colleague mail whose body contains a concrete question/request. */
export function isProtectedColleagueEmailPayload(payload: Record<string, unknown>): boolean {
	const email = emailRecord(payload);
	return email?.protected === true || (isColleagueEmailPayload(payload) && email?.request === true);
}

/** Triage summary fields for an email candidate. */
export function emailSummaryLines(payload: Record<string, unknown>): string[] {
	const email = emailRecord(payload);
	if (!email) return [];
	const from = str(email.from) || str(email.fromEmail);
	const lines: string[] = [];
	if (from) lines.push(`邮件来自 ${clip(from, 80)}`);
	if (email.automated === true) lines.push("自动通知/非人工发件");
	else if (email.internal === true) lines.push("内部同事发件");
	if (email.request === true) lines.push("正文有具体请求或问题");
	if (typeof email.subject === "string" && email.subject) lines.push(`主题 ${clip(email.subject, 100)}`);
	if (typeof email.body === "string" && email.body) lines.push(`正文：${clip(email.body, 600)}`);
	return lines;
}
