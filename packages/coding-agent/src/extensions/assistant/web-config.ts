/**
 * Local iPhone web gateway config: LAN HTTPS server, device tokens and one-time pairing codes.
 * Like support-mcp, tokens are stored hashed (0600); pairing codes live only as a short-lived hash.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import { str } from "./util.ts";

export interface WebPushSubscriptionRecord {
	endpoint: string;
	keys: { p256dh: string; auth: string };
}

export interface WebDevice {
	id: string;
	name: string;
	tokenHash: string;
	tokenPrefix: string;
	createdAt: string;
	lastUsedAt: string | null;
	pushSubscriptions: WebPushSubscriptionRecord[];
}

export interface WebConfig {
	schema: 1;
	enabled: boolean;
	host: string;
	port: number;
	bootstrapPort: number;
	vapidSubject: string;
	devices: WebDevice[];
}

export interface PublicWebDevice {
	id: string;
	name: string;
	tokenPrefix: string;
	createdAt: string;
	lastUsedAt: string | null;
	pushCount: number;
}

export interface PairingRecord {
	codeHash: string;
	createdAt: string;
	expiresAt: string;
}

export const WEB_SESSION_COOKIE = "shui_web_session";
export const WEB_API_VERSION = 1;
const PAIRING_TTL_MS = 10 * 60_000;
const SESSION_MAX_AGE_SECONDS = 180 * 24 * 60 * 60;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function webDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "web");
}

export function webConfigPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "web.json");
}

export function webPairingPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "web-pairing.json");
}

export function webVapidPath(agentDir: string): string {
	return join(webDir(agentDir), "vapid.json");
}

export function webTlsDir(agentDir: string): string {
	return join(webDir(agentDir), "tls");
}

export function webPidPath(agentDir: string): string {
	return join(webDir(agentDir), "web.pid");
}

export function webLogPath(agentDir: string): string {
	return join(webDir(agentDir), "web.log");
}

function defaultConfig(): WebConfig {
	return {
		schema: 1,
		enabled: false,
		host: "0.0.0.0",
		port: 8788,
		bootstrapPort: 8780,
		vapidSubject: "mailto:shui@ton.ren",
		devices: [],
	};
}

function sanitizePort(value: unknown, fallback: number): number {
	const port = Number(value);
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
}

function sanitizeSubscriptions(value: unknown): WebPushSubscriptionRecord[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const out: WebPushSubscriptionRecord[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const record = entry as Record<string, unknown>;
		const endpoint = str(record.endpoint)?.trim() || "";
		const keys =
			record.keys && typeof record.keys === "object" && !Array.isArray(record.keys)
				? (record.keys as Record<string, unknown>)
				: {};
		const p256dh = str(keys.p256dh)?.trim() || "";
		const auth = str(keys.auth)?.trim() || "";
		if (!endpoint.startsWith("https://") || !p256dh || !auth || seen.has(endpoint)) continue;
		seen.add(endpoint);
		out.push({ endpoint, keys: { p256dh, auth } });
	}
	return out;
}

function sanitizeDevices(value: unknown): WebDevice[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
		.map((entry) => ({
			id: str(entry.id)?.trim() || `d-${randomBytes(4).toString("hex")}`,
			name: str(entry.name)?.trim().slice(0, 60) || "iPhone",
			tokenHash: str(entry.tokenHash) || "",
			tokenPrefix: str(entry.tokenPrefix) || "",
			createdAt: str(entry.createdAt) || new Date().toISOString(),
			lastUsedAt: str(entry.lastUsedAt) || null,
			pushSubscriptions: sanitizeSubscriptions(entry.pushSubscriptions),
		}))
		.filter((device) => device.id && device.tokenHash);
}

export function loadWebConfig(agentDir: string): WebConfig {
	const path = webConfigPath(agentDir);
	if (!existsSync(path)) return defaultConfig();
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const fallback = defaultConfig();
		return {
			schema: 1,
			enabled: raw.enabled === true,
			host: str(raw.host)?.trim() || fallback.host,
			port: sanitizePort(raw.port, fallback.port),
			bootstrapPort: sanitizePort(raw.bootstrapPort, fallback.bootstrapPort),
			vapidSubject: str(raw.vapidSubject)?.trim() || fallback.vapidSubject,
			devices: sanitizeDevices(raw.devices),
		};
	} catch {
		return defaultConfig();
	}
}

export function saveWebConfig(agentDir: string, config: WebConfig): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWriteFile(webConfigPath(agentDir), `${JSON.stringify(config, null, 2)}\n`);
}

export function setWebServerConfig(
	agentDir: string,
	patch: { enabled?: boolean; host?: string; port?: number; bootstrapPort?: number; vapidSubject?: string },
): WebConfig {
	const config = loadWebConfig(agentDir);
	if (patch.enabled !== undefined) config.enabled = patch.enabled;
	const host = patch.host?.trim();
	if (host) config.host = host;
	if (patch.port !== undefined) config.port = sanitizePort(patch.port, config.port);
	if (patch.bootstrapPort !== undefined)
		config.bootstrapPort = sanitizePort(patch.bootstrapPort, config.bootstrapPort);
	const subject = patch.vapidSubject?.trim();
	if (subject) config.vapidSubject = subject;
	saveWebConfig(agentDir, config);
	return config;
}

export function publicWebDevice(device: WebDevice): PublicWebDevice {
	return {
		id: device.id,
		name: device.name,
		tokenPrefix: device.tokenPrefix,
		createdAt: device.createdAt,
		lastUsedAt: device.lastUsedAt,
		pushCount: device.pushSubscriptions.length,
	};
}

export function publicWebConfig(agentDir: string, config = loadWebConfig(agentDir)) {
	return {
		schema: 1 as const,
		enabled: config.enabled,
		host: config.host,
		port: config.port,
		bootstrapPort: config.bootstrapPort,
		vapidSubject: config.vapidSubject,
		devices: config.devices.map(publicWebDevice),
	};
}

export function isPrivateIPv4(address: string): boolean {
	const parts = address.split(".").map((part) => Number(part));
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
	const [a, b] = parts;
	if (a === 10) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 169 && b === 254) return true;
	return false;
}

/** LAN IPv4 addresses suitable for the iPhone; excludes loopback, link-local and proxy/virtual ranges. */
export function lanAddresses(): string[] {
	const out: string[] = [];
	for (const entries of Object.values(networkInterfaces())) {
		for (const entry of entries ?? []) {
			if (entry.internal || entry.family !== "IPv4") continue;
			if (!isPrivateIPv4(entry.address)) continue;
			if (entry.address.startsWith("198.18.") || entry.address.startsWith("198.19.")) continue;
			if (entry.address.startsWith("169.254.")) continue;
			if (!out.includes(entry.address)) out.push(entry.address);
		}
	}
	return out;
}

