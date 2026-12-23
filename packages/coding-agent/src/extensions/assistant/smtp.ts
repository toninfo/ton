/**
 * Minimal SMTP client for assistant mail delivery (implicit TLS or STARTTLS, PLAIN/LOGIN auth).
 * Kept dependency-free so the bundled CLI has no runtime/package changes for outbound mail.
 */

import { randomUUID } from "node:crypto";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { hostname } from "node:os";
import { type TLSSocket, connect as tlsConnect } from "node:tls";

type RawSocket = Socket | TLSSocket;

export interface SmtpConfig {
	host: string;
	port: number;
	secure: boolean;
	user: string;
	pass: string;
	timeoutMs?: number;
}

export interface SmtpSendInput extends SmtpConfig {
	from: string;
	fromName?: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	text: string;
	inReplyTo?: string;
}

class SmtpReader {
	private queue: string[] = [];
	private waiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
	private buffer = "";
	private failure: Error | null = null;
	private socket!: RawSocket;
	private readonly dataHandler = (chunk: Buffer) => this.onData(chunk);
	private readonly errorHandler = (error: Error) => this.fail(error);
	private readonly closeHandler = () => this.fail(new Error("SMTP 连接已关闭"));

	bind(socket: RawSocket): void {
		this.socket = socket;
		this.buffer = "";
		this.failure = null;
		socket.on("data", this.dataHandler);
		socket.on("error", this.errorHandler);
		socket.on("close", this.closeHandler);
	}

	detach(): void {
		this.socket.off("data", this.dataHandler);
		this.socket.off("error", this.errorHandler);
		this.socket.off("close", this.closeHandler);
	}

	private fail(error: Error): void {
		this.failure = error;
		for (const waiter of this.waiters.splice(0)) waiter.reject(error);
	}

	private onData(chunk: Buffer): void {
		this.buffer += chunk.toString("utf8");
		let index = this.buffer.indexOf("\n");
		while (index >= 0) {
			const line = this.buffer.slice(0, index).replace(/\r$/, "");
			this.buffer = this.buffer.slice(index + 1);
			const waiter = this.waiters.shift();
			if (waiter) waiter.resolve(line);
			else this.queue.push(line);
			index = this.buffer.indexOf("\n");
		}
	}

	readLine(): Promise<string> {
		const queued = this.queue.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		if (this.failure) return Promise.reject(this.failure);
		return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
	}

	async response(): Promise<{ code: number; lines: string[] }> {
		const lines: string[] = [];
		for (;;) {
			const line = await this.readLine();
			lines.push(line);
			const match = /^(\d{3})([ -])/.exec(line);
			if (match && match[2] === " ") return { code: Number(match[1]), lines };
		}
	}
}

function connectSocket(config: SmtpConfig): Promise<RawSocket> {
	const timeoutMs = config.timeoutMs ?? 30_000;
	return new Promise((resolve, reject) => {
		const socket: RawSocket = config.secure
			? tlsConnect({ host: config.host, port: config.port, servername: isIP(config.host) ? undefined : config.host })
			: netConnect({ host: config.host, port: config.port });
		const timer = setTimeout(() => {
			cleanup();
			socket.destroy();
			reject(new Error(`SMTP 连接超时（${config.host}:${config.port}）`));
		}, timeoutMs);
		const onReady = () => {
			cleanup();
			socket.setTimeout(timeoutMs, () => socket.destroy(new Error("SMTP 操作超时")));
			resolve(socket);
		};
		const onError = (error: Error) => {
			cleanup();
			socket.destroy();
			reject(error);
		};
		const cleanup = () => {
			clearTimeout(timer);
			socket.off(config.secure ? "secureConnect" : "connect", onReady);
			socket.off("error", onError);
		};
		socket.once(config.secure ? "secureConnect" : "connect", onReady);
		socket.once("error", onError);
	});
}

