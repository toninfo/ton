/**
 * Automatic outbound proxy for archive collectors (Git and IMAP tunnels).
 * Environment variables win; otherwise read the desktop proxy (Windows registry, GNOME settings,
 * macOS scutil). No collector config field: the machine's own proxy is the source of truth.
 */

import { spawnSync } from "node:child_process";

function normalizeProxy(value: string): string {
	const trimmed = value.trim();
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function envProxy(): string | undefined {
	for (const key of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"]) {
		const value = process.env[key]?.trim();
		if (value) return normalizeProxy(value);
	}
	return undefined;
}

function windowsSystemProxy(): string | undefined {
	const result = spawnSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"], {
		encoding: "utf8",
		windowsHide: true,
		timeout: 3_000,
	});
	if (result.status !== 0 || typeof result.stdout !== "string") return undefined;
	const enabled = result.stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
	if (!enabled || Number.parseInt(enabled[1] ?? "0", 16) !== 1) return undefined;
	const server = result.stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1]?.trim();
	if (!server) return undefined;
	if (server.includes("=")) {
		const entries = new Map<string, string>();
		for (const part of server.split(";")) {
			const [key, ...rest] = part.split("=");
			if (key && rest.length > 0) entries.set(key.trim().toLowerCase(), rest.join("=").trim());
		}
		return entries.get("https") || entries.get("http");
	}
	return server;
}

function gsettings(key: string): string {
	const result = spawnSync("gsettings", ["get", "org.gnome.system.proxy", key], {
		encoding: "utf8",
		windowsHide: true,
		timeout: 2_000,
	});
	if (result.status !== 0 || typeof result.stdout !== "string") return "";
	return result.stdout.trim().replace(/^['"]|['"]$/g, "");
}

function gnomeSystemProxy(): string | undefined {
	if (process.platform !== "linux") return undefined;
	if (gsettings("mode") !== "manual") return undefined;
	for (const scheme of ["https", "http"]) {
		const host = gsettings(`${scheme}.host`);
		if (!host) continue;
		const port = gsettings(`${scheme}.port`) || (scheme === "https" ? "443" : "80");
		return normalizeProxy(`${host}:${port}`);
	}
	return undefined;
}

function macSystemProxy(): string | undefined {
	if (process.platform !== "darwin") return undefined;
	const result = spawnSync("scutil", ["--proxy"], { encoding: "utf8", timeout: 2_000 });
	if (result.status !== 0 || typeof result.stdout !== "string") return undefined;
	const text = result.stdout;
	for (const scheme of ["HTTPS", "HTTP"]) {
		const enabled = new RegExp(`${scheme}Enable\\s*:\\s*(\\d+)`).exec(text);
		if (enabled && enabled[1] !== "1") continue;
		const host = new RegExp(`${scheme}Proxy\\s*:\\s*(\\S+)`).exec(text)?.[1];
		if (!host) continue;
		const port = new RegExp(`${scheme}Port\\s*:\\s*(\\d+)`).exec(text)?.[1] ?? (scheme === "HTTPS" ? "443" : "80");
		return normalizeProxy(`${host}:${port}`);
	}
	return undefined;
}

let cachedSystem: { at: number; value: string | undefined } | undefined;

export function detectSystemProxy(): string | undefined {
	const env = envProxy();
	if (env) return env;
	if (cachedSystem && Date.now() - cachedSystem.at < 60_000) return cachedSystem.value;
	let value: string | undefined;
	if (process.platform === "win32") value = windowsSystemProxy();
	else if (process.platform === "darwin") value = macSystemProxy();
	else value = gnomeSystemProxy();
	value = value ? normalizeProxy(value) : undefined;
	cachedSystem = { at: Date.now(), value };
	return value;
}

export function resolveCollectorProxy(): string {
	return detectSystemProxy() ?? "";
}
