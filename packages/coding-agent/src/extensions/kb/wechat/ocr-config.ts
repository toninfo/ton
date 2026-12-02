import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** ~/.ton/agent/kb/ocr.json */
export interface WechatOcrConfig {
	enabled: boolean;
	baseUrl: string;
	tier: string;
	mode: string;
	timeoutSeconds: number;
	retries: number;
	maxTextChars: number;
	maxImageBytes: number;
	limitPerRun: number;
}

const DEFAULTS: WechatOcrConfig = {
	enabled: false,
	baseUrl: "",
	tier: "standard",
	mode: "ocr",
	timeoutSeconds: 60,
	retries: 1,
	maxTextChars: 4000,
	maxImageBytes: 20 * 1024 * 1024,
	limitPerRun: 5,
};

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadOcrConfig(agentDir: string): WechatOcrConfig {
	const path = join(agentDir, "kb", "ocr.json");
	if (!existsSync(path)) return { ...DEFAULTS };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isObject(raw)) return { ...DEFAULTS };
		return {
			enabled: raw.enabled === true,
			baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "",
			tier: typeof raw.tier === "string" && raw.tier.trim() ? raw.tier.trim() : DEFAULTS.tier,
			mode: typeof raw.mode === "string" && raw.mode.trim() ? raw.mode.trim() : DEFAULTS.mode,
			timeoutSeconds:
				typeof raw.timeoutSeconds === "number" && raw.timeoutSeconds > 0
					? raw.timeoutSeconds
					: DEFAULTS.timeoutSeconds,
			retries: typeof raw.retries === "number" && raw.retries >= 0 ? raw.retries : DEFAULTS.retries,
			maxTextChars:
				typeof raw.maxTextChars === "number" && raw.maxTextChars > 0 ? raw.maxTextChars : DEFAULTS.maxTextChars,
			maxImageBytes:
				typeof raw.maxImageBytes === "number" && raw.maxImageBytes > 0 ? raw.maxImageBytes : DEFAULTS.maxImageBytes,
			limitPerRun:
				typeof raw.limitPerRun === "number" && raw.limitPerRun > 0 ? raw.limitPerRun : DEFAULTS.limitPerRun,
		};
	} catch {
		return { ...DEFAULTS };
	}
}
