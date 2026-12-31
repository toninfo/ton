import { spawnSync } from "node:child_process";
import {
	createDecipheriv,
	createECDH,
	createPublicKey,
	hkdfSync,
	randomBytes,
	verify,
	X509Certificate,
} from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { postChatQuestion } from "../src/extensions/assistant/chat.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { supportEndpoint } from "../src/extensions/assistant/support-mcp.ts";
import {
	authenticateWebToken,
	createPairingCode,
	loadWebConfig,
	pairingStatus,
	pairWebDevice,
	publicWebConfig,
	removeWebDevice,
	sessionCookie,
	setWebServerConfig,
	updateDevicePushSubscriptions,
	webBootstrapUrls,
	webHttpsUrls,
} from "../src/extensions/assistant/web-config.ts";
import { startWebServer } from "../src/extensions/assistant/web-http.ts";
import {
	buildVapidJwt,
	encryptWebPushPayload,
	loadOrCreateVapid,
	sendWebPush,
} from "../src/extensions/assistant/web-push.ts";
import { ensureWebTls } from "../src/extensions/assistant/web-tls.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function decryptPushBody(
	body: Buffer,
	uaPrivate: ReturnType<typeof createECDH>,
	uaPublic: Buffer,
	auth: Buffer,
): Buffer {
	const salt = body.subarray(0, 16);
	const recordSize = body.readUInt32BE(16);
	expect(recordSize).toBe(4096);
	const idLength = body.readUInt8(20);
	const asPublic = body.subarray(21, 21 + idLength);
	const ciphertext = body.subarray(21 + idLength);
	const shared = uaPrivate.computeSecret(asPublic);
	const keyInfo = Buffer.concat([Buffer.from("WebPush: info", "ascii"), Buffer.from([0]), uaPublic, asPublic]);
	const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
	const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "ascii"), 16));
	const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "ascii"), 12));
	const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
	decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
	const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
	expect(plain.at(-1)).toBe(2);
	return plain.subarray(0, -1);
}

function request(
	port: number,
	options: {
		path: string;
		method?: string;
		headers?: Record<string, string>;
		body?: string;
		http?: boolean;
	},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
	const transport = options.http ? http : https;
	return new Promise((resolve, reject) => {
		const req = transport.request(
			{
				host: "127.0.0.1",
				port,
				path: options.path,
				method: options.method ?? "GET",
				headers: options.headers,
				rejectUnauthorized: false,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
				);
			},
		);
		req.on("error", reject);
		if (options.body !== undefined) req.write(options.body);
		req.end();
	});
}

function cookieFrom(headers: http.IncomingHttpHeaders): string {
	const raw = headers["set-cookie"];
	const first = Array.isArray(raw) ? raw[0] : raw;
	return (first ?? "").split(";")[0] ?? "";
}

describe("LAN iPhone web config", () => {
	it("pairs a device with a one-time code and authenticates its token", () => {
		const dir = tempDir("shui-web-config-");
		const now = new Date("2026-12-25T08:00:00.000Z");
		setWebServerConfig(dir, { enabled: true, port: 8877 });
		expect(loadWebConfig(dir)).toMatchObject({ enabled: true, port: 8877, devices: [] });
		const { code, expiresAt } = createPairingCode(dir, now);
		expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
		expect(pairingStatus(dir, now)).toEqual({ active: true, expiresAt });

		expect(pairWebDevice(dir, { code: "XXXX-XXXX", name: "iPhone" }, now)).toMatchObject({ ok: false });
		const paired = pairWebDevice(dir, { code, name: "我的 iPhone" }, now);
		expect(paired.ok).toBe(true);
		if (!paired.ok) return;
		expect(paired.device.name).toBe("我的 iPhone");
		expect(paired.token).toMatch(/^shui_web_/);
		expect(pairingStatus(dir, now).active).toBe(false);
		expect(pairWebDevice(dir, { code, name: "again" }, now)).toMatchObject({ ok: false });

		expect(authenticateWebToken(dir, paired.token, now)).toMatchObject({ ok: true });
		expect(authenticateWebToken(dir, "wrong", now)).toEqual({ ok: false });
		const pub = publicWebConfig(dir);
		expect(JSON.stringify(pub)).not.toContain(paired.token);
		expect(JSON.stringify(pub)).not.toContain("tokenHash");
		expect(removeWebDevice(dir, paired.device.id)).toBe(true);
		expect(authenticateWebToken(dir, paired.token, now)).toEqual({ ok: false });
	});
});

