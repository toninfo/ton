/**
 * The user profile is what Shui knows about the user. It is deliberately separate from
 * `identity.md`, which is Shui's own persona; history can produce the former, never the latter.
 */

export const PROFILE_SECTIONS = [
	"basics",
	"work",
	"projects",
	"personality",
	"communication",
	"preferences",
	"people",
	"rhythm",
	"reminders",
	"changes",
] as const;

export type ProfileSection = (typeof PROFILE_SECTIONS)[number];

export const PROFILE_SECTION_TITLES: Record<ProfileSection, string> = {
	basics: "基本情况",
	work: "工作与职责",
	projects: "当前关注",
	personality: "性格与风格",
	communication: "沟通与表达",
	preferences: "决策与偏好",
	people: "重要的人",
	rhythm: "作息与生活",
	reminders: "提醒偏好",
	changes: "近期变化",
};

export const PROFILE_SECTION_CAPS: Record<ProfileSection, number> = {
	basics: 6,
	work: 12,
	projects: 16,
	personality: 8,
	communication: 8,
	preferences: 12,
	people: 20,
	rhythm: 8,
	reminders: 24,
	changes: 10,
};

export type ProfileSource = "wechat" | "kb" | "memory" | "assistant" | "prefs" | "manual";

export interface ProfileEvidence {
	source: string;
	ref: string;
	quote?: string;
	date: string;
}

export interface ProfileItem {
	id: string;
	text: string;
	confidence: number;
	source: ProfileSource;
	evidence: ProfileEvidence[];
	first_seen: string;
	last_seen: string;
	hits: number;
	/** User-authored rules (prefs migration / manual) never change or decay. */
	pinned: boolean;
}

export interface ProfileReminderMeta {
	seeded_from_prefs: boolean;
	derived_at: string | null;
}

export interface ProfileStats {
	ops: { add: number; update: number; remove: number };
	evidence_chars: number;
	model_calls: number;
	duration_ms: number;
	truncated: string[];
}

export interface Profile {
	schema: 1;
	revision: number;
	generated_at: string;
	mode: ProfileMode;
	model: string;
	summary: string;
	sections: Record<ProfileSection, ProfileItem[]>;
	reminder_meta: ProfileReminderMeta;
	stats: ProfileStats;
}

export type ProfileMode = "incremental" | "full" | "seed" | "rollback";

export interface ProfileWatermarks {
	wechat_mtime?: number;
	wechat_day?: string;
	kb_ms?: number;
	memory_ts?: number;
	behavior_at?: string;
}

export interface ProfileState {
	last_attempt_at?: string;
	last_success_at?: string;
	last_mode?: ProfileMode | "noop";
	last_error?: string;
	watermarks: ProfileWatermarks;
	/** Session index reached by an unfinished full baseline. */
	baseline_cursor?: number;
	baseline_done?: boolean;
}

export type ExtractionOp = "add" | "update" | "remove";

export interface ExtractionObservation {
	section: ProfileSection;
	op: ExtractionOp;
	id?: string;
	text: string;
	confidence: number;
	evidence: string[];
	reason?: string;
}

export interface Extraction {
	summary?: string;
	observations: ExtractionObservation[];
}

export interface AnalysisResult {
	ok: boolean;
	mode: ProfileMode | "noop";
	revision: number;
	ops: { add: number; update: number; remove: number };
	items: number;
	model_calls: number;
	evidence_chars: number;
	duration_ms: number;
	model: string;
	truncated: string[];
	error?: string;
}

export interface ProfileHistoryEntry {
	id: string;
	at: string;
	mode: ProfileMode;
	revision: number;
	items: number;
	summary: string;
	path: string;
}

export const TEXT_MAX = 160;
export const REMINDER_TEXT_MAX = 220;
export const SUMMARY_MAX = 600;
export const QUOTE_MAX = 80;
export const TOTAL_SOFT_CAP = 100;
export const TOTAL_HARD_CAP = 140;
export const PROFILE_JSON_MAX_BYTES = 256 * 1024;
