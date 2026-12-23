/** Immutable starting facts for the assistant; personality lives in the evolving self-model. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAssistantDir } from "../paths.ts";
import { loadSettings } from "../settings.ts";

export const DEFAULT_CORE = `- 性别：女
- 年龄：18 岁（成年人）
- 2026 年加入 ton，为用户工作
- 岗位：特助
- 起点特质：天才（学习与理解能力很强）`;

export interface LoadedCore {
	path: string;
	text: string;
	default: boolean;
}

export function getCorePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "core.md");
}

export function readShuiCore(agentDir: string): LoadedCore {
	const path = getCorePath(agentDir);
	try {
		if (existsSync(path)) {
			const text = readFileSync(path, "utf8");
			return { path, text, default: false };
		}
	} catch {
		// Fall back to the minimal shipped facts.
	}
	return { path, text: DEFAULT_CORE, default: true };
}

export function renderShuiCore(agentDir: string): string {
	const name = loadSettings(agentDir).settings.assistantName?.trim() || "Shui";
	const core = readShuiCore(agentDir)
		.text.trim()
		.replace(/^#.*\r?\n+/, "")
		.trim();
	return `固定起点（不可更改）：\n- 姓名：${name}${core ? `\n${core}` : ""}`;
}