describe("LAN host selection", () => {
	it("uses assistant/lan.json for generated service addresses", () => {
		const dir = tempDir("shui-web-lan-");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "lan.json"), JSON.stringify({ host: "192.168.2.44" }));
		setWebServerConfig(dir, { enabled: true, port: 8788, bootstrapPort: 8780 });
		const config = loadWebConfig(dir);
		expect(webHttpsUrls(config, dir)).toEqual(["https://192.168.2.44:8788"]);
		expect(webBootstrapUrls(config, dir)).toEqual(["http://192.168.2.44:8780"]);
		expect(supportEndpoint({ ...config, host: "0.0.0.0", port: 8787, colleagues: [] }, dir)).toBe(
			"http://192.168.2.44:8787/mcp",
		);
	});
});

describe("Web Push crypto", () => {
	it("encrypts an aes128gcm payload and signs VAPID JWT", async () => {
		const dir = tempDir("shui-web-push-");
		const vapid = loadOrCreateVapid(dir);
		expect(vapid.publicKey.length).toBeGreaterThan(80);
		expect(loadOrCreateVapid(dir).publicKey).toBe(vapid.publicKey);

		const ua = createECDH("prime256v1");
		const uaPublic = ua.generateKeys();
		const auth = randomBytes(16);
		const payload = Buffer.from(JSON.stringify({ title: "Shui", body: "你好" }));
		const encrypted = encryptWebPushPayload(payload, uaPublic, auth);
		expect(decryptPushBody(encrypted, ua, uaPublic, auth).toString()).toBe(payload.toString());

		const jwt = buildVapidJwt(
			"https://web.push.apple.com/abc",
			vapid,
			"mailto:shui@ton.ren",
			Date.parse("2026-12-25T08:00:00Z"),
		);
		const [header, claims, signature] = jwt.split(".");
		expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ typ: "JWT", alg: "ES256" });
		const parsedClaims = JSON.parse(Buffer.from(claims, "base64url").toString());
		expect(parsedClaims).toMatchObject({ aud: "https://web.push.apple.com", sub: "mailto:shui@ton.ren" });
		const publicKey = createPublicKey({
			key: {
				kty: "EC",
				crv: "P-256",
				x: Buffer.from(vapid.publicKey, "base64url").subarray(1, 33).toString("base64url"),
				y: Buffer.from(vapid.publicKey, "base64url").subarray(33).toString("base64url"),
			},
			format: "jwk",
		});
		expect(
			verify(
				"sha256",
				Buffer.from(`${header}.${claims}`),
				{ key: publicKey, dsaEncoding: "ieee-p1363" },
				Buffer.from(signature, "base64url"),
			),
		).toBe(true);

		let captured: RequestInit | undefined;
		const fetchImpl = (async (_url: string, init?: RequestInit) => {
			captured = init;
			return new Response(null, { status: 201 });
		}) as typeof fetch;
		const result = await sendWebPush(
			{
				endpoint: "https://web.push.apple.com/abc",
				keys: { p256dh: uaPublic.toString("base64url"), auth: auth.toString("base64url") },
			},
			{ title: "Shui", body: "hi" },
			vapid,
			"mailto:shui@ton.ren",
			{ fetchImpl },
		);
		expect(result).toEqual({ ok: true, status: 201 });
		expect(captured?.headers).toMatchObject({
			"Content-Encoding": "aes128gcm",
			Urgency: "high",
		});
		expect(String((captured?.headers as Record<string, string>).Authorization)).toMatch(/^vapid t=.+, k=.+$/);

		const gone = await sendWebPush(
			{
				endpoint: "https://web.push.apple.com/gone",
				keys: { p256dh: uaPublic.toString("base64url"), auth: auth.toString("base64url") },
			},
			{ title: "Shui" },
			vapid,
			"mailto:shui@ton.ren",
			{ fetchImpl: (async () => new Response(null, { status: 410 })) as typeof fetch },
		);
		expect(gone).toMatchObject({ ok: false, status: 410, gone: true });
	});
});

