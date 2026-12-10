/**
 * Shui's own self-model: who she is, how she works, what she values and where she is still weak.
 * This is deliberately not the user profile (the boss) and not the hand-authored identity card;
 * it evolves from her own behaviour and can be revised by her weekly self-review.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAssistantDir } from "./paths.ts";

export interface SelfReflection {
	at: string;
	text: string;
}

export interface SelfModel {
	schema: 1;
	revision: number;
	updated_at: string;
	narrative: string;
	mood: string;
	embodiment: string;
	traits: string[];
	values: string[];
	boundaries: string[];
	voice: string[];
	limits: string[];
	reflections: SelfReflection[];
}

export const SELF_MAX_BYTES = 4096;

function filePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "self.json");
}

function emptySelf(now = new Date()): SelfModel {
	return {
		schema: 1,
		revision: 1,
		updated_at: now.toISOString(),
		narrative: "",
		mood: "平静",
		embodiment: "",
		traits: [],
		values: [],
		boundaries: [],
		voice: [],
		limits: [],
		reflections: [],
	};
}

function normalizeList(value: unknown, max = 12, maxChars = 160): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim().slice(0, maxChars))
		.slice(0, max);
}

/** Seed a minimal self from the hand-authored identity; the review fills it in later. */
export function seedSelf(agentDir: string, identity: string): SelfModel {
	const model = emptySelf();
	model.narrative = identity.trim().slice(0, 2000);
	saveSelf(agentDir, model);
	return model;
}

export function getSelfPath(agentDir: string): string {
	return filePath(agentDir);
}

export function loadSelf(agentDir: string): SelfModel | undefined {
	const path = filePath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<SelfModel>;
		return {
			schema: 1,
			revision: typeof raw.revision === "number" ? raw.revision : 1,
			updated_at: typeof raw.updated_at === "string" ? raw.updated_at : new Date().toISOString(),
			narrative: typeof raw.narrative === "string" ? raw.narrative.slice(0, 2000) : "",
			mood: typeof raw.mood === "string" ? raw.mood.slice(0, 80) : "平静",
			embodiment: typeof raw.embodiment === "string" ? raw.embodiment.slice(0, 1000) : "",
			traits: normalizeList(raw.traits),
			values: normalizeList(raw.values),
			boundaries: normalizeList(raw.boundaries),
			voice: normalizeList(raw.voice),
			limits: normalizeList(raw.limits),
			reflections: Array.isArray(raw.reflections)
				? raw.reflections
						.filter(
							(item): item is SelfReflection =>
								typeof item === "object" && item !== null && typeof item.text === "string",
						)
						.map((item) => ({ at: item.at, text: item.text.slice(0, 500) }))
						.slice(-50)
				: [],
		};
	} catch {
		return undefined;
	}
}

export function saveSelf(agentDir: string, model: SelfModel): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	writeFileSync(filePath(agentDir), `${JSON.stringify(model, null, 2)}\n`, { mode: 0o600 });
}

/** Read the self-model, seeding from identity the first time. */
export function ensureSelf(agentDir: string, identity: string): SelfModel {
	return loadSelf(agentDir) ?? seedSelf(agentDir, identity);
}

function section(title: string, items: string[]): string[] {
	return items.length ? [`## ${title}`, ...items.map((item) => `- ${item}`), ""] : [];
}

export function renderSelfForPrompt(agentDir: string, maxBytes = SELF_MAX_BYTES): string {
	const model = loadSelf(agentDir);
	if (!model) return "";
	const lines: string[] = ["# 我（Shui）的自我"];
	if (model.narrative.trim()) lines.push(model.narrative.trim(), "");
	if (model.mood.trim()) lines.push(`## 当前心情`, model.mood.trim(), "");
	if (model.embodiment.trim()) lines.push("## 身体与感受", model.embodiment.trim(), "");
	lines.push(...section("性格", model.traits));
	lines.push(...section("价值排序", model.values));
	lines.push(...section("边界", model.boundaries));
	lines.push(...section("说话方式", model.voice));
	lines.push(...section("自知之明", model.limits));
	const text = lines.join("\n").trim();
	if (Buffer.byteLength(text) <= maxBytes) return text;
	let clipped = "";
	for (const char of text) {
		if (Buffer.byteLength(clipped + char) > maxBytes) break;
		clipped += char;
	}
	return clipped;
}
