/** Web Push (RFC 8030 / RFC 8291) for the LAN iPhone gateway: VAPID + aes128gcm payloads. */

import {
	createCipheriv,
	createECDH,
	createPrivateKey,
	type ECDH,
	generateKeyPairSync,
	hkdfSync,
	type JsonWebKey,
	randomBytes,
	sign,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFile } from "./fs-atomic.ts";
import { str } from "./util.ts";
import { type WebPushSubscriptionRecord, webVapidPath } from "./web-config.ts";

export interface VapidKeys {
	publicKey: string;
	privateKeyJwk: JsonWebKey;
}

export interface WebPushResult {
	ok: boolean;
	status: number;
	gone?: boolean;
	error?: string;
}

const RECORD_SIZE = 4096;
const MAX_PAYLOAD_BYTES = 3500;

function base64url(input: Uint8Array | string): string {
	return Buffer.from(input).toString("base64url");
}

export function fromBase64url(value: string): Buffer {
	return Buffer.from(value, "base64url");
}

function loadVapid(agentDir: string): VapidKeys | undefined {
	const path = webVapidPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const publicKey = str(raw.publicKey)?.trim() || "";
		const privateKeyJwk =
			raw.privateKeyJwk && typeof raw.privateKeyJwk === "object" && !Array.isArray(raw.privateKeyJwk)
				? (raw.privateKeyJwk as JsonWebKey)
				: undefined;
		if (!publicKey || !privateKeyJwk) return undefined;
		return { publicKey, privateKeyJwk };
	} catch {
		return undefined;
	}
}

export function loadOrCreateVapid(agentDir: string): VapidKeys {
	const existing = loadVapid(agentDir);
	if (existing) return existing;
	const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const publicJwk = publicKey.export({ format: "jwk" });
	const privateJwk = privateKey.export({ format: "jwk" });
	if (typeof publicJwk.x !== "string" || typeof publicJwk.y !== "string") {
		throw new Error("生成 VAPID 公钥失败");
	}
	const rawPublic = Buffer.concat([Buffer.from([0x04]), fromBase64url(publicJwk.x), fromBase64url(publicJwk.y)]);
	const keys: VapidKeys = { publicKey: base64url(rawPublic), privateKeyJwk: privateJwk };
	const path = webVapidPath(agentDir);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	atomicWriteFile(path, `${JSON.stringify(keys, null, 2)}\n`);
	return keys;
}

export function buildVapidJwt(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): string {
	const url = new URL(endpoint);
	const exp = Math.floor(now / 1000) + 12 * 60 * 60;
	const header = base64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
	const payload = base64url(JSON.stringify({ aud: url.origin, exp, sub: subject }));
	const input = `${header}.${payload}`;
	const privateKey = createPrivateKey({ key: keys.privateKeyJwk, format: "jwk" });
	const signature = sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" });
	return `${input}.${base64url(signature)}`;
}

/** Encrypt one push payload per RFC 8291 (`aes128gcm`). Kept small: notifications are single-record. */
export function encryptWebPushPayload(
	payload: Uint8Array,
	uaPublicKey: Uint8Array,
	authSecret: Uint8Array,
	options: { salt?: Uint8Array; ephemeral?: ECDH } = {},
): Buffer {
	if (payload.length > MAX_PAYLOAD_BYTES) throw new Error("push payload too large");
	if (uaPublicKey.length !== 65) throw new Error("invalid subscription p256dh key");
	if (authSecret.length !== 16) throw new Error("invalid subscription auth secret");
	const ecdh = options.ephemeral ?? createECDH("prime256v1");
	const asPublic = options.ephemeral ? ecdh.getPublicKey() : ecdh.generateKeys();
	const shared = ecdh.computeSecret(uaPublicKey);
	const keyInfo = Buffer.concat([Buffer.from("WebPush: info", "ascii"), Buffer.from([0]), uaPublicKey, asPublic]);
	const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, keyInfo, 32));
	const salt = options.salt ? Buffer.from(options.salt) : randomBytes(16);
	const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "ascii"), 16));
	const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "ascii"), 12));
	const plaintext = Buffer.concat([Buffer.from(payload), Buffer.from([0x02])]);
	const cipher = createCipheriv("aes-128-gcm", cek, nonce);
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	const tag = cipher.getAuthTag();
	const header = Buffer.alloc(21 + asPublic.length);
	salt.copy(header, 0);
	header.writeUInt32BE(RECORD_SIZE, 16);
	header.writeUInt8(asPublic.length, 20);
	asPublic.copy(header, 21);
	return Buffer.concat([header, ciphertext, tag]);
}

export async function sendWebPush(
	subscription: WebPushSubscriptionRecord,
	payload: unknown,
	vapid: VapidKeys,
	subject: string,
	options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<WebPushResult> {
	const fetchImpl = options.fetchImpl ?? fetch;
	try {
		const endpoint = new URL(subscription.endpoint);
		if (endpoint.protocol !== "https:") return { ok: false, status: 0, error: "endpoint must be https" };
		const plaintext = Buffer.from(JSON.stringify(payload));
		const body = encryptWebPushPayload(
			plaintext,
			fromBase64url(subscription.keys.p256dh),
			fromBase64url(subscription.keys.auth),
		);
		const jwt = buildVapidJwt(subscription.endpoint, vapid, subject, (options.now ?? Date.now)());
		const response = await fetchImpl(subscription.endpoint, {
			method: "POST",
			signal: AbortSignal.timeout(10_000),
			headers: {
				TTL: "86400",
				Urgency: "high",
				"Content-Encoding": "aes128gcm",
				"Content-Type": "application/octet-stream",
				Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
			},
			body: new Uint8Array(body),
		});
		if (response.status === 404 || response.status === 410) {
			return { ok: false, status: response.status, gone: true };
		}
		if (!response.ok) {
			return { ok: false, status: response.status, error: `push endpoint returned ${response.status}` };
		}
		return { ok: true, status: response.status };
	} catch (error) {
		return { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) };
	}
}
