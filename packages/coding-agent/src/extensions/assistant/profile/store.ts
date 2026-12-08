import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ulid } from "../../time.ts";
import {
	getProfileDir,
	getProfileHistoryDir,
	getProfileJsonPath,
	getProfileMarkdownPath,
	getProfileStatePath,
} from "../paths.ts";
import {
	PROFILE_JSON_MAX_BYTES,
	PROFILE_SECTION_TITLES,
	PROFILE_SECTIONS,
	type Profile,
	type ProfileHistoryEntry,
	type ProfileItem,
	type ProfileSection,
	type ProfileState,
} from "./types.ts";

function ensureProfileDir(agentDir: string): void {
	mkdirSync(getProfileDir(agentDir), { recursive: true, mode: 0o700 });
	mkdirSync(getProfileHistoryDir(agentDir), { recursive: true, mode: 0o700 });
}

function emptySections(): Record<ProfileSection, ProfileItem[]> {
	const sections = {} as Record<ProfileSection, ProfileItem[]>;
	for (const section of PROFILE_SECTIONS) sections[section] = [];
	return sections;
}

export function emptyProfile(now: Date, model = ""): Profile {
	return {
		schema: 1,
		revision: 0,
		generated_at: now.toISOString(),
		mode: "seed",
		model,
		summary: "",
		sections: emptySections(),
		reminder_meta: { seeded_from_prefs: false, derived_at: null },
		stats: {
			ops: { add: 0, update: 0, remove: 0 },
			evidence_chars: 0,
			model_calls: 0,
			duration_ms: 0,
			truncated: [],
		},
	};
}

export function countItems(profile: Profile): number {
	return PROFILE_SECTIONS.reduce((sum, section) => sum + profile.sections[section].length, 0);
}

function asSections(value: unknown): Record<ProfileSection, ProfileItem[]> {
	const sections = emptySections();
	if (typeof value !== "object" || value === null) return sections;
	for (const section of PROFILE_SECTIONS) {
		const raw = (value as Record<string, unknown>)[section];
		if (!Array.isArray(raw)) continue;
		for (const entry of raw) {
			if (typeof entry !== "object" || entry === null) continue;
			const record = entry as Record<string, unknown>;
			if (typeof record.text !== "string" || typeof record.id !== "string") continue;
			sections[section].push({
				id: record.id,
				text: record.text,
				confidence: typeof record.confidence === "number" ? record.confidence : 0.5,
				source: typeof record.source === "string" ? (record.source as ProfileItem["source"]) : "manual",
				evidence: Array.isArray(record.evidence)
					? (record.evidence.filter(
							(item): item is ProfileItem["evidence"][number] =>
								typeof item === "object" &&
								item !== null &&
								typeof (item as { ref?: unknown }).ref === "string",
						) as ProfileItem["evidence"])
					: [],
				first_seen: typeof record.first_seen === "string" ? record.first_seen : "",
				last_seen: typeof record.last_seen === "string" ? record.last_seen : "",
				hits: typeof record.hits === "number" ? record.hits : 1,
				pinned: record.pinned === true,
			});
		}
	}
	return sections;
}

export interface LoadProfileResult {
	profile?: Profile;
	/** Set when a malformed file was moved aside. */
	corruptPath?: string;
}

/** Tolerant read: a bad file is moved aside, never thrown at a tick. */
export function loadProfile(agentDir: string): LoadProfileResult {
	const path = getProfileJsonPath(agentDir);
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		if (typeof raw !== "object" || raw === null) throw new Error("not an object");
		const profile: Profile = {
			schema: 1,
			revision: typeof raw.revision === "number" ? raw.revision : 0,
			generated_at: typeof raw.generated_at === "string" ? raw.generated_at : new Date().toISOString(),
			mode: (typeof raw.mode === "string" ? raw.mode : "seed") as Profile["mode"],
			model: typeof raw.model === "string" ? raw.model : "",
			summary: typeof raw.summary === "string" ? raw.summary : "",
			sections: asSections(raw.sections),
			reminder_meta:
				typeof raw.reminder_meta === "object" && raw.reminder_meta !== null
					? {
							seeded_from_prefs:
								(raw.reminder_meta as { seeded_from_prefs?: unknown }).seeded_from_prefs === true,
							derived_at:
								typeof (raw.reminder_meta as { derived_at?: unknown }).derived_at === "string"
									? ((raw.reminder_meta as { derived_at: string }).derived_at ?? null)
									: null,
						}
					: { seeded_from_prefs: false, derived_at: null },
			stats:
				typeof raw.stats === "object" && raw.stats !== null
					? (raw.stats as Profile["stats"])
					: emptyProfile(new Date()).stats,
		};
		return { profile };
	} catch {
		const corruptPath = join(getProfileDir(agentDir), `profile.corrupt-${Date.now()}.json`);
		try {
			mkdirSync(getProfileDir(agentDir), { recursive: true, mode: 0o700 });
			renameSync(path, corruptPath);
		} catch {
			// If it cannot be moved, the next save still overwrites it.
		}
		return { corruptPath };
	}
}

export function renderProfileMarkdown(profile: Profile): string {
	const lines = [
		"# 用户画像",
		"",
		`> 自动生成于 ${profile.generated_at} · 第 ${profile.revision} 版 · ${profile.mode}`,
		"",
	];
	if (profile.summary.trim()) lines.push(profile.summary.trim(), "");
	for (const section of PROFILE_SECTIONS) {
		const items = profile.sections[section];
		if (items.length === 0) continue;
		lines.push(`## ${PROFILE_SECTION_TITLES[section]}`, "");
		for (const item of items) lines.push(`- ${item.text}${item.confidence < 0.5 ? "（待确认）" : ""}`);
		lines.push("");
	}
	if (lines.length <= 4) lines.push("还没有足够的观察。", "");
	return lines.join("\n");
}

