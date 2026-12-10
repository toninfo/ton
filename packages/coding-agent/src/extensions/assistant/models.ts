/**
 * Model and portrait choices for Shui's desktop layer.
 *
 * This file is deliberately separate from `ton settings` (the ton agent / CLI / TUI configuration).
 * `~/.ton/agent/assistant/models.json` controls the desktop assistant: text/image model catalog,
 * feature assignment, and the portrait policy.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAssistantDir } from "./paths.ts";

export type TextModelRuntime = "ton" | "openai";

export interface TextModelEntry {
	label: string;
	/** OpenAI-compatible base URL; empty means "use the judge.json Qwen endpoint". */
	baseUrl: string;
	model: string;
	runtime: TextModelRuntime;
	/** Literal key, or `env:NAME`, `file:/path`, `auth:deepseek`. */
	apiKey?: string;
}

export interface ImageModelEntry {
	label: string;
	provider: "agnes";
	/** OpenAI-compatible image API base URL. */
	baseUrl: string;
	/** Literal key, or `env:NAME`, `file:/path`. */
	apiKey?: string;
}

export interface PortraitPolicy {
	auto: boolean;
	/** Maximum days between portrait changes; Shui may change sooner when her mood shifts. */
	maxDays: number;
}

export interface AssistantModels {
	triage: string;
	judge: string;
	imageGen: string;
	imageEdit: string;
	textModels: Record<string, TextModelEntry>;
	imageModels: Record<string, ImageModelEntry>;
	portrait: PortraitPolicy;
}

const DEFAULT_TEXT_MODELS: Record<string, TextModelEntry> = {
	"deepseek-flash": {
		label: "DeepSeek Flash",
		baseUrl: "https://api.deepseek.com/v1",
		model: "deepseek-flash",
		runtime: "ton",
		apiKey: "auth:deepseek",
	},
	qwen: {
		label: "Qwen（本地）",
		baseUrl: "",
		model: "text-proofread",
		runtime: "openai",
		apiKey: "file:~/.config/ton/qwen-key",
	},
};

const DEFAULT_IMAGE_MODELS: Record<string, ImageModelEntry> = {
	"agnes-image-2.1-flash": {
		label: "Agnes 生图",
		provider: "agnes",
		baseUrl: "https://apihub.agnes-ai.com/v1",
		apiKey: "file:~/.config/ton/agnes-key",
	},
	"agnes-image-2.0-flash": {
		label: "Agnes 编图",
		provider: "agnes",
		baseUrl: "https://apihub.agnes-ai.com/v1",
		apiKey: "file:~/.config/ton/agnes-key",
	},
};

export const DEFAULT_MODELS: AssistantModels = {
	triage: "deepseek-flash",
	judge: "qwen",
	imageGen: "agnes-image-2.1-flash",
	imageEdit: "agnes-image-2.0-flash",
	textModels: DEFAULT_TEXT_MODELS,
	imageModels: DEFAULT_IMAGE_MODELS,
	portrait: {
		auto: true,
		/** Fallback refresh at least once a day; mood changes can trigger sooner. */
		maxDays: 1,
	},
};

export function modelsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "models.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRuntime(value: unknown): value is TextModelRuntime {
	return value === "ton" || value === "openai";
}

function parseTextModel(value: unknown): TextModelEntry | undefined {
	if (!isRecord(value)) return undefined;
	const label = typeof value.label === "string" ? value.label.trim() : "";
	const baseUrl = typeof value.baseUrl === "string" ? value.baseUrl.trim() : "";
	const model = typeof value.model === "string" ? value.model.trim() : "";
	if (!label || !model) return undefined;
	return {
		label,
		baseUrl,
		model,
		runtime: isRuntime(value.runtime) ? value.runtime : "openai",
		apiKey: typeof value.apiKey === "string" && value.apiKey.trim() ? value.apiKey.trim() : undefined,
	};
}

function parseImageModel(value: unknown): ImageModelEntry | undefined {
	if (!isRecord(value)) return undefined;
	const label = typeof value.label === "string" ? value.label.trim() : "";
	if (!label) return undefined;
	return {
		label,
		provider: "agnes",
		baseUrl: typeof value.baseUrl === "string" ? value.baseUrl.trim() : "",
		apiKey: typeof value.apiKey === "string" && value.apiKey.trim() ? value.apiKey.trim() : undefined,
	};
}

