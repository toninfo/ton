/**
 * Generic outbound-mail capability for the assistant.
 *
 * No per-scenario workflow lives here: the agent decides whether an email is the right action and
 * self-assesses risk. This module only provides the transport, account resolution, an audit trail,
 * and hard duplicate protection (same item/recipient, same dedupe key, or a similar recent mail).
 */

import { createHash } from "node:crypto";
import { resolveEmailPassword } from "../kb/archive/collector-secrets.ts";
import { type EmailAccountConfig, emailAccounts, loadCollectorsConfig } from "../kb/archive/collectors-config.ts";
import { loadPeopleAliases, normalizePersonName } from "../people-aliases.ts";
import { acquireNamedLock } from "./locks.ts";
import { DEFAULT_ASSISTANT_NAME } from "./profile/core.ts";
import { loadSettings } from "./settings.ts";
import { sendSmtpMail, verifySmtpConnection } from "./smtp.ts";
import type { AssistantStore, OutboundMailRow } from "./store.ts";

export interface MailAccountInfo {
	name: string;
	user: string;
	smtpHost: string;
	smtpPort: number;
	smtpSecure: boolean;
	fromName: string;
	hasPassword: boolean;
	defaultSend: boolean;
	usable: boolean;
	reason?: string;
}

export interface SendAssistantMailInput {
	to: string;
	cc?: string;
	bcc?: string;
	subject: string;
	body: string;
	account?: string;
	itemId?: string;
	dedupeKey?: string;
	reason?: string;
	reply?: boolean;
	inReplyTo?: string;
}

export interface SendAssistantMailResult {
	ok: boolean;
	duplicate?: boolean;
	reason?: string;
	existing?: { id: number; ts: string; subject: string; to: string[]; dedupeKey: string };
	messageId?: string;
	account?: string;
	from?: string;
	to?: string[];
	cc?: string[];
	subject?: string;
	dedupeKey?: string;
	cooldownHours?: number;
	reply?: boolean;
	inReplyTo?: string;
}

const MAX_RECIPIENTS = 20;
const MAX_SUBJECT = 240;
const MAX_BODY = 40_000;

function deriveSmtpHost(account: EmailAccountConfig): string {
	const explicit = account.smtpHost?.trim();
	if (explicit) return explicit;
	const host = account.host?.trim().toLowerCase() ?? "";
	if (!host) return "";
	if (host.startsWith("imap.")) return `smtp.${host.slice(5)}`;
	if (host.startsWith("imap-")) return `smtp-${host.slice(5)}`;
	return "";
}

function smtpEndpoint(account: EmailAccountConfig): { host: string; port: number; secure: boolean } {
	const host = deriveSmtpHost(account);
	const explicitPort = Number(account.smtpPort);
	const port =
		Number.isFinite(explicitPort) && explicitPort > 0
			? Math.trunc(explicitPort)
			: account.smtpSecure === false
				? 587
				: 465;
	const secure = account.smtpSecure ?? port === 465;
	return { host, port, secure };
}

export function describeMailAccounts(agentDir: string): MailAccountInfo[] {
	const cfg = loadCollectorsConfig(agentDir);
	return emailAccounts(cfg).map((account, index) => {
		const { host, port, secure } = smtpEndpoint(account);
		const user = (account.user ?? "").trim();
		const hasPassword = Boolean(resolveEmailPassword(agentDir, account));
		let reason: string | undefined;
		if (!user) reason = "缺少邮箱地址";
		else if (!user.includes("@")) reason = "邮箱地址格式不正确";
		else if (!host) reason = "无法推导 SMTP 主机，请在 collectors.json 配置 smtpHost";
		else if (!hasPassword) reason = "缺少邮箱密码";
		return {
			name: account.name?.trim() || user || `账号 ${index + 1}`,
			user,
			smtpHost: host,
			smtpPort: port,
			smtpSecure: secure,
			fromName: account.fromName?.trim() || "",
			hasPassword,
			defaultSend: account.defaultSend === true,
			usable: !reason,
			...(reason ? { reason } : {}),
		};
	});
}

interface ResolvedAccount {
	info: MailAccountInfo;
	config: EmailAccountConfig;
	password: string;
}