it("matches the RFC 8291 Appendix A test vector", () => {
	const plaintext = Buffer.from("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24", "base64url");
	const asPrivate = Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url");
	const uaPublic = Buffer.from(
		"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
		"base64url",
	);
	const salt = Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url");
	const auth = Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url");
	const ecdh = createECDH("prime256v1");
	ecdh.setPrivateKey(asPrivate);
	const encrypted = encryptWebPushPayload(plaintext, uaPublic, auth, { salt, ephemeral: ecdh });
	const header = Buffer.from(
		"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
		"base64url",
	);
	const ciphertext = Buffer.from(
		"8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
		"base64url",
	);
	expect(encrypted.equals(Buffer.concat([header, ciphertext]))).toBe(true);
});

describe("Local TLS", () => {
	const hasOpenSsl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
	it.skipIf(!hasOpenSsl)("creates a CA and a leaf valid for localhost", () => {
		const dir = tempDir("shui-web-tls-");
		const tls = ensureWebTls(dir);
		const cert = new X509Certificate(readFileSync(tls.serverCertPath));
		const ca = new X509Certificate(tls.caPem);
		expect(cert.checkIP("127.0.0.1")).toBeTruthy();
		expect(cert.checkHost("localhost")).toBeTruthy();
		expect(cert.verify(ca.publicKey)).toBe(true);
		expect(tls.mobileConfig).toContain("com.apple.security.root");
		expect(tls.mobileConfig).toContain(tls.caDer.toString("base64"));
		expect(statSync(tls.serverKeyPath).mode & 0o077).toBe(0);
		const again = ensureWebTls(dir);
		expect(new X509Certificate(again.caPem).fingerprint256).toBe(ca.fingerprint256);
	});
});

describe("Web Push delivery watcher", () => {
	const hasOpenSsl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
	it.skipIf(!hasOpenSsl)("pushes new Shui messages and ignores existing history on startup", async () => {
		const dir = tempDir("shui-web-watch-");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify({ assistantName: "Shui" }));
		writeFileSync(
			join(dir, "assistant", "chat.json"),
			JSON.stringify({
				schema: 1,
				messages: [{ id: "cm-old", at: "2026-12-25T08:00:00.000Z", author: "shui", text: "旧消息" }],
			}),
		);
		setWebServerConfig(dir, { enabled: true, port: 8788, bootstrapPort: 8780 });
		const { code } = createPairingCode(dir);
		const paired = pairWebDevice(dir, { code, name: "iPhone" });
		expect(paired.ok).toBe(true);
		if (!paired.ok) return;
		updateDevicePushSubscriptions(dir, paired.device.id, (list) => {
			list.push({
				endpoint: "https://web.push.apple.com/test",
				keys: { p256dh: "B".repeat(87), auth: "C".repeat(22) },
			});
		});
		const pushed: unknown[] = [];
		const fakePush = (async (_sub: unknown, payload: unknown) => {
			pushed.push(payload);
			return { ok: true, status: 201 };
		}) as unknown as typeof import("../src/extensions/assistant/web-push.ts").sendWebPush;
		const server = await startWebServer(dir, {
			host: "127.0.0.1",
			port: 0,
			bootstrapPort: 0,
			watchIntervalMs: 100,
			sendPush: fakePush,
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(pushed.length).toBe(0);
			writeFileSync(
				join(dir, "assistant", "chat.json"),
				JSON.stringify({
					schema: 1,
					messages: [
						{ id: "cm-old", at: "2026-12-25T08:00:00.000Z", author: "shui", text: "旧消息" },
						{ id: "cm-new", at: "2026-12-25T08:01:00.000Z", author: "shui", text: "新消息到了" },
					],
				}),
			);
			for (let i = 0; i < 30 && pushed.length === 0; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect(pushed).toHaveLength(1);
			expect(pushed[0]).toMatchObject({
				title: "Ton",
				body: "新消息到了",
				tag: "shui-cm-new",
				data: { messageId: "cm-new" },
			});
			expect(typeof (pushed[0] as { badge?: unknown }).badge).toBe("number");

			const cookie = sessionCookie(paired.token).split(";")[0] ?? "";
			const present = await request(server.port, {
				path: "/api/presence",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ active: true }),
			});
			expect(present.status).toBe(200);
			writeFileSync(
				join(dir, "assistant", "chat.json"),
				JSON.stringify({
					schema: 1,
					messages: [
						{ id: "cm-old", at: "2026-12-25T08:00:00.000Z", author: "shui", text: "旧消息" },
						{ id: "cm-new", at: "2026-12-25T08:01:00.000Z", author: "shui", text: "新消息到了" },
						{ id: "cm-new-2", at: "2026-12-25T08:02:00.000Z", author: "shui", text: "前台不推送" },
					],
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 350));
			expect(pushed).toHaveLength(1);

			const away = await request(server.port, {
				path: "/api/presence",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ active: false }),
			});
			expect(away.status).toBe(200);
			writeFileSync(
				join(dir, "assistant", "chat.json"),
				JSON.stringify({
					schema: 1,
					messages: [
						{ id: "cm-old", at: "2026-12-25T08:00:00.000Z", author: "shui", text: "旧消息" },
						{ id: "cm-new", at: "2026-12-25T08:01:00.000Z", author: "shui", text: "新消息到了" },
						{ id: "cm-new-2", at: "2026-12-25T08:02:00.000Z", author: "shui", text: "前台不推送" },
						{ id: "cm-new-3", at: "2026-12-25T08:03:00.000Z", author: "shui", text: "离开后推送" },
					],
				}),
			);
			for (let i = 0; i < 30 && pushed.length < 2; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect(pushed).toHaveLength(2);
			expect(pushed[1]).toMatchObject({
				title: "Ton",
				body: "离开后推送",
				tag: "shui-cm-new-3",
				data: { messageId: "cm-new-3" },
			});
		} finally {
			await server.close();
		}
	});
});

