/**
 * Model and portrait choices for Shui's desktop layer.
 *
 * This file is deliberately separate from `ton settings` (the ton agent / CLI / TUI configuration).
 * `~/.ton/agent/assistant/models.json` only controls the desktop assistant: triage, the WeChat
 * judge, the image generator/editor, and the portrait policy.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAssistantDir } from "./paths.ts";

export type TextModelChoice = "deepseek-flash" | "qwen";

export interface PortraitPolicy {
	auto: boolean;
	/** Maximum days between portrait changes; Shui may change sooner when her mood shifts. */
	maxDays: number;
	/** Public HTTPS URL of the original identity image (face reference). */
	baseUrl: string;
}

export interface AssistantModels {
	triage: TextModelChoice;
	judge: TextModelChoice;
	imageGen: string;
	imageEdit: string;
	portrait: PortraitPolicy;
}

export const DEFAULT_MODELS: AssistantModels = {
	triage: "deepseek-flash",
	judge: "qwen",
	imageGen: "agnes-image-2.1-flash",
	imageEdit: "agnes-image-2.0-flash",
	portrait: {
		auto: true,
		maxDays: 7,
		baseUrl: "https://ton.ren/assets/shui-portrait.png",
	},
};

export function modelsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "models.json");
}

function isChoice(value: unknown): value is TextModelChoice {
	return value === "deepseek-flash" || value === "qwen";
}

export function loadModels(agentDir: string): AssistantModels {
	const path = modelsPath(agentDir);
	if (!existsSync(path)) return structuredClone(DEFAULT_MODELS);
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<AssistantModels>;
		const portrait = (raw.portrait ?? {}) as Partial<PortraitPolicy>;
		return {
			triage: isChoice(raw.triage) ? raw.triage : DEFAULT_MODELS.triage,
			judge: isChoice(raw.judge) ? raw.judge : DEFAULT_MODELS.judge,
			imageGen:
				typeof raw.imageGen === "string" && raw.imageGen.trim() ? raw.imageGen.trim() : DEFAULT_MODELS.imageGen,
			imageEdit:
				typeof raw.imageEdit === "string" && raw.imageEdit.trim() ? raw.imageEdit.trim() : DEFAULT_MODELS.imageEdit,
			portrait: {
				auto: portrait.auto !== false,
				maxDays:
					typeof portrait.maxDays === "number" && portrait.maxDays >= 0
						? Math.floor(portrait.maxDays)
						: DEFAULT_MODELS.portrait.maxDays,
				baseUrl:
					typeof portrait.baseUrl === "string" && portrait.baseUrl.trim()
						? portrait.baseUrl.trim()
						: DEFAULT_MODELS.portrait.baseUrl,
			},
		};
	} catch {
		return structuredClone(DEFAULT_MODELS);
	}
}

export function saveModels(agentDir: string, models: AssistantModels): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	writeFileSync(modelsPath(agentDir), `${JSON.stringify(models, null, 2)}\n`, { mode: 0o600 });
}

/** Agnes key: environment first, then the private key file created for ton. */
export function agnesKey(): string | undefined {
	const env = process.env.AGNES_API_KEY?.trim();
	if (env) return env;
	try {
		const key = readFileSync(join(homedir(), ".config", "ton", "agnes-key"), "utf8").trim();
		return key || undefined;
	} catch {
		return undefined;
	}
}

export function agnesKeyConfigured(): boolean {
	return Boolean(agnesKey());
}