function resolveAccount(agentDir: string, ref?: string): ResolvedAccount {
	const cfg = loadCollectorsConfig(agentDir);
	const accounts = emailAccounts(cfg);
	const described = describeMailAccounts(agentDir);
	const wanted = (ref?.trim() || process.env.TON_MAIL_ACCOUNT?.trim() || "").toLowerCase();
	let index = -1;
	if (wanted) {
		index = accounts.findIndex((account, i) => {
			const info = described[i];
			return (
				account.name?.trim().toLowerCase() === wanted ||
				account.user?.trim().toLowerCase() === wanted ||
				info?.name.toLowerCase() === wanted ||
				info?.user.toLowerCase() === wanted
			);
		});
		if (index < 0) {
			const names = described.map((item) => `${item.name}<${item.user || "无地址"}>`).join("、");
			throw new Error(
				`找不到发信邮箱 "${ref || process.env.TON_MAIL_ACCOUNT}"${names ? `（已配置：${names}）` : ""}`,
			);
		}
	} else {
		const marked = described.map((info, i) => ({ info, i })).filter((entry) => entry.info.defaultSend);
		if (marked.length === 1) index = marked[0]!.i;
		else if (marked.length > 1)
			throw new Error("多个邮箱都标记了 defaultSend，请用 --account 指定或只保留一个 defaultSend");
		else {
			const usable = described.map((info, i) => ({ info, i })).filter((entry) => entry.info.usable);
			if (usable.length === 1) index = usable[0]!.i;
			else if (usable.length === 0) throw new Error("没有可用的发信邮箱，请检查 collectors.json 邮箱账号与密码");
			else {
				const names = usable.map((entry) => entry.info.name).join("、");
				throw new Error(`有多个发信邮箱，请用 --account 指定（可用：${names}）`);
			}
		}
	}
	const account = accounts[index];
	const info = described[index];
	if (!account || !info) throw new Error("发信邮箱配置不存在");
	if (!info.usable) throw new Error(`发信邮箱 ${info.name} 不可用：${info.reason ?? "配置不完整"}`);
	const password = resolveEmailPassword(agentDir, account);
	if (!password) throw new Error(`发信邮箱 ${info.name} 缺少密码`);
	return { info, config: account, password };
}

function parseAddressList(raw: string | undefined, label: string): string[] {
	if (!raw?.trim()) return [];
	const result: string[] = [];
	for (const part of raw.split(/[;,]/)) {
		const item = part.trim();
		if (!item) continue;
		if (/[\r\n]/.test(item)) throw new Error(`${label} 地址不能包含换行`);
		const angle = /<([^<>]+)>/.exec(item);
		const candidate = (angle ? angle[1]! : item).trim().toLowerCase();
		if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(candidate)) {
			throw new Error(`${label} 地址格式不正确：${item}`);
		}
		if (!result.includes(candidate)) result.push(candidate);
	}
	return result;
}

function normalizeSubject(subject: string): string {
	return subject
		.toLowerCase()
		.replace(/^(?:\s*(?:re|fw|fwd|回复|转发)\s*[:：]\s*)+/i, "")
		.replace(/[\s　]+/g, " ")
		.trim();
}

function subjectTokens(subject: string): Set<string> {
	const tokens = new Set<string>();
	const normalized = normalizeSubject(subject);
	for (const match of normalized.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) tokens.add(match[0]);
	for (const match of normalized.matchAll(/[一-鿿]{2,}/g)) {
		const chars = [...match[0]];
		if (chars.length === 2) tokens.add(match[0]);
		for (let i = 0; i + 2 <= chars.length; i += 1) tokens.add(chars.slice(i, i + 2).join(""));
	}
	return tokens;
}

function subjectSimilarity(a: string, b: string): number {
	const na = normalizeSubject(a);
	const nb = normalizeSubject(b);
	if (!na || !nb) return 0;
	if (na === nb || na.includes(nb) || nb.includes(na)) return 1;
	const ta = subjectTokens(na);
	const tb = subjectTokens(nb);
	if (ta.size === 0 || tb.size === 0) return 0;
	let overlap = 0;
	for (const token of ta) if (tb.has(token)) overlap += 1;
	return (2 * overlap) / (ta.size + tb.size);
}

function identifiers(text: string): Set<string> {
	const found = new Set<string>();
	for (const match of text.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g)) found.add(match[0]);
	for (const match of text.matchAll(/\b[A-Z][A-Z0-9]{1,9}-\d{1,8}\b/g)) found.add(match[0].toLowerCase());
	for (const match of text.matchAll(/\b[a-z0-9][a-z0-9-]{2,}\.(?:com|cn|net|org|io|local)\b/gi)) {
		found.add(match[0].toLowerCase());
	}
	return found;
}

function sharesIdentifier(a: string, b: string): boolean {
	const ia = identifiers(a);
	if (ia.size === 0) return false;
	const ib = identifiers(b);
	for (const item of ia) if (ib.has(item)) return true;
	return false;
}

