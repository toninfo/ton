/**
 * Assistant HTTP helper. On Windows, Node's fetch ignores the system proxy (Clash/Mihomo is
 * configured in Internet Settings, not in HTTP_PROXY), so requests to some hosts time out with
 * "fetch failed". Read the Windows system proxy once and route through undici's ProxyAgent;
 * explicit proxy env vars still win.
 */

import { spawnSync } from "node:child_process";
import { ProxyAgent, fetch as undiciFetch } from "undici";

function windowsSystemProxy(): string | undefined {
	if (process.platform !== "win32") return undefined;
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

function normalizeProxy(value: string): string {
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
}

let cachedProxy: string | null | undefined;
let proxyAgent: ProxyAgent | undefined;
let proxyAgentUrl = "";

export function assistantProxyFor(url: string): string | undefined {
	const env = process.env;
	const keys = url.startsWith("https:")
		? ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
		: ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
	for (const key of keys) {
		const value = env[key]?.trim();
		if (value) return normalizeProxy(value);
	}
	if (cachedProxy === undefined) cachedProxy = windowsSystemProxy() ?? null;
	return cachedProxy ? normalizeProxy(cachedProxy) : undefined;
}

export async function assistantFetch(url: string, init?: RequestInit): Promise<Response> {
	const proxy = assistantProxyFor(url);
	if (!proxy) return fetch(url, init);
	if (!proxyAgent || proxyAgentUrl !== proxy) {
		const old = proxyAgent;
		proxyAgent = new ProxyAgent(proxy);
		proxyAgentUrl = proxy;
		if (old) void old.close().catch(() => {});
	}
	const response = await undiciFetch(url, {
		...(init as Parameters<typeof undiciFetch>[1]),
		dispatcher: proxyAgent,
	});
	return response as unknown as Response;
}