describe("LAN web search and attachments", () => {
	const hasOpenSsl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
	it.skipIf(!hasOpenSsl)("searches chat and accepts image/file attachments", async () => {
		const dir = tempDir("shui-web-attach-");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify({ assistantName: "Shui" }));
		writeFileSync(
			join(dir, "assistant", "chat.json"),
			JSON.stringify({
				schema: 1,
				messages: [
					{ id: "cm-1", at: "2026-12-25T08:00:00.000Z", author: "user", text: "上次聊过部署脚本" },
					{ id: "cm-2", at: "2026-12-25T08:01:00.000Z", author: "shui", text: "部署脚本已经好了" },
				],
			}),
		);
		setWebServerConfig(dir, { enabled: true, port: 8788, bootstrapPort: 8780 });
		const { code } = createPairingCode(dir);
		const sent: Array<{
			text: string;
			attachments?: Array<{ id: string; name: string; mime: string }>;
			quote?: { id?: string; author: string; text: string };
		}> = [];
		const fakeSendChat = (async (options: {
			text: string;
			attachments?: Array<{ id: string; name: string; mime: string }>;
			quote?: { id?: string; author: string; text: string };
		}) => {
			sent.push({ text: options.text, attachments: options.attachments, quote: options.quote });
			return {
				ok: true,
				user: { id: "cm-user", at: new Date().toISOString(), author: "user", text: options.text },
				reply: { id: "cm-shui", at: new Date().toISOString(), author: "shui", text: "收到" },
			};
		}) as unknown as typeof import("../src/extensions/assistant/chat.ts").sendChatMessage;
		const server = await startWebServer(dir, {
			host: "127.0.0.1",
			port: 0,
			bootstrapPort: 0,
			watchIntervalMs: 60_000,
			sendChat: fakeSendChat,
		});
		try {
			const pair = await request(server.port, {
				path: "/api/pair",
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code, name: "iPhone" }),
			});
			const cookie = cookieFrom(pair.headers);

			const search = await request(server.port, {
				path: `/api/search?query=${encodeURIComponent("部署")}`,
				headers: { Cookie: cookie },
			});
			expect(search.status).toBe(200);
			const found = JSON.parse(search.body.toString()) as { total: number; messages: Array<{ id: string }> };
			expect(found.total).toBe(2);
			expect(found.messages.map((message) => message.id)).toEqual(["cm-1", "cm-2"]);

			const imageUpl = await request(server.port, {
				path: `/api/uploads?name=${encodeURIComponent("截图.png")}&type=${encodeURIComponent("image/png")}`,
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/octet-stream" },
				body: "fake-image-bytes",
			});
			expect(imageUpl.status).toBe(200);
			const image = (
				JSON.parse(imageUpl.body.toString()) as { attachment: { id: string; name: string; kind: string } }
			).attachment;
			expect(image).toMatchObject({ name: "截图.png", kind: "image", mime: "image/png" });
			expect(image.id).toMatch(/^att-[a-f0-9]{16}$/);

			const fileUpl = await request(server.port, {
				path: `/api/uploads?name=${encodeURIComponent("日志.txt")}&type=${encodeURIComponent("text/plain")}`,
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/octet-stream" },
				body: "hello-file",
			});
			expect(fileUpl.status).toBe(200);
			const file = (
				JSON.parse(fileUpl.body.toString()) as { attachment: { id: string; name: string; kind: string } }
			).attachment;
			expect(file).toMatchObject({ name: "日志.txt", kind: "file", mime: "text/plain" });

			const noAuth = await request(server.port, { path: `/api/attachments/${image.id}` });
			expect(noAuth.status).toBe(401);
			const imageGet = await request(server.port, {
				path: `/api/attachments/${image.id}`,
				headers: { Cookie: cookie },
			});
			expect(imageGet.status).toBe(200);
			expect(imageGet.headers["content-type"]).toBe("image/png");
			expect(String(imageGet.headers["content-disposition"])).toContain("inline");
			expect(imageGet.body.toString()).toBe("fake-image-bytes");
			const fileGet = await request(server.port, {
				path: `/api/attachments/${file.id}`,
				headers: { Cookie: cookie },
			});
			expect(fileGet.status).toBe(200);
			expect(String(fileGet.headers["content-disposition"])).toContain("attachment");

			const message = await request(server.port, {
				path: "/api/messages",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					text: "看下附件",
					attachments: [{ id: image.id }, { id: file.id }],
					quote: { id: "cm-1", author: "user", text: "上次聊过部署脚本" },
				}),
			});
			expect(message.status).toBe(200);
			expect(sent.at(-1)).toMatchObject({
				text: "看下附件",
				attachments: [
					{ id: image.id, name: "截图.png", mime: "image/png" },
					{ id: file.id, name: "日志.txt", mime: "text/plain" },
				],
				quote: { id: "cm-1", author: "user", text: "上次聊过部署脚本" },
			});

			const onlyAttachment = await request(server.port, {
				path: "/api/messages",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ text: "", attachments: [{ id: file.id }] }),
			});
			expect(onlyAttachment.status).toBe(200);
			expect(sent.at(-1)).toMatchObject({ text: "", attachments: [{ id: file.id }] });

			const badAttachment = await request(server.port, {
				path: "/api/messages",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ text: "x", attachments: [{ id: "att-0000000000000000" }] }),
			});
			expect(badAttachment.status).toBe(400);
			const deleted = await request(server.port, {
				path: "/api/messages/delete",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ id: "cm-1" }),
			});
			expect(deleted.status).toBe(200);
			expect(JSON.parse(deleted.body.toString())).toMatchObject({ ok: true, deleted: true });
			const afterDelete = await request(server.port, {
				path: `/api/search?query=${encodeURIComponent("部署")}`,
				headers: { Cookie: cookie },
			});
			expect(JSON.parse(afterDelete.body.toString())).toMatchObject({ total: 1 });
		} finally {
			await server.close();
		}
	});
});

