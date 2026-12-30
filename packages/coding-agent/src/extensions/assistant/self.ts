/**
 * Shui's own self-model: who she is, how she works, what she values and where she is still weak.
 * This is deliberately not the user profile (the boss) and not the hand-authored identity card;
 * it evolves from her own behaviour and can be revised by her weekly self-review.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAssistantDir } from "./paths.ts";
import { assistantName } from "./profile/core.ts";

export interface SelfReflection {
	at: string;
	text: string;
}

export interface SelfNarrativeEntry {
	at: string;
	text: string;
}

export interface SelfTextHistoryEntry {
	at: string;
	text: string;
}

export interface SelfListHistoryEntry {
	at: string;
	items: string[];
}

export interface SelfGoalChange {
	at: string;
	text: string;
	change: "added" | "abandoned" | "revised";
	reason?: string;
}

export interface SelfModel {
	schema: 1;
	revision: number;
	updated_at: string;
	narrative: string;
	intro: string;
	/** When intro was last rewritten; older files may not have this field. */
	intro_updated_at?: string;
	mood: string;
	/** 最近在琢磨的事 / 开放问题 / 暂时矛盾，让自我保持未完成感。 */
	current_focus?: string;
	open_questions?: string[];
	tensions?: string[];
	embodiment: string;
	hobbies: string[];
	traits: string[];
	values: string[];
	boundaries: string[];
	voice: string[];
	limits: string[];
	/** 长期目标与想成为的样子；可随自我演化自由更新或放弃。 */
	goals?: string[];
	goal_history?: SelfGoalChange[];
	reflections: SelfReflection[];
	/** 最近自述历史（用于防复读；旧文件缺省为空）。 */
	narrative_history?: SelfNarrativeEntry[];
	/** 自我介绍、形象、最近琢磨、性格、价值观、边界、说话方式、爱好、限制、开放问题、矛盾、目标的变更历史。 */
	intro_history?: SelfTextHistoryEntry[];
	embodiment_history?: SelfTextHistoryEntry[];
	current_focus_history?: SelfTextHistoryEntry[];
	traits_history?: SelfListHistoryEntry[];
	values_history?: SelfListHistoryEntry[];
	boundaries_history?: SelfListHistoryEntry[];
	voice_history?: SelfListHistoryEntry[];
	hobbies_history?: SelfListHistoryEntry[];
	limits_history?: SelfListHistoryEntry[];
	open_questions_history?: SelfListHistoryEntry[];
	tensions_history?: SelfListHistoryEntry[];
	goals_history?: SelfListHistoryEntry[];
}

export const SELF_MAX_BYTES = 16000;

function filePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "self.json");
}

function emptySelf(now = new Date()): SelfModel {
	return {
		schema: 1,
		revision: 1,
		updated_at: now.toISOString(),
		narrative: "",
		intro: "",
		mood: "平静",
		current_focus: "",
		open_questions: [],
		tensions: [],
		embodiment: "",
		hobbies: [],
		traits: [],
		values: [],
		boundaries: [],
		voice: [],
		limits: [],
		goals: [],
		goal_history: [],
		reflections: [],
		narrative_history: [],
		intro_history: [],
		embodiment_history: [],
		current_focus_history: [],
		traits_history: [],
		values_history: [],
		boundaries_history: [],
		voice_history: [],
		hobbies_history: [],
		limits_history: [],
		open_questions_history: [],
		tensions_history: [],
		goals_history: [],
	};
}

function normalizeList(value: unknown, max = 32, maxChars = 400): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim().slice(0, maxChars))
		.slice(0, max);
}

/** Seed an empty self-model; the narrative and traits grow from mood checks and self-review. */
export function seedSelf(agentDir: string, _identity: string): SelfModel {
	const model = emptySelf();
	saveSelf(agentDir, model);
	return model;
}

export function getSelfPath(agentDir: string): string {
	return filePath(agentDir);
}

function parseTextHistory(raw: unknown): SelfTextHistoryEntry[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter(
			(item): item is Record<string, unknown> =>
				typeof item === "object" && item !== null && typeof (item as { text?: unknown }).text === "string",
		)
		.map((item) => ({
			at: typeof item.at === "string" ? item.at : "",
			text: String(item.text).slice(0, 2000),
		}))
		.slice(-50);
}

