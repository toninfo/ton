import { existsSync, readFileSync } from "node:fs";
import { getCollectorConfigPath } from "./paths.ts";

export interface CollectorConfig {
	intervalSeconds: number;
	sync: boolean;
	ocr: boolean;
	judge: boolean;
	mirror: boolean;
	/** OCR 每轮最多处理张数；0 表示不限制（由 ocr.json 的 limitPerRun 决定） */
	ocrLimit: number;
}

const DEFAULTS: CollectorConfig = {
	intervalSeconds: 60,
	sync: true,
	ocr: true,
	judge: false,
	mirror: false,
	ocrLimit: 0,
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
			ocrLimit: typeof raw.ocrLimit === "number" && raw.ocrLimit >= 0 ? Math.floor(raw.ocrLimit) : DEFAULTS.ocrLimit,
		};
	} catch {
		return { ...DEFAULTS };
	}
}
