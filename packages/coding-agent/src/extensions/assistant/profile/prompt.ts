import { renderSelfForPrompt } from "../self.ts";
import { readPrefs } from "../settings.ts";
import { renderShuiCore } from "./core.ts";
import { readIdentity } from "./identity.ts";
import { loadProfile } from "./store.ts";
import { PROFILE_SECTION_TITLES, type Profile, type ProfileSection, SUMMARY_MAX } from "./types.ts";

export const IDENTITY_PROMPT_MAX_BYTES = 12000;
export const PROFILE_PROMPT_MAX_BYTES = 4096;

/** Sections that matter when judging whether to interrupt the user. */
const TRIAGE_ORDER: ProfileSection[] = [
	"reminders",
	"work",
	"projects",
	"communication",
	"preferences",
	"people",
	"rhythm",
	"basics",
	"personality",
	"changes",
];

function clipBytes(text: string, max: number): string {
	if (Buffer.byteLength(text) <= max) return text;
	let result = "";
	for (const char of text) {
		if (Buffer.byteLength(result + char) > max) break;
		result += char;
	}
	return result;
}

export function renderProfileForPrompt(
	profile: Profile,
	maxBytes = PROFILE_PROMPT_MAX_BYTES,
	sections?: readonly ProfileSection[],
	options: { skipSummary?: boolean; skipHeader?: boolean } = {},
): string {
	const lines: string[] = options.skipHeader
		? []
		: ["用户画像（关于用户的事实，不是你的性格；可能过时，以现场事实为准）。"];
	if (!options.skipSummary && profile.summary.trim()) lines.push(profile.summary.trim().slice(0, SUMMARY_MAX), "");
	const pushSection = (section: ProfileSection): void => {
		const items = profile.sections[section].filter((item) => item.pinned || item.confidence >= 0.35);
		if (items.length === 0) return;
		const header = `${PROFILE_SECTION_TITLES[section]}：`;
		const candidate = [
			header,
			...items.map((item) => `- ${item.text}${item.confidence < 0.5 && !item.pinned ? "（待确认）" : ""}`),
		];
		const next = [...lines, ...candidate, ""];
		if (Buffer.byteLength(next.join("\n")) > maxBytes) {
			// Add as many items as still fit; stop the whole rendering when nothing fits.
			for (const line of candidate) {
				const trial = [...lines, line];
				if (Buffer.byteLength(trial.join("\n")) > maxBytes) return;
				lines.push(line);
			}
			lines.push("");
			return;
		}
		lines.push(...candidate, "");
	};
	const wanted = sections ? new Set(sections) : null;
	// Reminders first: they steer triage and should survive truncation.
	if (!wanted || wanted.has("reminders")) pushSection("reminders");
	for (const section of TRIAGE_ORDER) {
		if (section === "reminders") continue;
		if (wanted && !wanted.has(section)) continue;
		pushSection(section);
	}
	let text = lines.join("\n").trim();
	if (Buffer.byteLength(text) > maxBytes) text = clipBytes(text, maxBytes);
	return text;
}

export interface ShuiContext {
	identity: string;
	profile: string;
	identityPath: string;
	/** `profile` when a generated profile was used, `prefs` for the legacy fallback. */
	profileSource: "profile" | "prefs" | "none";
}

/** Fixed starting facts + background file + evolving self-model. */
export function renderShuiPersona(agentDir: string, maxBytes = IDENTITY_PROMPT_MAX_BYTES): string {
	const core = renderShuiCore(agentDir);
	const identity = readIdentity(agentDir).text.trim();
	const self = renderSelfForPrompt(agentDir, Math.max(1000, maxBytes - 1024)).trim();
	return clipBytes([core, identity, self].filter(Boolean).join("\n\n"), maxBytes);
}

/** Read the persona once per prompt build; every read is fail-open. */
export function readShuiContext(
	agentDir: string,
	options: {
		maxProfileBytes?: number;
		sections?: readonly ProfileSection[];
		skipSummary?: boolean;
		skipHeader?: boolean;
		/** Return an empty profile when no generated profile exists instead of falling back to prefs. */
		profileOnly?: boolean;
	} = {},
): ShuiContext {
	const identity = readIdentity(agentDir);
	const identityText = renderShuiPersona(agentDir);
	const loaded = loadProfile(agentDir).profile;
	const maxProfileBytes = options.maxProfileBytes ?? PROFILE_PROMPT_MAX_BYTES;
	if (loaded && Object.values(loaded.sections).some((items) => items.length > 0)) {
		return {
			identity: identityText,
			profile: renderProfileForPrompt(loaded, maxProfileBytes, options.sections, {
				...(options.skipSummary ? { skipSummary: true } : {}),
				...(options.skipHeader ? { skipHeader: true } : {}),
			}),
			identityPath: identity.path,
			profileSource: "profile",
		};
	}
	const prefs = options.profileOnly ? "" : readPrefs(agentDir).trim();
	if (prefs) {
		return {
			identity: identityText,
			profile: `用户偏好（旧版，尚未生成画像）：\n${clipBytes(prefs, maxProfileBytes)}`,
			identityPath: identity.path,
			profileSource: "prefs",
		};
	}
	return { identity: identityText, profile: "", identityPath: identity.path, profileSource: "none" };
}

/** Triage's preference block: generated reminders, else the legacy prefs.md. */
export function readProfilePromptOrPrefs(agentDir: string, maxBytes = PROFILE_PROMPT_MAX_BYTES): string {
	return readShuiContext(agentDir, { maxProfileBytes: maxBytes }).profile;
}

export function shuiSystem(base: string, identity: string): string {
	return identity.trim() ? `${base}\n\n你的设定：\n${identity.trim()}` : base;
}