describe("LAN web assistant controls", () => {
	const hasOpenSsl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
	it.skipIf(!hasOpenSsl)("lists running assistant tasks and handles stop and verification decisions", async () => {
		const dir = tempDir("shui-web-controls-");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify({ assistantName: "Shui" }));
		setWebServerConfig(dir, { enabled: true, port: 8788, bootstrapPort: 8780 });
		const { code } = createPairingCode(dir);
		const now = new Date();
		const store = AssistantStore.open(dir);
		const running = store.insertItem(
			{
				id: "c1",
				server: "ton-memory",
				stream: "tasks",
				itemKey: "task:run",
				title: "运行中的任务",
				context: "",
				urgencyHint: "P2",
				observedAt: now.toISOString(),
				suggested: "none",
				payload: {},
			},
			now,
		);
		store.updateItem(running.id, { auto_kind: "agent", reported_at: now.toISOString() });
		store.setState(running.id, { to: "working", now, actor: "system", reason: "test" });
		const verify = store.insertItem(
			{
				id: "c2",
				server: "ton-memory",
				stream: "tasks",
				itemKey: "task:verify",
				title: "验收任务",
				context: "",
				urgencyHint: "P2",
				observedAt: now.toISOString(),
				suggested: "none",
				payload: {},
			},
			now,
		);
		store.event({ now, actor: "system", action: "auto_handle", itemId: verify.id, detail: { result: "launched" } });
		store.event({
			now,
			actor: "system",
			action: "agent_note",
			itemId: verify.id,
			detail: {
				status: "blocked",
				verified: true,
				message: "验收未通过 0/1：缺项",
				checks: [{ item: "缺项", status: "failed" }],
			},
		});
		store.updateItem(verify.id, { needs_answer: 1, why: "验收未通过 0/1：缺项", reported_at: now.toISOString() });
		store.setState(verify.id, { to: "reported", now, actor: "system", reason: "verification_failed" });
		store.close();
		await postChatQuestion(dir, {
			text: "验收未通过：缺项",
			itemId: verify.id,
			itemTitle: "验收任务",
			now,
			verification: true,
		});
		const server = await startWebServer(dir, {
			host: "127.0.0.1",
			port: 0,
			bootstrapPort: 0,
			watchIntervalMs: 60_000,
			now: () => now,
		});
		try {
			const pair = await request(server.port, {
				path: "/api/pair",
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code, name: "iPhone" }),
			});
			const cookie = cookieFrom(pair.headers);
			const history = await request(server.port, { path: "/api/history", headers: { Cookie: cookie } });
			const body = JSON.parse(history.body.toString()) as { tasks: Array<Record<string, unknown>> };
			expect(body.tasks.find((task) => task.id === running.id)).toMatchObject({
				source: "assistant",
				status: "running",
				user_text: "运行中的任务",
			});

			const stop = await request(server.port, {
				path: "/api/assistant/stop",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ id: running.id }),
			});
			expect(stop.status).toBe(200);
			expect(JSON.parse(stop.body.toString())).toMatchObject({ ok: true, stopped: true });

			const decision = await request(server.port, {
				path: "/api/verify-decision",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ itemId: verify.id, decision: "accept" }),
			});
			expect(decision.status).toBe(200);
			expect(JSON.parse(decision.body.toString())).toMatchObject({
				ok: true,
				decision: "accept",
			});
		} finally {
			await server.close();
		}
		const after = AssistantStore.open(dir);
		try {
			expect(after.getItem(running.id)?.state).toBe("reported");
			expect(after.getItem(verify.id)?.state).toBe("done");
			expect(after.getItem(verify.id)?.close_reason).toBe("accepted_partial");
		} finally {
			after.close();
		}
	});
});