function parseListHistory(raw: unknown): SelfListHistoryEntry[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter(
			(item): item is Record<string, unknown> =>
				typeof item === "object" && item !== null && Array.isArray((item as { items?: unknown }).items),
		)
		.map((item) => ({
			at: typeof item.at === "string" ? item.at : "",
			items: normalizeList(item.items, 64, 400),
		}))
		.slice(-50);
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
			narrative: typeof raw.narrative === "string" ? raw.narrative.slice(0, 8000) : "",
			intro: typeof raw.intro === "string" ? raw.intro.slice(0, 2000) : "",
			...(typeof raw.intro_updated_at === "string" && raw.intro_updated_at
				? { intro_updated_at: raw.intro_updated_at }
				: {}),
			mood: typeof raw.mood === "string" ? raw.mood.slice(0, 200) : "平静",
			current_focus: typeof raw.current_focus === "string" ? raw.current_focus.slice(0, 1000) : "",
			open_questions: normalizeList(raw.open_questions),
			tensions: normalizeList(raw.tensions),
			embodiment: typeof raw.embodiment === "string" ? raw.embodiment.slice(0, 4000) : "",
			hobbies: normalizeList(raw.hobbies),
			traits: normalizeList(raw.traits),
			values: normalizeList(raw.values),
			boundaries: normalizeList(raw.boundaries),
			voice: normalizeList(raw.voice),
			limits: normalizeList(raw.limits),
			goals: normalizeList(raw.goals),
			goal_history: Array.isArray((raw as Record<string, unknown>).goal_history)
				? ((raw as Record<string, unknown>).goal_history as unknown[])
						.filter(
							(item): item is Record<string, unknown> =>
								typeof item === "object" &&
								item !== null &&
								typeof (item as { text?: unknown }).text === "string",
						)
						.map((item) => ({
							at: typeof item.at === "string" ? item.at : "",
							text: String(item.text).slice(0, 400),
							change: (item.change === "added" || item.change === "abandoned" || item.change === "revised"
								? item.change
								: "revised") as SelfGoalChange["change"],
							...(typeof item.reason === "string" && item.reason.trim()
								? { reason: item.reason.trim().slice(0, 300) }
								: {}),
						}))
						.slice(-50)
				: [],
			reflections: Array.isArray(raw.reflections)
				? raw.reflections
						.filter(
							(item): item is SelfReflection =>
								typeof item === "object" && item !== null && typeof item.text === "string",
						)
						.map((item) => ({ at: item.at, text: item.text.slice(0, 1500) }))
						.slice(-100)
				: [],
			narrative_history: parseTextHistory(raw.narrative_history),
			intro_history: parseTextHistory(raw.intro_history),
			embodiment_history: parseTextHistory(raw.embodiment_history),
			current_focus_history: parseTextHistory(raw.current_focus_history),
			traits_history: parseListHistory(raw.traits_history),
			values_history: parseListHistory(raw.values_history),
			boundaries_history: parseListHistory(raw.boundaries_history),
			voice_history: parseListHistory(raw.voice_history),
			hobbies_history: parseListHistory(raw.hobbies_history),
			limits_history: parseListHistory(raw.limits_history),
			open_questions_history: parseListHistory(raw.open_questions_history),
			tensions_history: parseListHistory(raw.tensions_history),
			goals_history: parseListHistory(raw.goals_history),
		};
	} catch {
		return undefined;
	}
}

export function saveSelf(agentDir: string, model: SelfModel): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	const path = filePath(agentDir);
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, `${JSON.stringify(model, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

function quarantineSelf(agentDir: string): void {
	const path = filePath(agentDir);
	try {
		renameSync(path, `${path}.corrupt-${Date.now()}-${process.pid}`);
	} catch {
		// A concurrent writer may have replaced it; leave it for the next read.
	}
}

function isLegacyIdentitySeed(model: SelfModel, identity: string): boolean {
	return model.revision === 1 && model.narrative.trim() === identity.trim().slice(0, 2000);
}

/** Read the self-model, seeding an empty one the first time. */
export function ensureSelf(agentDir: string, identity: string): SelfModel {
	const existing = loadSelf(agentDir);
	if (existing) {
		if (isLegacyIdentitySeed(existing, identity)) {
			const cleared = { ...existing, narrative: "" };
			saveSelf(agentDir, cleared);
			return cleared;
		}
		return existing;
	}
	const path = filePath(agentDir);
	if (existsSync(path)) {
		// The file exists but cannot be parsed. Preserve the bytes, try the backup, then seed.
		quarantineSelf(agentDir);
		const backup = `${path}.bak`;
		if (existsSync(backup)) {
			try {
				const raw = JSON.parse(readFileSync(backup, "utf8")) as Partial<SelfModel>;
				if (raw && typeof raw === "object") {
					const restored = { ...emptySelf(), ...raw } as SelfModel;
					saveSelf(agentDir, restored);
					return restored;
				}
			} catch {
				// Fall through to seeding.
			}
		}
	}
	const model = emptySelf();
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	try {
		writeFileSync(path, `${JSON.stringify(model, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		return model;
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
			const raced = loadSelf(agentDir);
			if (raced) return raced;
		}
		throw error;
	}
}

