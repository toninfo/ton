import { existsSync } from "node:fs";
import { join } from "node:path";
import { getKbDir } from "../paths.ts";
import { readJsonFile, writeJsonAtomic } from "./io.ts";
import { AGENT_SOURCE_IDS, type AgentSourceId, type AgentSourceOptions, type AgentsConfig } from "./types.ts";

export function getAgentsConfigPath(agentDir: string): string {
	return join(getKbDir(agentDir), "agents.json");
}

/** 运行状态目录（配置、增量 offset、recent 索引），不参与 KB 索引。 */
export function getAgentStateDir(agentDir: string): string {
	return join(getKbDir(agentDir), "agents");
}

export function getAgentStatePath(agentDir: string, id: AgentSourceId): string {
	return join(getAgentStateDir(agentDir), `state-${id}.json`);
}

export function getAgentRecentPath(agentDir: string, id: AgentSourceId): string {
	return join(getAgentStateDir(agentDir), `recent-${id}.json`);
}

function isAgentSourceId(value: string): value is AgentSourceId {
	return (AGENT_SOURCE_IDS as readonly string[]).includes(value);
}

function cleanOptions(raw: unknown): AgentSourceOptions | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const value = raw as Record<string, unknown>;
	const out: AgentSourceOptions = {};
	if (typeof value.home === "string" && value.home.trim()) out.home = value.home.trim();
	if (typeof value.configDir === "string" && value.configDir.trim()) out.configDir = value.configDir.trim();
	if (typeof value.maxSessions === "number" && Number.isFinite(value.maxSessions) && value.maxSessions > 0) {
		out.maxSessions = Math.min(2000, Math.floor(value.maxSessions));
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function loadAgentsConfig(agentDir: string): AgentsConfig {
	const raw = readJsonFile<Record<string, unknown>>(getAgentsConfigPath(agentDir));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const config: AgentsConfig = {};
	if (raw.enabled && typeof raw.enabled === "object" && !Array.isArray(raw.enabled)) {
		const enabled: Partial<Record<AgentSourceId, boolean>> = {};
		for (const id of AGENT_SOURCE_IDS) {
			const value = (raw.enabled as Record<string, unknown>)[id];
			if (typeof value === "boolean") enabled[id] = value;
		}
		if (Object.keys(enabled).length > 0) config.enabled = enabled;
	}
	if (raw.sources && typeof raw.sources === "object" && !Array.isArray(raw.sources)) {
		const sources: Partial<Record<AgentSourceId, AgentSourceOptions>> = {};
		for (const id of AGENT_SOURCE_IDS) {
			const options = cleanOptions((raw.sources as Record<string, unknown>)[id]);
			if (options) sources[id] = options;
		}
		if (Object.keys(sources).length > 0) config.sources = sources;
	}
	return config;
}

export function saveAgentsConfig(agentDir: string, config: AgentsConfig): void {
	const payload: AgentsConfig = {
		enabled: {},
	};
	for (const id of AGENT_SOURCE_IDS) {
		if (typeof config.enabled?.[id] === "boolean") payload.enabled![id] = config.enabled[id];
		const options = cleanOptions(config.sources?.[id]);
		if (options) {
			payload.sources ??= {};
			payload.sources[id] = options;
		}
	}
	writeJsonAtomic(getAgentsConfigPath(agentDir), payload);
}

export function patchAgentsConfig(agentDir: string, patch: AgentsConfig): AgentsConfig {
	const current = loadAgentsConfig(agentDir);
	const next: AgentsConfig = {
		enabled: { ...(current.enabled ?? {}) },
		sources: { ...(current.sources ?? {}) },
	};
	if (patch.enabled) {
		for (const [key, value] of Object.entries(patch.enabled)) {
			if (!isAgentSourceId(key) || typeof value !== "boolean") continue;
			next.enabled![key] = value;
		}
	}
	if (patch.sources) {
		for (const [key, value] of Object.entries(patch.sources)) {
			if (!isAgentSourceId(key)) continue;
			const options = cleanOptions(value);
			if (options) next.sources![key] = { ...(next.sources![key] ?? {}), ...options };
		}
	}
	saveAgentsConfig(agentDir, next);
	return loadAgentsConfig(agentDir);
}

export function isAgentSourceEnabled(config: AgentsConfig, id: AgentSourceId): boolean {
	return config.enabled?.[id] === true;
}

export function enabledAgentSources(config: AgentsConfig): AgentSourceId[] {
	return AGENT_SOURCE_IDS.filter((id) => isAgentSourceEnabled(config, id));
}

export function agentConfigExists(agentDir: string): boolean {
	return existsSync(getAgentsConfigPath(agentDir));
}
