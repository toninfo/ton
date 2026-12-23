import { existsSync, readFileSync } from "node:fs";
import { isValidHhmm } from "../time.ts";
import { CODING_AGENT_ORDER } from "./agents.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { ensureAssistantDir, getPrefsPath, getSettingsPath } from "./paths.ts";
import { DEFAULT_ASSISTANT_NAME } from "./profile/names.ts";
import type { AssistantSettings } from "./types.ts";

/** prefs.md goes into the triage system prompt; longer text is cut. */
export const PREFS_MAX_BYTES = 2048;

export function defaultSettings(): AssistantSettings {
	return {
		enabled: true,
		tickMinutes: 15,
		quietHours: { start: "23:00", end: "07:30" },
		dailyCap: 200,
		minGapMinutes: 15,
		cooldownHours: 24,
		snoozeHours: 2,
		muteDays: 3,
		maxCardsPerWindow: 3,
		expireDays: 7,
		triageModel: "deepseek-flash",
		assistantName: DEFAULT_ASSISTANT_NAME,
		ownerName: "",
		maxCandidates: 30,
		maxProbeMs: 20_000,
		maxTriageMs: 45_000,
		zentao: { taskDueHours: 48, bugNewHours: 24 },
		knowledge: { collectorSyncMinutes: 15 },
		repoRoots: [],
		workspaces: [],
		skillRoots: [],
		identity: { ownedRepos: [] },
		autoPush: "ci",
		agentBeatTimeoutMinutes: 15,
		autoBubble: true,
		terminal: "",
		codingAgent: "auto",
		autoHandle: true,
		agentTimeoutHours: 2,
		desktop: { idleMinutes: 10, suppressFullscreen: true, suppressLocked: true },
		logWatch: { enabled: true, paths: ["~/.ton/agent/ton-desktop.log"] },
		awayNotify: { enabled: false, command: "", minUrgency: "P1" },
		/** `provider/model` → daily token cap; absent uses the built-in default, 0 means unlimited. */
		usageLimits: {},
		dailyCostLimit: 0,
		profile: {
			enabled: false,
			dailyHour: 4,
			model: "",
			maxTokens: 3500,
			analysisTimeoutMs: 300_000,
			dailyEvidenceChars: 24_000,
			fullEvidenceChars: 80_000,
			maxCallsPerRun: 30,
			maxOpsPerRun: 60,
			maxItemsPerSection: 16,
			historyLimit: 10,
			decayDays: 45,
			minConfidence: 0.5,
		},
		review: {
			enabled: false,
			hour: 9,
			maxItems: 20,
			timeoutSeconds: 180,
			autoClose: true,
		},
	};
}

function sanitizeProfile(profile: AssistantSettings["profile"], errors: string[]): void {
	if (!Number.isInteger(profile.dailyHour) || profile.dailyHour < 0 || profile.dailyHour > 23) {
		errors.push("profile.dailyHour: expected an integer 0-23");
		profile.dailyHour = defaultSettings().profile.dailyHour;
	}
	for (const key of [
		"maxTokens",
		"analysisTimeoutMs",
		"dailyEvidenceChars",
		"fullEvidenceChars",
		"maxCallsPerRun",
		"maxOpsPerRun",
		"maxItemsPerSection",
		"historyLimit",
		"decayDays",
	] as const) {
		if (!Number.isSafeInteger(profile[key]) || profile[key] <= 0) {
			errors.push(`profile.${key}: expected a positive integer`);
			profile[key] = defaultSettings().profile[key];
		}
	}
	if (!Number.isFinite(profile.minConfidence) || profile.minConfidence < 0 || profile.minConfidence > 1) {
		errors.push("profile.minConfidence: expected 0-1");
		profile.minConfidence = defaultSettings().profile.minConfidence;
	}
	if (typeof profile.model !== "string") {
		errors.push("profile.model: expected a string");
		profile.model = "";
	}
}

/**
 * Keep non-negative safe integers; the settings page sends the whole record on save. `0` is kept
 * as an explicit unlimited override of a built-in default.
 */
