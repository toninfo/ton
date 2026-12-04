import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCollectorConfigPath } from "./paths.ts";

export interface CollectorConfig {
	intervalSeconds: number;
	sync: boolean;
	ocr: boolean;
	judge: boolean;
	mirror: boolean;
	/** 每轮后台补缺失向量（有 embedding 配置时生效） */
	embed: boolean;
	/** 外网采集代理（HTTP CONNECT），如 http://127.0.0.1:7890；空=直连 */
	proxy: string;
	/** OCR 每轮最多处理张数；0 表示不限制（由 ocr.json 的 limitPerRun 决定） */
	ocrLimit: number;
	/** 本机暂停的来源；租约会在下一轮释放，不影响对端接管 */
	pausedSources: string[];
}

const DEFAULTS: CollectorConfig = {
	intervalSeconds: 60,
	sync: true,
	ocr: true,
	judge: false,
	mirror: false,
	embed: true,
	proxy: "",
	ocrLimit: 0,
	pausedSources: [],
};

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadCollectorConfig(agentDir: string): CollectorConfig {
	const path = getCollectorConfigPath(agentDir);
	if (!existsSync(path)) return { ...DEFAULTS };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isObject(raw)) return { ...DEFAULTS };
		const interval =
			typeof raw.intervalSeconds === "number" && raw.intervalSeconds >= 5
				? Math.floor(raw.intervalSeconds)
				: DEFAULTS.intervalSeconds;
		return {
			intervalSeconds: interval,
			sync: raw.sync !== false,
			ocr: raw.ocr !== false,
			judge: raw.judge === true,
			mirror: raw.mirror === true,
			embed: raw.embed !== false,
			proxy: typeof raw.proxy === "string" ? raw.proxy.trim() : DEFAULTS.proxy,
			ocrLimit: typeof raw.ocrLimit === "number" && raw.ocrLimit >= 0 ? Math.floor(raw.ocrLimit) : DEFAULTS.ocrLimit,
			pausedSources: Array.isArray(raw.pausedSources)
				? raw.pausedSources.filter((item): item is string => typeof item === "string")
				: [],
		};
	} catch {
		return { ...DEFAULTS };
	}
}

export function saveCollectorConfig(agentDir: string, config: CollectorConfig): void {
	const path = getCollectorConfigPath(agentDir);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
