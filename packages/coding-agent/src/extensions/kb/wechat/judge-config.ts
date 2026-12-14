import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveConfigValue } from "../../assistant/config-value.ts";
import { loadModels, resolveModelKey } from "../../assistant/models.ts";

/** ~/.ton/agent/kb/judge.json */
export interface WechatJudgeConfig {
	enabled: boolean;
	baseUrl: string;
	model: string;
	apiKeyEnv?: string;
	/** 600 权限文件里的 key；与 apiKeyEnv 二选一 */
	apiKeyFile?: string;
	timeoutSeconds: number;
	maxChars: number;
	limitPerRun: number;
	/** 索引重建/首次运行时，积压超过该值直接跳到最新，避免回灌历史消息。 */
	backlogLimit: number;
	/** 早于该天数的归档消息不再交给判官；0 表示不限制。 */
	maxAgeDays: number;
	/** 可选的本地背景文件（家庭/学号对照等），只用于判官判断相关性。 */
	contextFile?: string;
	/** Direct key for preset endpoints (DeepSeek); never written into the judge file. */
	apiKey?: string;
}

const DEFAULTS: WechatJudgeConfig = {
	enabled: false,
	baseUrl: "",
	model: "",
	timeoutSeconds: 60,
	maxChars: 900,
	limitPerRun: 20,
	backlogLimit: 50_000,
	maxAgeDays: 30,
};

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadJudgeConfig(agentDir: string): WechatJudgeConfig {
	const path = join(agentDir, "kb", "judge.json");
	if (!existsSync(path)) return { ...DEFAULTS };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isObject(raw)) return { ...DEFAULTS };
		const parsed = {
			enabled: raw.enabled === true,
			baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "",
			model: typeof raw.model === "string" ? raw.model.trim() : "",
			apiKeyEnv: typeof raw.apiKeyEnv === "string" && raw.apiKeyEnv.trim() ? raw.apiKeyEnv.trim() : undefined,
			apiKeyFile: typeof raw.apiKeyFile === "string" && raw.apiKeyFile.trim() ? raw.apiKeyFile.trim() : undefined,
			timeoutSeconds:
				typeof raw.timeoutSeconds === "number" && raw.timeoutSeconds > 0
					? raw.timeoutSeconds
					: DEFAULTS.timeoutSeconds,
			maxChars: typeof raw.maxChars === "number" && raw.maxChars > 0 ? raw.maxChars : DEFAULTS.maxChars,
			limitPerRun:
				typeof raw.limitPerRun === "number" && raw.limitPerRun > 0 ? raw.limitPerRun : DEFAULTS.limitPerRun,
			backlogLimit:
				typeof raw.backlogLimit === "number" && raw.backlogLimit >= 0 ? raw.backlogLimit : DEFAULTS.backlogLimit,
			maxAgeDays:
				typeof raw.maxAgeDays === "number" && raw.maxAgeDays >= 0
					? Math.floor(raw.maxAgeDays)
					: DEFAULTS.maxAgeDays,
			contextFile:
				typeof raw.contextFile === "string" && raw.contextFile.trim() ? raw.contextFile.trim() : undefined,
		};
		const models = loadModels(agentDir);
		const entry = models.textModels[models.judge];
		// judge.json's apiKeyEnv/apiKeyFile used to be discarded whenever a model entry existed, so
		// users could not override a broken model key. Resolve both sides and prefer the model's key.
		const userRef = parsed.apiKeyEnv
			? `env:${parsed.apiKeyEnv}`
			: parsed.apiKeyFile
				? `file:${parsed.apiKeyFile}`
				: undefined;
		const userKey = userRef ? resolveConfigValue(agentDir, userRef).value : undefined;
		const entryKey = entry ? resolveModelKey(agentDir, entry.apiKey) : undefined;
		const apiKey = entryKey ?? userKey;
		if (!entry) return { ...parsed, apiKey };
		if (entry.model === "deepseek-flash") {
			return {
				...parsed,
				baseUrl: "https://api.deepseek.com/v1",
				model: "deepseek-flash",
				apiKeyEnv: undefined,
				apiKeyFile: undefined,
				apiKey,
			};
		}
		return {
			...parsed,
			baseUrl: entry.baseUrl || parsed.baseUrl,
			model: entry.model || parsed.model,
			apiKeyEnv: undefined,
			apiKeyFile: undefined,
			apiKey,
		};
	} catch {
		return { ...DEFAULTS };
	}
}
