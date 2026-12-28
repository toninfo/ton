/** Immutable starting facts for the assistant; personality lives in the evolving self-model. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
	birthYear: string;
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
	const birthYearRaw = coreField(text, "出生年");
	const birthYear = birthYearRaw.match(/\d{4}/)?.[0] || "";
	const fallbackAge = coreField(text, "年龄") || "18 岁";
	const derivedAge = birthYear ? String(Math.max(0, new Date().getFullYear() - Number(birthYear))) : "";
	const ageText = derivedAge ? `${derivedAge} 岁` : fallbackAge;
	const ageNumber = ageText.match(/\d+/)?.[0] || "18";
	const role = coreField(text, "岗位") || "特助";
	return { name: assistantName(agentDir), gender, ageText, ageNumber, birthYear, role };
}

export const DEFAULT_CORE = `- 性别：女
- 出生年：2008 年
- 年龄：18 岁（成年人，2026 年）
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
	const facts = shuiCoreFacts(agentDir);
	let core = readShuiCore(agentDir)
		.text.trim()
		.replace(/^#.*\r?\n+/, "")
		.trim();
	if (facts.birthYear) {
		const ageLine = `- 年龄：${facts.ageText}（成年人；按 ${facts.birthYear} 年出生自然增长）`;
		core = /^[-*]?\s*年龄\s*[：:]/m.test(core)
			? core.replace(/^[-*]?\s*年龄\s*[：:].*$/m, ageLine)
			: core
				? `${core}\n${ageLine}`
				: ageLine;
	}
	return `固定身份与起点（这些事实不可更改；其它自我设定可自由演化）：\n- 姓名：${facts.name}${core ? `\n${core}` : ""}`;
}