export function webHttpsUrls(config: WebConfig): string[] {
	const hosts = config.host === "0.0.0.0" || config.host === "::" ? lanAddresses() : [config.host];
	return hosts.map((host) => `https://${host.includes(":") ? `[${host}]` : host}:${config.port}`);
}

export function webBootstrapUrls(config: WebConfig): string[] {
	const hosts = config.host === "0.0.0.0" || config.host === "::" ? lanAddresses() : [config.host];
	return hosts.map((host) => `http://${host.includes(":") ? `[${host}]` : host}:${config.bootstrapPort}`);
}

export function webHostNames(): string[] {
	const name = hostname();
	const names = new Set<string>(["localhost"]);
	if (name) {
		names.add(name);
		if (!name.endsWith(".")) names.add(`${name}.local`);
	}
	return [...names];
}

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function tokenPrefix(token: string): string {
	return token.slice(0, 12);
}

function generateDeviceToken(): string {
	return `shui_web_${randomBytes(24).toString("base64url")}`;
}

export function normalizePairingCode(raw: string): string {
	return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function generatePairingCode(): string {
	let raw = "";
	const bytes = randomBytes(8);
	for (let i = 0; i < 8; i += 1) raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
	return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function createPairingCode(agentDir: string, now = new Date()): { code: string; expiresAt: string } {
	const code = generatePairingCode();
	const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS).toISOString();
	const record: PairingRecord = {
		codeHash: hashToken(normalizePairingCode(code)),
		createdAt: now.toISOString(),
		expiresAt,
	};
	atomicWriteFile(webPairingPath(agentDir), `${JSON.stringify(record, null, 2)}\n`);
	return { code, expiresAt };
}

export function pairingStatus(agentDir: string, now = new Date()): { active: boolean; expiresAt?: string } {
	const path = webPairingPath(agentDir);
	if (!existsSync(path)) return { active: false };
	try {
		const record = JSON.parse(readFileSync(path, "utf8")) as Partial<PairingRecord>;
		const expiresAt = typeof record.expiresAt === "string" ? record.expiresAt : "";
		const expires = Date.parse(expiresAt);
		if (!Number.isFinite(expires) || expires <= now.getTime()) return { active: false };
		return { active: true, expiresAt };
	} catch {
		return { active: false };
	}
}

function sameHash(left: string, right: string): boolean {
	const a = Buffer.from(left, "utf8");
	const b = Buffer.from(right, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

export function pairWebDevice(
	agentDir: string,
	input: { code: string; name?: string },
	now = new Date(),
): { ok: true; device: PublicWebDevice; token: string } | { ok: false; error: string } {
	const path = webPairingPath(agentDir);
	if (!existsSync(path)) return { ok: false, error: "配对码不存在或已使用，请在电脑上重新生成" };
	let record: Partial<PairingRecord>;
	try {
		record = JSON.parse(readFileSync(path, "utf8")) as Partial<PairingRecord>;
	} catch {
		return { ok: false, error: "配对码文件损坏，请在电脑上重新生成" };
	}
	const expires = typeof record.expiresAt === "string" ? Date.parse(record.expiresAt) : Number.NaN;
	if (!Number.isFinite(expires) || expires <= now.getTime()) {
		try {
			unlinkSync(path);
		} catch {
			// Already gone.
		}
		return { ok: false, error: "配对码已过期，请在电脑上重新生成" };
	}
	const supplied = hashToken(normalizePairingCode(input.code));
	if (!record.codeHash || !sameHash(supplied, record.codeHash)) {
		return { ok: false, error: "配对码不正确" };
	}
	try {
		unlinkSync(path);
	} catch {
		// Another request won the race; the device creation below still proceeds.
	}
	const token = generateDeviceToken();
	const device: WebDevice = {
		id: `d-${randomBytes(4).toString("hex")}`,
		name: input.name?.trim().slice(0, 60) || "iPhone",
		tokenHash: hashToken(token),
		tokenPrefix: tokenPrefix(token),
		createdAt: now.toISOString(),
		lastUsedAt: now.toISOString(),
		pushSubscriptions: [],
	};
	const config = loadWebConfig(agentDir);
	config.devices.push(device);
	saveWebConfig(agentDir, config);
	return { ok: true, device: publicWebDevice(device), token };
}

export function authenticateWebToken(
	agentDir: string,
	token: string,
	now = new Date(),
): { ok: true; device: WebDevice } | { ok: false } {
	if (!token) return { ok: false };
	const hash = hashToken(token);
	const config = loadWebConfig(agentDir);
	const device = config.devices.find((entry) => sameHash(entry.tokenHash, hash));
	if (!device) return { ok: false };
	const last = device.lastUsedAt ? Date.parse(device.lastUsedAt) : 0;
	if (!Number.isFinite(last) || now.getTime() - last > 60_000) {
		device.lastUsedAt = now.toISOString();
		saveWebConfig(agentDir, config);
	}
	return { ok: true, device };
}

export function removeWebDevice(agentDir: string, id: string): boolean {
	const config = loadWebConfig(agentDir);
	const before = config.devices.length;
	config.devices = config.devices.filter((device) => device.id !== id);
	if (config.devices.length === before) return false;
	saveWebConfig(agentDir, config);
	return true;
}

export function renameWebDevice(agentDir: string, id: string, name: string): PublicWebDevice | undefined {
	const config = loadWebConfig(agentDir);
	const device = config.devices.find((entry) => entry.id === id);
	if (!device) return undefined;
	const cleaned = name.trim().slice(0, 60);
	if (!cleaned) throw new Error("设备名称不能为空");
	device.name = cleaned;
	saveWebConfig(agentDir, config);
	return publicWebDevice(device);
}

export function updateDevicePushSubscriptions(
	agentDir: string,
	deviceId: string,
	mutate: (subscriptions: WebPushSubscriptionRecord[]) => void,
): WebPushSubscriptionRecord[] {
	const config = loadWebConfig(agentDir);
	const device = config.devices.find((entry) => entry.id === deviceId);
	if (!device) throw new Error("设备不存在或已注销");
	mutate(device.pushSubscriptions);
	device.pushSubscriptions = sanitizeSubscriptions(device.pushSubscriptions);
	saveWebConfig(agentDir, config);
	return device.pushSubscriptions;
}

export function removePushSubscription(agentDir: string, deviceId: string, endpoint: string): boolean {
	let removed = false;
	updateDevicePushSubscriptions(agentDir, deviceId, (subscriptions) => {
		const next = subscriptions.filter((entry) => entry.endpoint !== endpoint);
		removed = next.length !== subscriptions.length;
		subscriptions.splice(0, subscriptions.length, ...next);
	});
	return removed;
}

export function removePushEndpointEverywhere(agentDir: string, endpoint: string): void {
	const config = loadWebConfig(agentDir);
	let changed = false;
	for (const device of config.devices) {
		const next = device.pushSubscriptions.filter((entry) => entry.endpoint !== endpoint);
		if (next.length !== device.pushSubscriptions.length) {
			device.pushSubscriptions = next;
			changed = true;
		}
	}
	if (changed) saveWebConfig(agentDir, config);
}

export function parseCookies(header: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index <= 0) continue;
		const key = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim();
		if (!key) continue;
		try {
			out[key] = decodeURIComponent(value);
		} catch {
			out[key] = value;
		}
	}
	return out;
}

export function sessionCookie(token: string): string {
	return `${WEB_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}

export function clearSessionCookie(): string {
	return `${WEB_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}
