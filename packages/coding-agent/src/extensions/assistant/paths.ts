import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** Runtime directory: agentDir/assistant/ (settings.json, prefs.md, state.db). */
export function getAssistantDir(agentDir: string): string {
	return join(agentDir, "assistant");
}

export function ensureAssistantDir(agentDir: string): string {
	const dir = getAssistantDir(agentDir);
	mkdirSync(dir, { recursive: true });
	return dir;
}

export function getSettingsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "settings.json");
}

export function getPrefsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "prefs.md");
}

export function getStateDbPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "state.db");
}

/** Shui's user-authored persona (background, personality, tone, boundaries). */
export function getIdentityPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "identity.md");
}

export function getProfileDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "profile");
}

export function getProfileJsonPath(agentDir: string): string {
	return join(getProfileDir(agentDir), "profile.json");
}

export function getProfileMarkdownPath(agentDir: string): string {
	return join(getProfileDir(agentDir), "profile.md");
}

export function getProfileStatePath(agentDir: string): string {
	return join(getProfileDir(agentDir), "state.json");
}

export function getProfileHistoryDir(agentDir: string): string {
	return join(getProfileDir(agentDir), "history");
}

export function getProfileLogPath(agentDir: string): string {
	return join(getProfileDir(agentDir), "analyze.log");
}