describe("LAN web profile and moment API", () => {
	const hasOpenSsl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
	it.skipIf(!hasOpenSsl)("serves assistant profile, image, likes and replies", async () => {
		const dir = tempDir("shui-web-profile-");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify({ assistantName: "Shui" }));
		writeFileSync(join(dir, "assistant", "identity.md"), "# Shui\n\n## 我是谁\n我是 Shui，用户的特助。\n");
		writeFileSync(
			join(dir, "assistant", "self.json"),
			JSON.stringify({ schema: 1, intro: "测试简介", narrative: "一段话。" }),
		);
		writeFileSync(
			join(dir, "assistant", "moment.json"),
			JSON.stringify({
				schema: 1,
				id: "m-test",
				updated_at: "2026-12-25T08:00:00.000Z",
				duty: "on",
				activity: "在窗边",
				mood: "平静",
				narrative: "第一段。\n\n第二段。",
				scene: "office",
				history: [
					{
						id: "m-old",
						at: "2026-12-24T08:00:00.000Z",
						duty: "on",
						activity: "旧时刻",
						mood: "安静",
						narrative: "更早的一条自述。",
						scene: "office",
					},
				],
			}),
		);
		writeFileSync(
			join(dir, "assistant", "portrait-moment.png"),
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
				"base64",
			),
		);
		setWebServerConfig(dir, { enabled: true, port: 8788, bootstrapPort: 8780 });
		const { code } = createPairingCode(dir);
		const spawned: string[] = [];
		const server = await startWebServer(dir, {
			host: "127.0.0.1",
			port: 0,
			bootstrapPort: 0,
			watchIntervalMs: 60_000,
			spawnMomentReply: (_agentDir, momentId) => spawned.push(momentId),
		});
		try {
			const unauth = await request(server.port, { path: "/api/profile" });
			expect(unauth.status).toBe(401);
			const pair = await request(server.port, {
				path: "/api/pair",
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code, name: "iPhone" }),
			});
			const cookie = cookieFrom(pair.headers);

			const profile = await request(server.port, { path: "/api/profile", headers: { Cookie: cookie } });
			expect(profile.status).toBe(200);
			const payload = JSON.parse(profile.body.toString()) as {
				ok: boolean;
				name: string;
				role: string;
				intro: string;
				image_url: string;
				moments: Array<{
					id: string;
					mood: string;
					narrative: string;
					likes: number;
					replies: unknown[];
					image_url: string | null;
				}>;
				moments_total: number;
				moments_has_more: boolean;
			};
			expect(payload).toMatchObject({
				ok: true,
				name: "Shui",
				role: "特助",
				intro: "测试简介",
				moments_total: 2,
				moments_has_more: false,
			});
			expect(payload.moments).toHaveLength(2);
			expect(payload.moments[0]).toMatchObject({
				id: "m-test",
				mood: "平静",
				narrative: "第一段。\n\n第二段。",
				likes: 0,
				replies: [],
			});
			expect(payload.moments[1]).toMatchObject({ id: "m-old", narrative: "更早的一条自述。" });
			expect(payload.image_url).toContain("/api/profile/image?v=");

			const image = await request(server.port, { path: payload.image_url, headers: { Cookie: cookie } });
			expect(image.status).toBe(200);
			expect(image.headers["content-type"]).toBe("image/png");
			expect(image.body.length).toBeGreaterThan(0);
			const momentImage = await request(server.port, {
				path: payload.moments[0]!.image_url!,
				headers: { Cookie: cookie },
			});
			expect(momentImage.status).toBe(200);
			expect(momentImage.headers["content-type"]).toMatch(/^image\//);

			const firstPage = await request(server.port, {
				path: "/api/profile?limit=1",
				headers: { Cookie: cookie },
			});
			expect(JSON.parse(firstPage.body.toString())).toMatchObject({
				moments: [{ id: "m-test" }],
				moments_total: 2,
				moments_has_more: true,
			});
			const olderPage = await request(server.port, {
				path: "/api/profile/moments?offset=1&limit=1",
				headers: { Cookie: cookie },
			});
			expect(JSON.parse(olderPage.body.toString())).toMatchObject({
				items: [{ id: "m-old" }],
				total: 2,
				offset: 1,
				has_more: false,
			});

			const liked = await request(server.port, {
				path: "/api/profile/moment/like",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ id: "m-test" }),
			});
			expect(liked.status).toBe(200);
			expect(JSON.parse(liked.body.toString())).toMatchObject({ ok: true, id: "m-test", likes: 1 });

			const replied = await request(server.port, {
				path: "/api/profile/moment/reply",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ id: "m-test", text: "今天辛苦了" }),
			});
			expect(replied.status).toBe(200);
			expect(JSON.parse(replied.body.toString())).toMatchObject({
				ok: true,
				moment_id: "m-test",
				reply: { author: "user", text: "今天辛苦了" },
			});
			expect(spawned).toEqual(["m-test"]);

			const after = await request(server.port, { path: "/api/profile", headers: { Cookie: cookie } });
			const afterPayload = JSON.parse(after.body.toString()) as {
				moments: Array<{ id: string; likes: number; replies: unknown[] }>;
			};
			expect(afterPayload.moments[0]).toMatchObject({
				id: "m-test",
				likes: 1,
				replies: [{ author: "user", text: "今天辛苦了" }],
			});

			const empty = await request(server.port, {
				path: "/api/profile/moment/reply",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ id: "m-test", text: "  " }),
			});
			expect(empty.status).toBe(400);
		} finally {
			await server.close();
		}
	});
});