function fillQwenBaseUrl(agentDir: string, textModels: Record<string, TextModelEntry>): void {
	if (!textModels.qwen || textModels.qwen.baseUrl) return;
	try {
		const judge = JSON.parse(readFileSync(join(agentDir, "kb", "judge.json"), "utf8")) as { baseUrl?: string };
		if (typeof judge.baseUrl === "string" && judge.baseUrl.trim()) {
			textModels.qwen = { ...textModels.qwen, baseUrl: judge.baseUrl.trim() };
		}
	} catch {
		// Keep the entry empty when the judge config is unavailable.
	}
}

export function loadModels(agentDir: string): AssistantModels {
	const path = modelsPath(agentDir);
	if (!existsSync(path)) {
		const models = structuredClone(DEFAULT_MODELS);
		fillQwenBaseUrl(agentDir, models.textModels);
		return models;
	}
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const textModels: Record<string, TextModelEntry> = { ...DEFAULT_TEXT_MODELS };
		if (isRecord(raw.textModels)) {
			for (const [id, value] of Object.entries(raw.textModels)) {
				const entry = parseTextModel(value);
				if (entry) {
					if (!entry.baseUrl && DEFAULT_TEXT_MODELS[id]?.baseUrl) entry.baseUrl = DEFAULT_TEXT_MODELS[id].baseUrl;
					textModels[id] = entry;
				}
			}
		}
		fillQwenBaseUrl(agentDir, textModels);
		const imageModels: Record<string, ImageModelEntry> = { ...DEFAULT_IMAGE_MODELS };
		if (isRecord(raw.imageModels)) {
			for (const [id, value] of Object.entries(raw.imageModels)) {
				const entry = parseImageModel(value);
				if (entry) {
					if (!entry.baseUrl)
						entry.baseUrl = DEFAULT_IMAGE_MODELS[id]?.baseUrl ?? "https://apihub.agnes-ai.com/v1";
					imageModels[id] = entry;
				}
			}
		}
		const pick = (value: unknown, catalog: Record<string, unknown>, fallback: string): string =>
			typeof value === "string" && value in catalog ? value : fallback;
		const portrait = isRecord(raw.portrait) ? raw.portrait : {};
		return {
			triage: pick(raw.triage, textModels, "deepseek-flash"),
			judge: pick(raw.judge, textModels, "qwen"),
			imageGen: pick(raw.imageGen, imageModels, "agnes-image-2.1-flash"),
			imageEdit: pick(raw.imageEdit, imageModels, "agnes-image-2.0-flash"),
			textModels,
			imageModels,
			portrait: {
				auto: portrait.auto !== false,
				maxDays:
					typeof portrait.maxDays === "number" && portrait.maxDays >= 0
						? Math.floor(portrait.maxDays)
						: DEFAULT_MODELS.portrait.maxDays,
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

function expandHome(path: string): string {
	return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** Resolve an entry key reference; literal values are returned as-is. */
export function resolveModelKey(agentDir: string, ref: string | undefined): string | undefined {
	if (!ref) return undefined;
	if (ref.startsWith("env:")) return process.env[ref.slice(4)]?.trim() || undefined;
	if (ref.startsWith("file:")) {
		try {
			return readFileSync(expandHome(ref.slice(5)), "utf8").trim() || undefined;
		} catch {
			return undefined;
		}
	}
	if (ref === "auth:deepseek") {
		try {
			const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as {
				deepseek?: { key?: string };
			};
			return auth.deepseek?.key;
		} catch {
			return undefined;
		}
	}
	return ref;
}

export function textModel(agentDir: string, id: string): TextModelEntry {
	const models = loadModels(agentDir);
	return models.textModels[id] ?? models.textModels[DEFAULT_MODELS.triage] ?? DEFAULT_TEXT_MODELS["deepseek-flash"];
}

export function imageModel(agentDir: string, id: string): ImageModelEntry {
	const models = loadModels(agentDir);
	return (
		models.imageModels[id] ??
		models.imageModels[DEFAULT_MODELS.imageEdit] ??
		DEFAULT_IMAGE_MODELS["agnes-image-2.0-flash"]
	);
}

export function agnesKey(agentDir: string, modelId?: string): string | undefined {
	const models = loadModels(agentDir);
	const entry = models.imageModels[modelId ?? models.imageEdit] ?? models.imageModels[DEFAULT_MODELS.imageEdit];
	return (
		resolveModelKey(agentDir, entry?.apiKey) ??
		process.env.AGNES_API_KEY?.trim() ??
		resolveModelKey(agentDir, "file:~/.config/ton/agnes-key")
	);
}

export function agnesKeyConfigured(agentDir: string): boolean {
	return Boolean(agnesKey(agentDir));
}
