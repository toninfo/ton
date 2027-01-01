/**
 * 邮件采集器：IMAP 只读拉取 → Markdown 写入 <归档根>/email。
 * 支持多个账号；密码按账号读取环境变量或 collector-secrets.json；BODY.PEEK 尽量不改已读状态。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { simpleParser } from "mailparser";
import { resolveCollectorProxy } from "../../collector/proxy.ts";
import { resolveEmailPassword } from "./collector-secrets.ts";
import {
	type EmailAccountConfig,
	emailAccountLabel,
	emailAccounts,
	loadCollectorsConfig,
} from "./collectors-config.ts";
import { ensureArchiveLayout } from "./layout.ts";

export interface EmailAccountSyncResult {
	name: string;
	user: string;
	dir: string;
	written: number;
	skipped: number;
	ok: boolean;
	note: string;
	/** 本次新写入邮件里最新的 Date；没有新邮件时缺省 */
	newestWrittenAt?: string;
}

export interface EmailSyncResult {
	archiveRoot: string;
	emailDir: string;
	written: number;
	skipped: number;
	ok: boolean;
	note: string;
	accounts: EmailAccountSyncResult[];
	newestWrittenAt?: string;
}

function quoteImap(s: string): string {
	return `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** IMAP 邮箱名编码：非 ASCII 段按 RFC 3501 的 modified UTF-7。 */
export function encodeImapMailbox(name: string): string {
	const out: string[] = [];
	let pending = "";
	const flush = () => {
		if (!pending) return;
		const le = Buffer.from(pending, "utf16le");
		const be = Buffer.alloc(le.length);
		for (let i = 0; i + 1 < le.length; i += 2) {
			be[i] = le[i + 1];
			be[i + 1] = le[i];
		}
		out.push(`&${be.toString("base64").replaceAll("/", ",").replace(/=+$/, "")}-`);
		pending = "";
	};
	for (const ch of name) {
		const code = ch.codePointAt(0) ?? 0;
		if (code >= 0x20 && code <= 0x7e) {
			flush();
			out.push(ch === "&" ? "&-" : ch);
		} else {
			pending += ch;
		}
	}
	flush();
	return out.join("");
}

function safeName(title: string, fallback: string): string {
	const s = (title || fallback)
		.replace(/[\\/:*?"<>|\n\r\t]+/g, "_")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
	return s || fallback;
}

const IMAP_TIMEOUT_MS = 60_000;
const PROXY_CONNECT_TIMEOUT_MS = 20_000;

interface HttpProxy {
	host: string;
	port: number;
	authorization?: string;
	secure: boolean;
}

function parseHttpProxy(raw?: string): HttpProxy | undefined {
	const text = raw?.trim();
	if (!text) return undefined;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new Error(`代理地址无效：${text}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("目前只支持 HTTP CONNECT 代理");
	}
	const username = decodeURIComponent(url.username);
	const password = decodeURIComponent(url.password);
	return {
		host: url.hostname,
		port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
		authorization:
			username || password ? `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` : undefined,
		secure: url.protocol === "https:",
	};
}