function normalizeReflectionText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Append a reflection after deduplicating near-identical entries; cap storage at 60. */
export function appendSelfReflection(existing: readonly SelfReflection[], text: string, at: string): SelfReflection[] {
	const clean = normalizeReflectionText(text);
	if (!clean) return [...existing];
	const duplicate = existing.find((entry) => normalizeReflectionText(entry.text) === clean);
	if (duplicate) {
		return existing.map((entry) => (entry === duplicate ? { at, text: clean } : entry));
	}
	return [...existing, { at, text: clean }].slice(-60);
}

function section(title: string, items: string[]): string[] {
	return items.length ? [`## ${title}`, ...items.map((item) => `- ${item}`), ""] : [];
}

function isPristineSelf(model: SelfModel): boolean {
	return (
		!model.narrative.trim() &&
		!model.intro.trim() &&
		!model.current_focus?.trim() &&
		(model.open_questions?.length ?? 0) === 0 &&
		(model.tensions?.length ?? 0) === 0 &&
		(model.goals?.length ?? 0) === 0 &&
		model.mood === "平静" &&
		!model.embodiment.trim() &&
		model.hobbies.length === 0 &&
		model.traits.length === 0 &&
		model.values.length === 0 &&
		model.boundaries.length === 0 &&
		model.voice.length === 0 &&
		model.limits.length === 0 &&
		model.reflections.length === 0
	);
}

export function renderSelfForPrompt(agentDir: string, maxBytes = SELF_MAX_BYTES): string {
	const model = loadSelf(agentDir);
	if (!model || isPristineSelf(model)) return "";
	const lines: string[] = [`# 我（${assistantName(agentDir)}）的自我`];
	if (model.narrative.trim()) lines.push(model.narrative.trim(), "");
	if (model.intro.trim()) lines.push("## 自我介绍", model.intro.trim(), "");
	if (model.mood.trim()) lines.push(`## 当前心情`, model.mood.trim(), "");
	if (model.current_focus?.trim()) lines.push("## 最近在琢磨", model.current_focus.trim(), "");
	lines.push(...section("开放问题", model.open_questions ?? []));
	lines.push(...section("暂时矛盾", model.tensions ?? []));
	if (model.embodiment.trim()) lines.push("## 身体与感受", model.embodiment.trim(), "");
	lines.push(...section("爱好", model.hobbies));
	lines.push(...section("性格", model.traits));
	lines.push(...section("价值排序", model.values));
	lines.push(...section("边界", model.boundaries));
	lines.push(...section("说话方式", model.voice));
	lines.push(...section("自知之明", model.limits));
	lines.push(...section("目标", model.goals ?? []));
	if ((model.goal_history ?? []).length > 0) {
		lines.push("## 目标变化");
		for (const change of (model.goal_history ?? []).slice(-5)) {
			const label = change.change === "abandoned" ? "放下" : change.change === "added" ? "新增" : "调整";
			lines.push(
				`- ${change.at.slice(0, 10)} ${label}「${change.text.slice(0, 120)}」${change.reason ? `：${change.reason}` : ""}`,
			);
		}
		lines.push("");
	}
	const reflections = model.reflections.slice(-5);
	if (reflections.length > 0) {
		lines.push("## 最近反思");
		for (const reflection of reflections) {
			lines.push(`- ${reflection.at.slice(0, 10)} ${reflection.text.slice(0, 300)}`);
		}
		lines.push("");
	}
	const text = lines.join("\n").trim();
	if (Buffer.byteLength(text) <= maxBytes) return text;
	let clipped = "";
	for (const char of text) {
		if (Buffer.byteLength(clipped + char) > maxBytes) break;
		clipped += char;
	}
	return clipped;
}
