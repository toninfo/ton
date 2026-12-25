/**
 * LAN address selection for local services (assistant MCP, mobile gateway).
 * A fixed address can be configured in assistant/lan.json (or TON_LAN_IP); otherwise the first
 * private IPv4 interface is used.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { getAssistantDir } from "./paths.ts";
import { isRecord, str } from "./util.ts";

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

function defaultAgentDir(agentDir?: string): string {
	return agentDir?.trim() || process.env.TON_CODING_AGENT_DIR?.trim() || join(homedir(), ".ton", "agent");
}

/** Preferred externally reachable host from env or assistant/lan.json. */
export function configuredLanHost(agentDir?: string): string | undefined {
	const envHost = process.env.TON_LAN_IP?.trim();
	if (envHost) return envHost;
	const path = join(getAssistantDir(defaultAgentDir(agentDir)), "lan.json");
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const host = isRecord(raw) ? str(raw.host).trim() : "";
		return host || undefined;
	} catch {
		return undefined;
	}
}

function detectedLanAddresses(): string[] {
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

/** Configured fixed host (if any), otherwise detected private LAN IPv4 addresses. */
export function lanAddresses(agentDir?: string): string[] {
	const configured = configuredLanHost(agentDir);
	return configured ? [configured] : detectedLanAddresses();
}
