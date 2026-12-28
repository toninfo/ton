/** Unified per-invocation observability for every Assistant AgentSession call. */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { rotateFileIfLarge } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";

const MAX_ENTRIES = 1000;
const LOG_ROTATE_BYTES = 2 * 1024 * 1024;

export interface AgentCallUsage {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	total: number;
	cost: number;
}

export interface AgentCallEntry {
	schema: 1;
	at: string;
	task: string;
	kind: "chat" | "maintenance" | "task" | "support" | "agent";
	ok: boolean;
	duration_ms: number;
	model?: string;
	usage?: AgentCallUsage;
	tools?: string[];
	prompt_chars?: number;
	response_chars?: number;
	error?: string;
}

export function agentCallLogPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "agent-calls.jsonl");
}

export function appendAgentCallLog(agentDir: string, entry: Omit<AgentCallEntry, "schema">): void {
	try {
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		const clean: AgentCallEntry = {
			schema: 1,
			at: entry.at,
			task: entry.task.slice(0, 80),
			kind: entry.kind,
			ok: entry.ok,
			duration_ms: Math.max(0, Math.round(entry.duration_ms)),
			...(entry.model ? { model: entry.model } : {}),
			...(entry.usage ? { usage: entry.usage } : {}),
			...(entry.tools && entry.tools.length > 0 ? { tools: entry.tools.slice(-20) } : {}),
			...(entry.prompt_chars !== undefined ? { prompt_chars: Math.round(entry.prompt_chars) } : {}),
			...(entry.response_chars !== undefined ? { response_chars: Math.round(entry.response_chars) } : {}),
			...(entry.error ? { error: entry.error.slice(0, 400) } : {}),
		};
		const path = agentCallLogPath(agentDir);
		rotateFileIfLarge(path, LOG_ROTATE_BYTES);
		appendFileSync(path, `${JSON.stringify(clean)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch {
		// Observability must never break an agent call.
	}
}

export function readAgentCallLog(agentDir: string, limit = 30): AgentCallEntry[] {
	const path = agentCallLogPath(agentDir);
	if (!existsSync(path)) return [];
	let lines: string[];
	try {
		lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
	} catch {
		return [];
	}
	const entries: AgentCallEntry[] = [];
	for (const line of lines.slice(-Math.max(1, Math.min(limit, MAX_ENTRIES))).reverse()) {
		try {
			const raw = JSON.parse(line) as Partial<AgentCallEntry>;
			if (!raw || typeof raw !== "object" || typeof raw.at !== "string") continue;
			const usageRaw =
				raw.usage && typeof raw.usage === "object"
					? {
							input: Number(raw.usage.input) || 0,
							output: Number(raw.usage.output) || 0,
							...(Number(raw.usage.cacheRead) ? { cacheRead: Number(raw.usage.cacheRead) } : {}),
							...(Number(raw.usage.cacheWrite) ? { cacheWrite: Number(raw.usage.cacheWrite) } : {}),
							total: Number(raw.usage.total) || 0,
							cost: Number(raw.usage.cost) || 0,
						}
					: undefined;
			entries.push({
				schema: 1,
				at: raw.at,
				task: typeof raw.task === "string" ? raw.task : "agent",
				kind:
					raw.kind === "chat" || raw.kind === "maintenance" || raw.kind === "task" || raw.kind === "support"
						? raw.kind
						: "agent",
				ok: raw.ok === true,
				duration_ms: typeof raw.duration_ms === "number" ? raw.duration_ms : 0,
				...(typeof raw.model === "string" && raw.model ? { model: raw.model } : {}),
				...(usageRaw ? { usage: usageRaw } : {}),
				...(Array.isArray(raw.tools)
					? { tools: raw.tools.filter((name): name is string => typeof name === "string") }
					: {}),
				...(typeof raw.prompt_chars === "number" ? { prompt_chars: raw.prompt_chars } : {}),
				...(typeof raw.response_chars === "number" ? { response_chars: raw.response_chars } : {}),
				...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
			});
		} catch {
			// Ignore malformed log lines.
		}
	}
	return entries;
}
