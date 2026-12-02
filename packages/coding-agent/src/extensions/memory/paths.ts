import { join } from "node:path";

/** 记忆子系统数据目录：agentDir/memory/ */
export function getMemoryDir(agentDir: string): string {
	return join(agentDir, "memory");
}

export function getMemoryConfigPath(agentDir: string): string {
	return join(getMemoryDir(agentDir), "config.json");
}

/** 未配置 GitHub 仓库时的本地存储根。 */
export function getMemoryLocalDir(agentDir: string): string {
	return join(getMemoryDir(agentDir), "local");
}

/** 配置了 GitHub 仓库时的本地 clone 目录。 */
export function getMemoryRepoDir(agentDir: string): string {
	return join(getMemoryDir(agentDir), "repo");
}