describe("LAN web server", () => {
	const hasOpenSsl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
	it.skipIf(!hasOpenSsl)("serves the PWA, pairs, authenticates and sends chat", async () => {
		const dir = tempDir("shui-web-server-");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify({ assistantName: "Shui" }));
		setWebServerConfig(dir, { enabled: true, port: 8788, bootstrapPort: 8780 });
		const { code } = createPairingCode(dir);
		const sendChatCalls: string[] = [];
		const fakeSendChat = (async (options: { text: string }) => {
			sendChatCalls.push(options.text);
			return {
				ok: true,
				user: { id: "cm-user", at: new Date().toISOString(), author: "user", text: options.text },
				reply: { id: "cm-shui", at: new Date().toISOString(), author: "shui", text: "收到" },
			};
		}) as unknown as typeof import("../src/extensions/assistant/chat.ts").sendChatMessage;
		const server = await startWebServer(dir, {
			host: "127.0.0.1",
			port: 0,
			bootstrapPort: 0,
			watchIntervalMs: 60_000,
			sendChat: fakeSendChat,
		});
		try {
			const health = await request(server.port, { path: "/api/health" });
			expect(health.status).toBe(200);
			expect(JSON.parse(health.body.toString())).toMatchObject({ ok: true, name: "shui-web" });

			const manifest = await request(server.port, { path: "/manifest.webmanifest" });
			expect(manifest.status).toBe(200);
			expect(manifest.headers["content-type"]).toContain("application/manifest+json");
			const index = await request(server.port, { path: "/" });
			expect(index.body.toString()).toContain("apple-mobile-web-app-capable");
			const markdown = await request(server.port, { path: "/markdown.js" });
			expect(markdown.status).toBe(200);
			expect(markdown.body.toString()).toContain("export function renderMarkdown");
			const sw = await request(server.port, { path: "/sw.js" });
			expect(sw.body.toString()).toContain("showNotification");

			const bootstrap = await request(server.bootstrapPort, { path: "/", http: true });
			expect(bootstrap.status).toBe(200);
			expect(bootstrap.body.toString()).toContain("Shui Local CA");
			expect(bootstrap.body.toString()).toContain('href="/Shui-Local-CA.mobileconfig"');
			expect(bootstrap.body.toString()).not.toContain("0.0.0.0");
			const profile = await request(server.bootstrapPort, { path: "/ca.mobileconfig", http: true });
			expect(profile.status).toBe(200);
			expect(profile.headers["content-type"]).toContain("apple-aspen-config");

			const unauth = await request(server.port, { path: "/api/me" });
			expect(unauth.status).toBe(401);

			const pair = await request(server.port, {
				path: "/api/pair",
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code, name: "iPhone" }),
			});
			expect(pair.status).toBe(200);
			const cookie = cookieFrom(pair.headers);
			expect(cookie).toMatch(/^shui_web_session=/);

			const me = await request(server.port, { path: "/api/me", headers: { Cookie: cookie } });
			expect(me.status).toBe(200);
			expect(JSON.parse(me.body.toString())).toMatchObject({ name: "Shui", device: { name: "iPhone" } });

			const history = await request(server.port, { path: "/api/history", headers: { Cookie: cookie } });
			expect(history.status).toBe(200);
			expect(JSON.parse(history.body.toString())).toMatchObject({ ok: true, messages: [], name: "Shui" });

			const message = await request(server.port, {
				path: "/api/messages",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ text: "你好" }),
			});
			expect(message.status).toBe(200);
			expect(sendChatCalls).toEqual(["你好"]);

			const key = await request(server.port, { path: "/api/push/key", headers: { Cookie: cookie } });
			expect(key.status).toBe(200);
			expect(JSON.parse(key.body.toString()).publicKey).toBeTruthy();

			const logout = await request(server.port, {
				path: "/api/logout",
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: "{}",
			});
			expect(logout.status).toBe(200);
			const after = await request(server.port, { path: "/api/me", headers: { Cookie: cookie } });
			expect(after.status).toBe(401);
		} finally {
			await server.close();
		}
	});
});