/** 通过 HTTP CONNECT 建隧道；返回的 socket 尚未 TLS。 */
function openProxyTunnel(proxy: HttpProxy, host: string, port: number): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const target = `${host}:${port}`;
		const sock = proxy.secure
			? tlsConnect({ host: proxy.host, port: proxy.port, servername: proxy.host })
			: netConnect({ host: proxy.host, port: proxy.port });
		let buffer = Buffer.alloc(0);
		let settled = false;
		const timer = setTimeout(() => {
			sock.destroy();
			reject(new Error("代理 CONNECT 超时"));
		}, PROXY_CONNECT_TIMEOUT_MS);
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			sock.off("data", onData);
			if (error) {
				sock.destroy();
				reject(error);
				return;
			}
			sock.pause();
			resolve(sock);
		};
		const onData = (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			const end = buffer.indexOf("\r\n\r\n");
			if (end < 0) return;
			const head = buffer.subarray(0, end).toString("utf8");
			const status = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(head);
			if (!status || Number(status[1]) !== 200) {
				finish(new Error(`代理 CONNECT 失败：${head.split("\r\n")[0] ?? "无响应"}`));
				return;
			}
			const extra = buffer.subarray(end + 4);
			if (extra.length > 0) sock.unshift(extra);
			finish();
		};
		sock.on("data", onData);
		sock.once("error", (error) => finish(error));
		const connectEvent = proxy.secure ? "secureConnect" : "connect";
		sock.once(connectEvent, () => {
			const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`, "Proxy-Connection: keep-alive"];
			if (proxy.authorization) lines.push(`Proxy-Authorization: ${proxy.authorization}`);
			sock.write(`${lines.join("\r\n")}\r\n\r\n`);
		});
	});
}

class ImapSession {
	private socket: Socket | undefined;
	private buffer = "";
	private tag = 0;

	async connect(host: string, port: number, useTls = true, proxyRaw?: string): Promise<void> {
		const proxy = parseHttpProxy(proxyRaw);
		const tunnel = proxy ? await openProxyTunnel(proxy, host, port) : undefined;
		this.socket = await new Promise((resolve, reject) => {
			let sock: Socket | undefined;
			const timer = setTimeout(() => {
				sock?.destroy();
				reject(new Error("IMAP 连接超时"));
			}, 20_000);
			const onConnect = () => {
				clearTimeout(timer);
				if (sock) resolve(sock);
				else reject(new Error("IMAP 连接失败"));
			};
			sock = tunnel
				? useTls
					? tlsConnect({ socket: tunnel, servername: host }, onConnect)
					: tunnel
				: useTls
					? tlsConnect({ host, port, servername: host }, onConnect)
					: netConnect({ host, port }, onConnect);
			if (tunnel && !useTls) onConnect();
			sock.setEncoding("utf8");
			sock.setTimeout(IMAP_TIMEOUT_MS);
			sock.on("timeout", () => sock?.destroy(new Error("IMAP 连接空闲超时")));
			sock.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
		});
		await this.readUntil(/^\* OK/m);
	}

	private write(line: string): void {
		this.socket?.write(`${line}\r\n`);
	}

	private async readUntil(re: RegExp): Promise<string> {
		return await new Promise((resolve, reject) => {
			const sock = this.socket;
			if (!sock) {
				reject(new Error("IMAP 未连接"));
				return;
			}
			const finish = (fn: () => void) => {
				clearTimeout(timer);
				sock.off("data", onData);
				sock.off("error", onError);
				fn();
			};
			const timer = setTimeout(() => {
				finish(() => reject(new Error("IMAP 读取超时")));
			}, IMAP_TIMEOUT_MS);
			const onData = (chunk: string) => {
				this.buffer += chunk;
				if (re.test(this.buffer)) {
					const out = this.buffer;
					this.buffer = "";
					finish(() => resolve(out));
				}
			};
			const onError = (err: Error) => {
				finish(() => reject(err));
			};
			sock.on("data", onData);
			sock.on("error", onError);
			if (re.test(this.buffer)) {
				const out = this.buffer;
				this.buffer = "";
				finish(() => resolve(out));
			}
		});
	}

	async command(cmd: string): Promise<string> {
		this.tag += 1;
		const tag = `A${this.tag}`;
		this.write(`${tag} ${cmd}`);
		const raw = await this.readUntil(new RegExp(`^${tag} `, "m"));
		if (!new RegExp(`^${tag} OK`, "m").test(raw)) {
			throw new Error(`IMAP 失败: ${cmd}\n${raw.slice(0, 400)}`);
		}
		return raw;
	}

	async login(user: string, password: string): Promise<void> {
		await this.command(`LOGIN ${quoteImap(user)} ${quoteImap(password)}`);
	}

	async select(folder: string): Promise<void> {
		await this.command(`SELECT ${quoteImap(encodeImapMailbox(folder))}`);
	}

	async searchAll(): Promise<string[]> {
		const raw = await this.command("UID SEARCH ALL");
		const line = raw.split(/\r?\n/).find((l) => l.startsWith("* SEARCH"));
		if (!line) return [];
		return line.replace("* SEARCH", "").trim().split(/\s+/).filter(Boolean);
	}

	async fetchRaw(uid: string): Promise<Buffer> {
		this.tag += 1;
		const tag = `A${this.tag}`;
		this.write(`${tag} UID FETCH ${uid} (BODY.PEEK[])`);
		const raw = await this.readUntil(new RegExp(`^${tag} OK`, "m"));
		const match = /\r?\n\r?\n([\s\S]*?)\r?\n\)\r?\n/.exec(raw) || /\{(\d+)\}\r?\n([\s\S]*)/.exec(raw);
		if (match?.[2]) return Buffer.from(match[2], "utf8");
		if (match?.[1] && !match[2]) {
			// literal size form already consumed in buffer path above
		}
		const lit = /BODY\[\]\s*\{(\d+)\}\r?\n/.exec(raw);
		if (lit) {
			const size = Number(lit[1]);
			const start = raw.indexOf(lit[0]) + lit[0].length;
			return Buffer.from(raw.slice(start, start + size), "binary");
		}
		throw new Error(`无法解析 UID ${uid} 的邮件正文`);
	}

	async logout(): Promise<void> {
		try {
			await this.command("LOGOUT");
		} catch {
			/* ignore */
		}
		this.socket?.destroy();
	}
}

function htmlToText(html: string): string {
	return html
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/p>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export async function messageToMarkdown(
	raw: Buffer,
	meta: { folder: string; uid: string },
): Promise<{ basename: string; markdown: string; messageId: string; sourceAt?: string }> {
	const parsed = await simpleParser(raw);
	// NUL 等控制字符会让 KB 索引把文件判成二进制而跳过，写入前清掉
	const clean = (s: string) => s.replace(/\u0000/g, "");
	const subject = clean(String(parsed.subject || "(no subject)"));
	const from = clean(parsed.from?.text || "");
	const to = parsed.to
		? clean(Array.isArray(parsed.to) ? parsed.to.map((t) => t.text).join(", ") : parsed.to.text)
		: "";
	const sourceAt = parsed.date && Number.isFinite(parsed.date.getTime()) ? parsed.date.toISOString() : undefined;
	const date = sourceAt ?? "";
	const messageId = clean(String(parsed.messageId || `${meta.folder}-${meta.uid}`));
	let body = clean(parsed.text?.trim() || "");
	if (!body && parsed.html) body = clean(htmlToText(String(parsed.html)));
	const attachments = (parsed.attachments || []).map((a) => clean(a.filename || "attachment")).filter(Boolean);
	const idHash = createHash("sha1").update(messageId).digest("hex").slice(0, 12);
	const basename = `${safeName(subject, "mail")}-${idHash}`;
	const markdown = [
		"---",
		`subject: ${JSON.stringify(subject)}`,
		`from: ${JSON.stringify(from)}`,
		`to: ${JSON.stringify(to)}`,
		`date: ${JSON.stringify(date)}`,
		`folder: ${JSON.stringify(meta.folder)}`,
		`uid: ${JSON.stringify(meta.uid)}`,
		`message_id: ${JSON.stringify(messageId)}`,
		attachments.length ? `attachments: ${JSON.stringify(attachments)}` : null,
		"---",
		"",
		body || "(空正文)",
		"",
	]
		.filter((line) => line !== null)
		.join("\n");
	return { basename, markdown, messageId, sourceAt };
}

/** 账号目录：每个账号落到 <email>/<名称>/<folder>；重名追加序号。 */
function accountDirName(base: string, used: Set<string>): string {
	let candidate = base;
	let n = 2;
	while (used.has(candidate.toLowerCase())) {
		candidate = `${base}-${n}`;
		n += 1;
	}
	used.add(candidate.toLowerCase());
	return candidate;
}

function accountEmailDir(emailDir: string, account: EmailAccountConfig, index: number, used: Set<string>): string {
	const base = safeName(account.name?.trim() || account.user?.trim() || "", `account-${index + 1}`);
	return join(emailDir, accountDirName(base, used));
}

/** 从已归档文件的 frontmatter 回填 UID 列表，避免升级后重下历史邮件。 */
function scanArchivedUids(folderDir: string): string[] {
	const out: string[] = [];
	if (!existsSync(folderDir)) return out;
	for (const name of readdirSync(folderDir)) {
		if (!name.endsWith(".md")) continue;
		try {
			const head = readFileSync(join(folderDir, name), "utf8").slice(0, 2000);
			const match = /^uid: "?(\d+)"?$/m.exec(head);
			if (match?.[1]) out.push(match[1]);
		} catch {
			// 单个文件读失败不影响
		}
	}
	return out;
}

async function syncEmailAccount(
	agentDir: string,
	emailDir: string,
	account: EmailAccountConfig,
	index: number,
	used: Set<string>,
): Promise<EmailAccountSyncResult> {
	const label = emailAccountLabel(account, index);
	const user = account.user?.trim() || "";
	const base = { name: label, user, dir: accountEmailDir(emailDir, account, index, used) };
	const host = account.host?.trim();
	const passwordEnv = account.passwordEnv?.trim() || "TON_EMAIL_PASSWORD";

	if (!host || !user) {
		return {
			...base,
			written: 0,
			skipped: 0,
			ok: false,
			note: `${label} 未配齐：请在 ton settings → 知识库 填写 IMAP 服务器与邮箱账号。`,
		};
	}
	const password = resolveEmailPassword(agentDir, account) || "";
	if (!password) {
		return {
			...base,
			written: 0,
			skipped: 0,
			ok: false,
			note: `${label} 缺少邮箱密码：在设置页填写，或设置环境变量 ${passwordEnv}。`,
		};
	}

	const port = account.port && account.port > 0 ? account.port : 993;
	const folders = account.folders?.length ? account.folders : ["INBOX"];
	const stateDir = join(base.dir, ".state");
	const uidMapPath = join(stateDir, "uid-map.json");
	let uidMap: Record<string, string[]> = {};
	try {
		const raw = JSON.parse(readFileSync(uidMapPath, "utf8")) as unknown;
		if (raw && typeof raw === "object" && !Array.isArray(raw)) uidMap = raw as Record<string, string[]>;
	} catch {
		uidMap = {};
	}
	const session = new ImapSession();
	let written = 0;
	let skipped = 0;
	let newestWrittenMs = 0;
	let mapChanged = false;
	try {
		await session.connect(host, port, account.tls !== false, resolveCollectorProxy());
		await session.login(user, password);
		for (const folder of folders) {
			await session.select(folder);
			const uids = await session.searchAll();
			const folderDir = join(base.dir, safeName(folder, "INBOX"));
			mkdirSync(folderDir, { recursive: true });
			if (!uidMap[folder]?.length) {
				const backfilled = scanArchivedUids(folderDir);
				if (backfilled.length > 0) {
					uidMap[folder] = backfilled;
					mapChanged = true;
				}
			}
			const known = new Set(uidMap[folder] ?? []);
			for (const uid of uids.slice(-500)) {
				if (known.has(uid)) {
					skipped += 1;
					continue;
				}
				const raw = await session.fetchRaw(uid);
				const doc = await messageToMarkdown(raw, { folder, uid });
				const out = join(folderDir, `${doc.basename}.md`);
				known.add(uid);
				mapChanged = true;
				if (existsSync(out)) {
					skipped += 1;
					continue;
				}
				writeFileSync(out, doc.markdown, "utf8");
				written += 1;
				const sourceMs = doc.sourceAt ? Date.parse(doc.sourceAt) : Number.NaN;
				if (Number.isFinite(sourceMs) && sourceMs > newestWrittenMs) newestWrittenMs = sourceMs;
			}
			uidMap[folder] = [...known].slice(-5000);
		}
	} catch (err) {
		return {
			...base,
			written,
			skipped,
			ok: false,
			note: `${label} 同步失败：${err instanceof Error ? err.message : String(err)}`,
			newestWrittenAt: newestWrittenMs > 0 ? new Date(newestWrittenMs).toISOString() : undefined,
		};
	} finally {
		if (mapChanged) {
			mkdirSync(stateDir, { recursive: true });
			writeFileSync(uidMapPath, `${JSON.stringify(uidMap, null, 2)}\n`, "utf8");
		}
		await session.logout();
	}

	return {
		...base,
		written,
		skipped,
		ok: true,
		note: written > 0 ? `${label} 已写入 ${written} 封（跳过 ${skipped}）` : `${label} 无新邮件（跳过 ${skipped}）`,
		newestWrittenAt: newestWrittenMs > 0 ? new Date(newestWrittenMs).toISOString() : undefined,
	};
}

export async function syncEmailArchive(agentDir: string, rawRoot?: string): Promise<EmailSyncResult> {
	const layout = ensureArchiveLayout(agentDir, rawRoot);
	const emailDir = layout.slots.email;
	const cfg = loadCollectorsConfig(agentDir);
	const accounts = emailAccounts(cfg);

	if (!accounts.length) {
		return {
			archiveRoot: layout.root,
			emailDir,
			written: 0,
			skipped: 0,
			ok: true,
			note: "邮件未配置：请在 ton settings → 知识库 添加邮箱账号。",
			accounts: [],
		};
	}

	const used = new Set<string>();
	const results: EmailAccountSyncResult[] = [];
	for (const [index, account] of accounts.entries()) {
		results.push(await syncEmailAccount(agentDir, emailDir, account, index, used));
	}

	const written = results.reduce((sum, entry) => sum + entry.written, 0);
	const skipped = results.reduce((sum, entry) => sum + entry.skipped, 0);
	const newestMs = results.reduce((max, entry) => {
		const ms = entry.newestWrittenAt ? Date.parse(entry.newestWrittenAt) : Number.NaN;
		return Number.isFinite(ms) && ms > max ? ms : max;
	}, 0);
	return {
		archiveRoot: layout.root,
		emailDir,
		written,
		skipped,
		ok: results.every((entry) => entry.ok),
		note: results.map((entry) => entry.note).join("；"),
		accounts: results,
		newestWrittenAt: newestMs > 0 ? new Date(newestMs).toISOString() : undefined,
	};
}