function parseJsonList(value: string | null): string[] {
	if (!value) return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

function dedupeHours(): number {
	const raw = Number(process.env.TON_MAIL_DEDUPE_HOURS);
	return Number.isFinite(raw) && raw > 0 ? raw : 24;
}

function normalizeInReplyTo(value: string): string {
	const cleaned = value.replace(/[\r\n]+/g, " ").trim();
	const inner = cleaned.startsWith("<") && cleaned.endsWith(">") ? cleaned.slice(1, -1).trim() : cleaned;
	if (!inner || /\s/.test(inner) || inner.length > 500) {
		throw new Error("In-Reply-To 需要是原邮件的 Message-ID");
	}
	if (inner.includes("@")) return `<${inner}>`;
	// 钉钉等内部邮件的 Message-ID 经常不带 @ 域；允许安全 token，并清掉解析器带出的末尾句点。
	if (!/^[A-Za-z0-9][A-Za-z0-9._:+%-]{5,}$/.test(inner)) {
		throw new Error("In-Reply-To 需要是原邮件的 Message-ID");
	}
	return `<${inner.replace(/\.+$/, "")}>`;
}

function findDuplicate(
	rows: OutboundMailRow[],
	context: {
		itemId?: string;
		recipients: string[];
		subject: string;
		body: string;
		dedupeKey: string;
		reply?: boolean;
	},
): OutboundMailRow | undefined {
	const recipientSet = new Set(context.recipients);
	const subjectText = `${context.subject}\n${context.body}`;
	for (const row of rows) {
		if (row.dedupe_key === context.dedupeKey) return row;
		if (context.reply) continue;
		const rowRecipients = [...parseJsonList(row.to_addrs), ...parseJsonList(row.cc_addrs)];
		const overlap = rowRecipients.some((address) => recipientSet.has(address.toLowerCase()));
		if (!overlap) continue;
		if (context.itemId && row.item_id === context.itemId) return row;
		if (subjectSimilarity(row.subject, context.subject) >= 0.55) return row;
		if (sharesIdentifier(`${row.subject}\n${row.body_preview ?? ""}`, subjectText)) return row;
	}
	return undefined;
}

/**
 * Normalize an assistant-written salutation to a respectful form of address:
 * a bare colleague full name ("张三，你好") becomes the alias-table preferred form
 * ("张老师，您好"); unknown Chinese names fall back to "姓 + 老师".
 */
export function normalizeAssistantMailBody(agentDir: string, body: string): string {
	const lines = body.split("\n");
	const index = lines.findIndex((line) => line.trim().length > 0);
	if (index < 0) return body;
	const line = lines[index] ?? "";
	const match = /^(\s*)(@?)([\u4e00-\u9fff]{2,4})([ \t]*[，,：:]?[ \t]*)(你好|您好)(.*)$/.exec(line);
	if (!match) return body;
	const [, indent = "", at = "", name = "", sep = "", _greeting = "", rest = ""] = match;
	let preferred = "";
	try {
		const entries = loadPeopleAliases(agentDir, agentDir).entries;
		const key = normalizePersonName(name);
		const entry = entries.find(
			(item) =>
				normalizePersonName(item.canonical) === key ||
				item.aliases.some((alias) => normalizePersonName(alias) === key),
		);
		preferred = entry?.preferred ?? "";
	} catch {
		// Fall through to the generic honorific rule.
	}
	if (!preferred && !/(?:老师|总|经理|总监|先生|女士|博士|教授|哥|姐)$/.test(name)) {
		preferred = `${name.slice(0, 1)}老师`;
	}
	if (!preferred || preferred === name) return body;
	const separator = sep.trim() === "" ? "，" : sep;
	lines[index] = `${indent}${at}${preferred}${separator}您好${rest}`;
	return lines.join("\n");
}

export async function sendAssistantMail(
	agentDir: string,
	store: AssistantStore,
	input: SendAssistantMailInput,
	now = new Date(),
): Promise<SendAssistantMailResult> {
	const subject = input.subject.replace(/\r?\n/g, " ").trim();
	const body = normalizeAssistantMailBody(agentDir, input.body.replace(/\r\n/g, "\n").trim());
	if (!subject) throw new Error("邮件主题不能为空");
	if (subject.length > MAX_SUBJECT) throw new Error(`邮件主题过长（最多 ${MAX_SUBJECT} 字）`);
	if (!body) throw new Error("邮件正文不能为空");
	if (body.length > MAX_BODY) throw new Error(`邮件正文过长（最多 ${MAX_BODY} 字）`);
	const to = parseAddressList(input.to, "To");
	const cc = parseAddressList(input.cc, "Cc");
	const bcc = parseAddressList(input.bcc, "Bcc");
	if (to.length === 0) throw new Error("至少需要一个收件人（--to）");
	if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw new Error(`收件人过多（最多 ${MAX_RECIPIENTS} 个）`);
	const account = resolveAccount(agentDir, input.account);
	// Every assistant mail copies the owner (the sending mailbox) unless they are already a recipient.
	const autoCc = account.info.user.trim().toLowerCase();
	const ccFinal = [...cc];
	const present = new Set([...to, ...cc, ...bcc].map((address) => address.toLowerCase()));
	if (autoCc && !present.has(autoCc)) ccFinal.push(autoCc);
	const normalizedSubject = normalizeSubject(subject);
	const inReplyTo = input.inReplyTo?.trim() ? normalizeInReplyTo(input.inReplyTo) : undefined;
	const replySubject = /^\s*(?:re|回复|答复)\s*[:：]/i.test(subject);
	const isReply = Boolean(input.reply || inReplyTo || replySubject);
	const dedupeKey = input.dedupeKey?.trim()
		? `k:${input.dedupeKey.trim().toLowerCase().slice(0, 160)}`
		: isReply
			? inReplyTo
				? `reply:${inReplyTo}:${to.join(",")}`
				: `reply:${to.join(",")}:subj:${normalizedSubject.slice(0, 120)}:${now.toISOString()}`
			: input.itemId
				? `item:${input.itemId}:${to.join(",")}`
				: `rcpt:${to.join(",")}:subj:${normalizedSubject.slice(0, 120)}`;
	const lock = await acquireNamedLock(agentDir, "mail-send", { account: account.info.name }, 15_000, 120_000);
	if (!lock) throw new Error("另一封邮件正在发送，请稍后再试");
	try {
		const cooldown = dedupeHours();
		const since = new Date(now.getTime() - cooldown * 3600_000).toISOString();
		const duplicate = findDuplicate(store.outboundMailSince(since), {
			itemId: input.itemId,
			recipients: to,
			subject,
			body,
			dedupeKey,
			reply: isReply,
		});
		if (duplicate) {
			return {
				ok: false,
				duplicate: true,
				reason: `duplicate suppressed: same recipient/subject already emailed at ${duplicate.ts}`,
				existing: {
					id: duplicate.id,
					ts: duplicate.ts,
					subject: duplicate.subject,
					to: parseJsonList(duplicate.to_addrs),
					dedupeKey: duplicate.dedupe_key,
				},
				cooldownHours: cooldown,
			};
		}
		const sent = await sendSmtpMail({
			host: account.info.smtpHost,
			port: account.info.smtpPort,
			secure: account.info.smtpSecure,
			user: account.info.user,
			pass: account.password,
			from: account.info.user,
			fromName:
				account.info.fromName || loadSettings(agentDir).settings.assistantName?.trim() || DEFAULT_ASSISTANT_NAME,
			to,
			cc: ccFinal,
			bcc,
			subject,
			text: body,
			...(inReplyTo ? { inReplyTo } : {}),
		});
		const bodySha256 = createHash("sha256").update(body).digest("hex");
		store.transaction(() => {
			store.recordOutboundMail({
				now,
				itemId: input.itemId,
				account: account.info.name,
				from: account.info.user,
				to,
				cc: ccFinal,
				subject,
				bodySha256,
				bodyPreview: body,
				dedupeKey,
				messageId: sent.messageId,
				reason: input.reason?.trim() || undefined,
			});
			if (input.itemId) {
				store.event({
					now,
					actor: "agent",
					action: "mail_sent",
					itemId: input.itemId,
					detail: {
						account: account.info.name,
						from: account.info.user,
						to,
						cc: ccFinal,
						bcc: bcc.length > 0 ? bcc : undefined,
						subject,
						dedupe_key: dedupeKey,
						message_id: sent.messageId,
						...(isReply ? { reply: true } : {}),
						...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
						reason: input.reason?.trim() || undefined,
					},
				});
			}
		});
		return {
			ok: true,
			messageId: sent.messageId,
			account: account.info.name,
			from: account.info.user,
			to,
			cc: ccFinal,
			subject,
			dedupeKey,
			cooldownHours: cooldown,
			...(isReply ? { reply: true } : {}),
			...(inReplyTo ? { inReplyTo } : {}),
		};
	} finally {
		lock.release();
	}
}

export async function verifyAssistantMailAccount(agentDir: string, ref?: string): Promise<MailAccountInfo> {
	const account = resolveAccount(agentDir, ref);
	await verifySmtpConnection({
		host: account.info.smtpHost,
		port: account.info.smtpPort,
		secure: account.info.smtpSecure,
		user: account.info.user,
		pass: account.password,
	});
	return { ...account.info, hasPassword: true };
}