function atomicWrite(path: string, content: string): void {
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, content, { mode: 0o600 });
	chmodSync(temp, 0o600);
	renameSync(temp, path);
}

function snapshotPath(agentDir: string, at: Date): string {
	const stamp = at
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "Z");
	return join(getProfileHistoryDir(agentDir), `${stamp}-${ulid()}.json`);
}

function writeSnapshot(agentDir: string, profile: Profile, mode: Profile["mode"]): ProfileHistoryEntry | undefined {
	if (!profile.revision) return undefined;
	const at = new Date();
	const path = snapshotPath(agentDir, at);
	const id = path.slice(path.lastIndexOf("-") + 1, -5);
	const snapshot = {
		schema: 1,
		id,
		at: at.toISOString(),
		mode,
		revision: profile.revision,
		items: countItems(profile),
		summary: profile.summary.slice(0, 120),
		profile,
	};
	atomicWrite(path, `${JSON.stringify(snapshot)}\n`);
	return {
		id,
		at: snapshot.at,
		mode,
		revision: profile.revision,
		items: snapshot.items,
		summary: snapshot.summary,
		path,
	};
}

function pruneHistory(agentDir: string, keep: number): void {
	const files = readdirSync(getProfileHistoryDir(agentDir))
		.filter((name) => name.endsWith(".json"))
		.sort();
	for (const name of files.slice(0, Math.max(0, files.length - keep))) {
		try {
			unlinkSync(join(getProfileHistoryDir(agentDir), name));
		} catch {
			// Best effort.
		}
	}
}

export interface SaveProfileOptions {
	historyLimit: number;
	/** Snapshot the existing file before replacing it (default true). */
	snapshot?: boolean;
}

export function saveProfile(agentDir: string, profile: Profile, options: SaveProfileOptions): void {
	ensureProfileDir(agentDir);
	const existing = loadProfile(agentDir).profile;
	if (options.snapshot !== false && existing && existing.revision > 0) writeSnapshot(agentDir, existing, profile.mode);
	const json = `${JSON.stringify(profile, null, 2)}\n`;
	if (Buffer.byteLength(json) > PROFILE_JSON_MAX_BYTES) throw new Error("profile.json exceeds 256KB");
	atomicWrite(getProfileJsonPath(agentDir), json);
	atomicWrite(getProfileMarkdownPath(agentDir), renderProfileMarkdown(profile));
	pruneHistory(agentDir, options.historyLimit);
}

export function listHistory(agentDir: string, limit = 20): ProfileHistoryEntry[] {
	const dir = getProfileHistoryDir(agentDir);
	if (!existsSync(dir)) return [];
	const entries: ProfileHistoryEntry[] = [];
	for (const name of readdirSync(dir)
		.filter((item) => item.endsWith(".json"))
		.sort()
		.reverse()) {
		if (entries.length >= limit) break;
		const path = join(dir, name);
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
			if (typeof raw.id !== "string" || typeof raw.profile !== "object" || raw.profile === null) continue;
			entries.push({
				id: raw.id,
				at: typeof raw.at === "string" ? raw.at : "",
				mode: (typeof raw.mode === "string" ? raw.mode : "seed") as ProfileHistoryEntry["mode"],
				revision: typeof raw.revision === "number" ? raw.revision : 0,
				items: typeof raw.items === "number" ? raw.items : 0,
				summary: typeof raw.summary === "string" ? raw.summary : "",
				path,
			});
		} catch {
			// Skip unreadable snapshots.
		}
	}
	return entries;
}

export function readHistoryProfile(
	agentDir: string,
	idOrPrefix: string,
): { profile: Profile; entry: ProfileHistoryEntry } | undefined {
	const wanted = idOrPrefix.trim();
	if (!wanted) return undefined;
	for (const entry of listHistory(agentDir, 500)) {
		if (entry.id === wanted || entry.id.startsWith(wanted)) {
			const raw = JSON.parse(readFileSync(entry.path, "utf8")) as { profile: Profile };
			return { profile: raw.profile, entry };
		}
	}
	return undefined;
}

export function loadState(agentDir: string): ProfileState {
	const path = getProfileStatePath(agentDir);
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const watermarks =
			typeof raw.watermarks === "object" && raw.watermarks !== null
				? (raw.watermarks as ProfileState["watermarks"])
				: {};
		return {
			last_attempt_at: typeof raw.last_attempt_at === "string" ? raw.last_attempt_at : undefined,
			last_success_at: typeof raw.last_success_at === "string" ? raw.last_success_at : undefined,
			last_mode: typeof raw.last_mode === "string" ? (raw.last_mode as ProfileState["last_mode"]) : undefined,
			last_error: typeof raw.last_error === "string" ? raw.last_error : undefined,
			watermarks,
			baseline_cursor: typeof raw.baseline_cursor === "number" ? raw.baseline_cursor : undefined,
			baseline_done: raw.baseline_done === true,
		};
	} catch {
		return { watermarks: {} };
	}
}

export function saveState(agentDir: string, state: ProfileState): void {
	ensureProfileDir(agentDir);
	atomicWrite(getProfileStatePath(agentDir), `${JSON.stringify(state, null, 2)}\n`);
}