function upgradeTls(socket: RawSocket, host: string, timeoutMs: number): Promise<TLSSocket> {
	return new Promise((resolve, reject) => {
		const tlsSocket = tlsConnect({ socket, servername: isIP(host) ? undefined : host });
		const timer = setTimeout(() => {
			cleanup();
			tlsSocket.destroy();
			reject(new Error(`SMTP STARTTLS 超时（${host}）`));
		}, timeoutMs);
		const onReady = () => {
			cleanup();
			resolve(tlsSocket);
		};
		const onError = (error: Error) => {
			cleanup();
			tlsSocket.destroy();
			reject(error);
		};
		const cleanup = () => {
			clearTimeout(timer);
			tlsSocket.off("secureConnect", onReady);
			tlsSocket.off("error", onError);
		};
		tlsSocket.once("secureConnect", onReady);
		tlsSocket.once("error", onError);
	});
}

function cleanHeader(value: string): string {
	return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeHeader(value: string): string {
	const clean = cleanHeader(value);
	if (/^[\x20-\x7E]*$/.test(clean) && !/[=]/.test(clean) && clean.length <= 900) return clean;
	return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function formatMailbox(address: string, name?: string): string {
	const clean = cleanHeader(name ?? "");
	if (!clean) return `<${address}>`;
	return `${encodeHeader(clean)} <${address}>`;
}

function buildMessage(input: SmtpSendInput): { message: string; messageId: string } {
	const domain = input.from.split("@")[1] || "localhost";
	const messageId = `<${randomUUID()}@${domain}>`;
	const headers = [
		`From: ${formatMailbox(input.from, input.fromName)}`,
		`To: ${input.to.map((address) => formatMailbox(address)).join(", ")}`,
		...(input.cc && input.cc.length > 0
			? [`Cc: ${input.cc.map((address) => formatMailbox(address)).join(", ")}`]
			: []),
		`Subject: ${encodeHeader(input.subject)}`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: ${messageId}`,
		...(input.inReplyTo
			? [`In-Reply-To: ${cleanHeader(input.inReplyTo)}`, `References: ${cleanHeader(input.inReplyTo)}`]
			: []),
		"MIME-Version: 1.0",
		'Content-Type: text/plain; charset="UTF-8"',
		"Content-Transfer-Encoding: base64",
		"X-Mailer: Ton Assistant",
	];
	const bodyText = input.text.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
	const encodedBody = Buffer.from(bodyText, "utf8")
		.toString("base64")
		.replace(/.{1,76}/g, "$&\r\n");
	const message = [...headers, "", encodedBody].join("\r\n");
	const stuffed = message
		.split("\r\n")
		.map((line) => (line.startsWith(".") ? `.${line}` : line))
		.join("\r\n");
	return { message: stuffed, messageId };
}

class SmtpSession {
	private reader = new SmtpReader();
	private socket: RawSocket;
	private tlsActive: boolean;
	private readonly timeoutMs: number;
	private readonly config: SmtpConfig;

	constructor(config: SmtpConfig) {
		this.config = config;
		this.timeoutMs = config.timeoutMs ?? 30_000;
		this.tlsActive = config.secure;
		this.socket = undefined as unknown as RawSocket;
	}

	private async command(line: string): Promise<{ code: number; lines: string[] }> {
		this.socket.write(`${line}\r\n`);
		return this.reader.response();
	}

	private ensure(response: { code: number; lines: string[] }, expected: number[], action: string): void {
		if (!expected.includes(response.code)) {
			throw new Error(`SMTP ${action}失败（${response.code}）：${response.lines.join(" ")}`);
		}
	}

	private async ehlo(): Promise<string[]> {
		const name = (hostname() || "localhost").replace(/[^A-Za-z0-9.-]/g, "").slice(0, 60) || "localhost";
		const response = await this.command(`EHLO ${name}`);
		this.ensure(response, [250], "EHLO");
		return response.lines.slice(1).map((line) => line.slice(4));
	}

	private async startTls(): Promise<void> {
		const response = await this.command("STARTTLS");
		this.ensure(response, [220], "STARTTLS");
		this.socket.setTimeout(0);
		this.reader.detach();
		const tlsSocket = await upgradeTls(this.socket, this.config.host, this.timeoutMs);
		this.tlsActive = true;
		this.socket = tlsSocket;
		this.reader.bind(tlsSocket);
		this.socket.setTimeout(this.timeoutMs, () => this.socket.destroy(new Error("SMTP 操作超时")));
	}

	private async auth(capabilities: string[]): Promise<void> {
		const authLines = capabilities.filter((line) => /^AUTH\b/i.test(line));
		const supportsPlain = authLines.some((line) => /\bPLAIN\b/i.test(line));
		const response = supportsPlain
			? await this.command(
					`AUTH PLAIN ${Buffer.from(`\0${this.config.user}\0${this.config.pass}`, "utf8").toString("base64")}`,
				)
			: await this.loginAuth();
		this.ensure(response, [235], "AUTH ");
	}

	private async loginAuth(): Promise<{ code: number; lines: string[] }> {
		const start = await this.command("AUTH LOGIN");
		this.ensure(start, [334], "AUTH LOGIN ");
		this.socket.write(`${Buffer.from(this.config.user, "utf8").toString("base64")}\r\n`);
		const user = await this.reader.response();
		this.ensure(user, [334], "AUTH LOGIN (user) ");
		this.socket.write(`${Buffer.from(this.config.pass, "utf8").toString("base64")}\r\n`);
		return this.reader.response();
	}

	async connectAndAuth(): Promise<void> {
		this.socket = await connectSocket(this.config);
		this.reader.bind(this.socket);
		const greeting = await this.reader.response();
		this.ensure(greeting, [220], "连接");
		let capabilities = await this.ehlo();
		if (!this.config.secure && capabilities.some((line) => /^STARTTLS\b/i.test(line))) {
			await this.startTls();
			capabilities = await this.ehlo();
		}
		if (!this.tlsActive && !this.allowPlainAuth()) {
			throw new Error("SMTP 服务器不支持 STARTTLS，已拒绝明文登录");
		}
		await this.auth(capabilities);
	}

	private allowPlainAuth(): boolean {
		return process.env.TON_SMTP_ALLOW_PLAINTEXT === "1";
	}

	async envelopeAndSend(input: SmtpSendInput): Promise<string> {
		const mailFrom = await this.command(`MAIL FROM:<${input.from}>`);
		this.ensure(mailFrom, [250], "MAIL FROM ");
		for (const address of [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])]) {
			const rcpt = await this.command(`RCPT TO:<${address}>`);
			this.ensure(rcpt, [250, 251], `RCPT TO <${address}> `);
		}
		const data = await this.command("DATA");
		this.ensure(data, [354], "DATA ");
		const { message, messageId } = buildMessage(input);
		this.socket.write(`${message}\r\n.\r\n`);
		const accepted = await this.reader.response();
		this.ensure(accepted, [250], "发送邮件");
		return messageId;
	}

	async quit(): Promise<void> {
		try {
			this.socket.write("QUIT\r\n");
		} catch {
			// Connection may already be gone.
		}
		try {
			this.socket.end();
		} catch {
			// Ignore teardown errors.
		}
		this.reader.detach();
	}
}

export async function sendSmtpMail(input: SmtpSendInput): Promise<{ messageId: string }> {
	const session = new SmtpSession(input);
	try {
		await session.connectAndAuth();
		const messageId = await session.envelopeAndSend(input);
		return { messageId };
	} finally {
		await session.quit();
	}
}

export async function verifySmtpConnection(config: SmtpConfig): Promise<void> {
	const session = new SmtpSession(config);
	try {
		await session.connectAndAuth();
	} finally {
		await session.quit();
	}
}
