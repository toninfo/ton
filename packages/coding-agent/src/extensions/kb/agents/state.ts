import { getAgentStatePath } from "./config.ts";
import { readJsonFile, writeJsonAtomic } from "./io.ts";
import type { AgentSourceId, AgentStateFile } from "./types.ts";

export function emptyAgentState(): AgentStateFile {
	return { schema: 1, sessions: {}, offsets: {}, memoryFiles: [] };
}

export function loadAgentState(agentDir: string, id: AgentSourceId): AgentStateFile {
	const raw = readJsonFile<Partial<AgentStateFile>>(getAgentStatePath(agentDir, id));
	if (!raw || raw.schema !== 1) return emptyAgentState();
	return {
		schema: 1,
		sessions: raw.sessions && typeof raw.sessions === "object" ? raw.sessions : {},
		offsets: raw.offsets && typeof raw.offsets === "object" ? raw.offsets : {},
		memoryFiles: Array.isArray(raw.memoryFiles)
			? raw.memoryFiles.filter((x): x is string => typeof x === "string")
			: [],
	};
}

export function saveAgentState(agentDir: string, id: AgentSourceId, state: AgentStateFile): void {
	writeJsonAtomic(getAgentStatePath(agentDir, id), state);
}
