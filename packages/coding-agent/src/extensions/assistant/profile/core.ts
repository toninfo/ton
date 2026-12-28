/** Immutable starting facts for the assistant; personality lives in the evolving self-model. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../fs-atomic.ts";
import { getAssistantDir } from "../paths.ts";
import { loadSettings } from "../settings.ts";
import { DEFAULT_ASSISTANT_NAME } from "./names.ts";

export { DEFAULT_ASSISTANT_NAME };

export function assistantName(agentDir: string): string {
	return loadSettings(agentDir).settings.assistantName?.trim() || DEFAULT_ASSISTANT_NAME;
}

export interface ShuiCoreFacts {
	name: string;
	gender: string;
	ageText: string;
	ageNumber: string;
	role: string;
}

function coreField(text: string, label: string): string {
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim().replace(/^[-*]\s*/, "");
		const match = line.match(new RegExp(`^${label}\\s*[：:]\\s*(.+)$`));
		if (match?.[1]) return match[1].trim();
	}
	return "";
}

/** Parse the few basic facts used by prompts and UI without duplicating core.md. */
export function shuiCoreFacts(agentDir: string): ShuiCoreFacts {
	const text = readShuiCore(agentDir).text;
	const gender = coreField(text, "性别") || "女";
	const ageText = coreField(text, "年龄") || "18 岁";
	const ageNumber = ageText.match(/\d+/)?.[0] || "18";
	const role = coreField(text, "岗位") || "特助";
	return { name: assistantName(agentDir), gender, ageText, ageNumber, role };
}

export const CORE_MAX_BYTES = 12000;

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

export function writeShuiCore(agentDir: string, text: string): { path: string; bytes: number } {
	const body = text.trim();
	const bytes = Buffer.byteLength(body);
	if (bytes > CORE_MAX_BYTES) throw new Error(`core 设定超过 ${CORE_MAX_BYTES} 字节`);
	const path = getCorePath(agentDir);
	atomicWriteFile(path, body ? `${body}\n` : "");
	return { path, bytes };
}

export function renderShuiCore(agentDir: string): string {
	const name = assistantName(agentDir);
	const core = readShuiCore(agentDir)
		.text.trim()
		.replace(/^#.*\r?\n+/, "")
		.trim();
	return `起点与身份设定（可随自我演化自由改写，不是上限）：\n- 姓名：${name}${core ? `\n${core}` : ""}`;
}
