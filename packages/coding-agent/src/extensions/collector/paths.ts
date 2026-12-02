import { join } from "node:path";

export function getCollectorDir(agentDir: string): string {
	return join(agentDir, "collector");
}

export function getCollectorConfigPath(agentDir: string): string {
	return join(getCollectorDir(agentDir), "config.json");
}

export function getCollectorStatusPath(agentDir: string): string {
	return join(getCollectorDir(agentDir), "status.json");
}

export function getCollectorLogPath(agentDir: string): string {
	return join(getCollectorDir(agentDir), "daemon.log");
}