function sanitizeUsageLimits(value: unknown, errors: string[]): AssistantSettings["usageLimits"] {
	const limits: AssistantSettings["usageLimits"] = {};
	if (value === undefined) return limits;
	if (!isRecord(value)) {
		errors.push("usageLimits: expected an object");
		return limits;
	}
	for (const [rawKey, rawValue] of Object.entries(value)) {
		const key = rawKey.trim();
		if (!key) {
			errors.push("usageLimits: empty model key");
			continue;
		}
		if (typeof rawValue !== "number" || !Number.isSafeInteger(rawValue) || rawValue < 0) {
			errors.push(`usageLimits.${key}: expected a non-negative integer`);
			continue;
		}
		limits[key] = rawValue;
	}
	return limits;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep-merge known keys of `patch` onto `base`; values of the wrong type are reported and skipped. */
function mergeInto(base: Record<string, unknown>, patch: Record<string, unknown>, path: string, errors: string[]) {
	for (const [key, value] of Object.entries(patch)) {
		if (!(key in base)) continue;
		const current = base[key];
		const where = path ? `${path}.${key}` : key;
		if (isRecord(current)) {
			if (isRecord(value)) mergeInto(current, value, where, errors);
			else errors.push(`${where}: expected an object`);
		} else if (Array.isArray(current)) {
			if (!Array.isArray(value)) {
				errors.push(`${where}: expected an array`);
			} else if (key === "workspaces") {
				// Validated after the merge: entries are objects, not strings.
				base[key] = value;
			} else if (value.every((entry) => typeof entry === "string")) {
				base[key] = value;
			} else {
				errors.push(`${where}: expected an array of strings`);
			}
		} else if (typeof current === typeof value) {
			base[key] = value;
		} else {
			errors.push(`${where}: expected ${typeof current}`);
		}
	}
}

export interface LoadedSettings {
	settings: AssistantSettings;
	path: string;
	errors: string[];
	created: boolean;
}

function sanitizeWorkspaces(value: unknown, errors: string[]): AssistantSettings["workspaces"] {
	if (!Array.isArray(value)) {
		errors.push("workspaces: expected an array");
		return [];
	}
	const workspaces: AssistantSettings["workspaces"] = [];
	value.forEach((entry, index) => {
		if (!isRecord(entry) || typeof entry.path !== "string" || !entry.path.trim()) {
			errors.push(`workspaces[${index}]: expected { path, remotes?, keywords?, name? }`);
			return;
		}
		const strings = (field: string): string[] =>
			Array.isArray(entry[field]) ? entry[field].filter((item): item is string => typeof item === "string") : [];
		workspaces.push({
			path: entry.path.trim(),
			name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined,
			remotes: strings("remotes"),
			keywords: strings("keywords"),
		});
	});
	return workspaces;
}

/** Load settings.json, writing the defaults on first use. Invalid fields keep their defaults. */
export function loadSettings(agentDir: string): LoadedSettings {
	ensureAssistantDir(agentDir);
	const path = getSettingsPath(agentDir);
	const settings = defaultSettings();
	const errors: string[] = [];
	if (!existsSync(path)) {
		atomicWriteFile(path, `${JSON.stringify(settings, null, 2)}\n`);
		return { settings, path, errors, created: true };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(parsed)) throw new Error(`${path}: expected a JSON object`);
	// mergeInto only fills keys already present in the defaults, so the usage-limit record keys
	// must come from the raw file instead of the generic merge path.
	const rawUsageLimits = parsed.usageLimits;
	delete parsed.usageLimits;
	mergeInto(settings as unknown as Record<string, unknown>, parsed, "", errors);
	for (const key of ["start", "end"] as const) {
		if (!isValidHhmm(settings.quietHours[key])) {
			errors.push(`quietHours.${key}: expected HH:mm`);
			settings.quietHours[key] = defaultSettings().quietHours[key];
		}
	}
	settings.workspaces = sanitizeWorkspaces(settings.workspaces, errors);
	settings.usageLimits = sanitizeUsageLimits(rawUsageLimits, errors);
	if (
		typeof settings.dailyCostLimit !== "number" ||
		!Number.isFinite(settings.dailyCostLimit) ||
		settings.dailyCostLimit < 0
	) {
		errors.push("dailyCostLimit: expected a non-negative number");
		settings.dailyCostLimit = 0;
	}
	sanitizeProfile(settings.profile, errors);
	if (!Number.isInteger(settings.review.hour) || settings.review.hour < 0 || settings.review.hour > 23) {
		errors.push("review.hour: expected an integer 0-23");
		settings.review.hour = 9;
	}
	if (!Number.isInteger(settings.review.maxItems) || settings.review.maxItems < 1 || settings.review.maxItems > 100) {
		errors.push("review.maxItems: expected an integer 1-100");
		settings.review.maxItems = 20;
	}
	if (
		!Number.isInteger(settings.review.timeoutSeconds) ||
		settings.review.timeoutSeconds < 30 ||
		settings.review.timeoutSeconds > 900
	) {
		errors.push("review.timeoutSeconds: expected an integer 30-900");
		settings.review.timeoutSeconds = 180;
	}
	settings.assistantName =
		String(settings.assistantName ?? "")
			.trim()
			.slice(0, 40) || DEFAULT_ASSISTANT_NAME;
	settings.ownerName = String(settings.ownerName ?? "")
		.trim()
		.slice(0, 40);
	if (!["ci", "all", "off"].includes(settings.autoPush)) {
		errors.push("autoPush: expected ci, all or off");
		settings.autoPush = "ci";
	}
	const agentChoices = new Set<string>(["auto", ...CODING_AGENT_ORDER]);
	if (!agentChoices.has(String(settings.codingAgent))) {
		errors.push("codingAgent: expected auto, claude, codex, ton, opencode or cursor");
		settings.codingAgent = "auto";
	}
	return { settings, path, errors, created: false };
}

/** Deep-merge plain objects; arrays and scalars replace the previous value. */
function mergeRaw(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
	const merged = { ...base };
	for (const [key, value] of Object.entries(patch)) {
		merged[key] = isRecord(merged[key]) && isRecord(value) ? mergeRaw(merged[key], value) : value;
	}
	return merged;
}

/** Patch settings.json in place (keeps unknown keys the user added). */
export function updateSettings(agentDir: string, patch: Record<string, unknown>): AssistantSettings {
	const { path } = loadSettings(agentDir);
	const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	atomicWriteFile(path, `${JSON.stringify(mergeRaw(parsed, patch), null, 2)}\n`);
	return loadSettings(agentDir).settings;
}

/**
 * Replace the whole `usageLimits` record. The generic patch path deep-merges objects, which would
 * make removing a cap impossible; the settings page sends the complete set of rows on every save.
 */
export function writeUsageLimits(agentDir: string, limits: Record<string, number>): AssistantSettings {
	const { path } = loadSettings(agentDir);
	const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	parsed.usageLimits = sanitizeUsageLimits(limits, []);
	atomicWriteFile(path, `${JSON.stringify(parsed, null, 2)}\n`);
	return loadSettings(agentDir).settings;
}

export function readPrefs(agentDir: string): string {
	const path = getPrefsPath(agentDir);
	if (!existsSync(path)) return "";
	const text = readFileSync(path, "utf8");
	const bytes = Buffer.from(text, "utf8");
	return bytes.length <= PREFS_MAX_BYTES ? text : bytes.subarray(0, PREFS_MAX_BYTES).toString("utf8");
}

export function writePrefs(agentDir: string, text: string): void {
	ensureAssistantDir(agentDir);
	atomicWriteFile(getPrefsPath(agentDir), text.endsWith("\n") || text === "" ? text : `${text}\n`);
}

/** Append one bullet to prefs.md unless the same line is already there. */
export function appendPref(agentDir: string, line: string): boolean {
	const clean = line.replace(/\s+/g, " ").trim();
	if (!clean) return false;
	const current = existsSync(getPrefsPath(agentDir)) ? readFileSync(getPrefsPath(agentDir), "utf8") : "";
	const bullet = `- ${clean}`;
	if (current.split("\n").some((existing) => existing.trim() === bullet)) return false;
	const prefix = current === "" || current.endsWith("\n") ? current : `${current}\n`;
	writePrefs(agentDir, `${prefix}${bullet}\n`);
	return true;
}
