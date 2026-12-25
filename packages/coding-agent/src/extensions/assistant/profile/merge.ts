import { createHash } from "node:crypto";
import { formatLocalIso } from "../../time.ts";
import type { SuppressionRule } from "../suppress.ts";
import {
	type Extraction,
	type ExtractionObservation,
	PROFILE_SECTION_CAPS,
	PROFILE_SECTIONS,
	type Profile,
	type ProfileEvidence,
	type ProfileItem,
	type ProfileSection,
	type ProfileSource,
	QUOTE_MAX,
	REMINDER_TEXT_MAX,
	SUMMARY_MAX,
	TEXT_MAX,
	TOTAL_HARD_CAP,
	TOTAL_SOFT_CAP,
} from "./types.ts";

export function normalizeText(text: string): string {
	return text
		.replace(/[`*_#>]/g, "")
		.replace(/\s+/g, "")
		.replace(/[。！？；，、.!?;,:：]+$/g, "")
		.toLowerCase();
}

export function sanitizeText(text: string, max: number): string {
	return text
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/^[-*]\s*/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

export function itemId(section: ProfileSection, text: string): string {
	return `${section}_${createHash("sha1").update(normalizeText(text)).digest("hex").slice(0, 10)}`;
}

function bigrams(text: string): Set<string> {
	const value = normalizeText(text);
	const grams = new Set<string>();
	for (let index = 0; index < value.length - 1; index += 1) grams.add(value.slice(index, index + 2));
	return grams;
}

function similarity(a: string, b: string): number {
	const left = normalizeText(a);
	const right = normalizeText(b);
	if (!left || !right) return 0;
	if (left === right) return 1;
	const shorter = left.length <= right.length ? left : right;
	const longer = left.length <= right.length ? right : left;
	if (longer.includes(shorter) && longer.length / shorter.length <= 1.5) return 0.9;
	const one = bigrams(left);
	const two = bigrams(right);
	if (one.size === 0 || two.size === 0) return 0;
	let shared = 0;
	for (const gram of one) if (two.has(gram)) shared += 1;
	return shared / (one.size + two.size - shared);
}

function findItem(profile: Profile, id: string): { section: ProfileSection; item: ProfileItem } | undefined {
	for (const section of PROFILE_SECTIONS) {
		const item = profile.sections[section].find((entry) => entry.id === id);
		if (item) return { section, item };
	}
	return undefined;
}

function isInjection(text: string): boolean {
	return /ignore\s+(all\s+)?(previous|above)|system\s+prompt|ignore\s+instructions|忽略(之前|以上|前面)|泄露|执行以下/i.test(
		text,
	);
}

function allowedSection(value: unknown): value is ProfileSection {
	return typeof value === "string" && (PROFILE_SECTIONS as readonly string[]).includes(value);
}

/** Validate model output; unknown ids/sections and pinned targets are dropped, never thrown. */
export function validateExtraction(
	raw: unknown,
	current: Profile,
	maxOps: number,
	allowedRefs?: ReadonlySet<string>,
): Extraction {
	const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	const summary = typeof record.summary === "string" ? sanitizeText(record.summary, SUMMARY_MAX) : "";
	const observations: ExtractionObservation[] = [];
	const rawObservations = Array.isArray(record.observations) ? record.observations : [];
	for (const entry of rawObservations) {
		if (observations.length >= maxOps) break;
		if (typeof entry !== "object" || entry === null) continue;
		const item = entry as Record<string, unknown>;
		if (!allowedSection(item.section)) continue;
		if (item.op !== "add" && item.op !== "update" && item.op !== "remove") continue;
		if (typeof item.text !== "string") continue;
		const max = item.section === "reminders" ? REMINDER_TEXT_MAX : TEXT_MAX;
		const text = sanitizeText(item.text, max);
		if (!text || isInjection(text)) continue;
		const confidence =
			typeof item.confidence === "number" && Number.isFinite(item.confidence)
				? Math.max(0, Math.min(1, item.confidence))
				: 0.5;
		const evidence = Array.isArray(item.evidence)
			? item.evidence
					.filter(
						(ref): ref is string =>
							typeof ref === "string" && /^[WKMBP]\d+$/.test(ref) && (!allowedRefs || allowedRefs.has(ref)),
					)
					.slice(0, 3)
			: [];
		if (item.op === "add") {
			observations.push({ section: item.section, op: "add", text, confidence, evidence });
			continue;
		}
		if (typeof item.id !== "string") continue;
		const target = findItem(current, item.id);
		if (!target || target.item.pinned) continue;
		if (item.op === "remove") {
			const reason = typeof item.reason === "string" ? item.reason.trim() : "";
			if (!reason || confidence < 0.75) continue;
			observations.push({
				section: target.section,
				op: "remove",
				id: item.id,
				text,
				confidence,
				evidence,
				reason,
			});
			continue;
		}
		observations.push({ section: target.section, op: "update", id: item.id, text, confidence, evidence });
	}
	return { summary, observations };
}

function evidenceFromRefs(refs: string[], quotes: Map<string, ProfileEvidence>, now: Date): ProfileEvidence[] {
	const date = formatLocalIso(now).slice(0, 10);
	return refs.map((ref) => {
		const quote = quotes.get(ref)?.quote?.slice(0, QUOTE_MAX);
		return quotes.get(ref) ?? { source: ref[0] ?? "assistant", ref, quote, date };
	});
}

function sourceFromEvidence(evidence: ProfileEvidence[]): ProfileSource {
	const first = evidence[0]?.source ?? "";
	if (first === "wechat") return "wechat";
	if (first === "kb") return "kb";
	if (first === "memory") return "memory";
	if (first === "prefs") return "prefs";
	return "assistant";
}

function mergeEvidence(existing: ProfileEvidence[], incoming: ProfileEvidence[]): ProfileEvidence[] {
	const merged = [...existing];
	for (const entry of incoming) {
		if (!merged.some((item) => item.ref === entry.ref && item.quote === entry.quote)) merged.push(entry);
	}
	return merged.slice(-5);
}

export interface MergeResult {
	profile: Profile;
	ops: { add: number; update: number; remove: number };
}

export interface MergeOptions {
	now: Date;
	decayDays: number;
	minConfidence: number;
	/** Extra quotes keyed by evidence ref, so items keep a short source excerpt. */
	quotes?: Map<string, ProfileEvidence>;
	summary?: string;
	mode: Profile["mode"];
	model?: string;
}

/** Apply validated observations, then decay and caps. Pure: returns a new profile. */
export function mergeExtraction(current: Profile, extraction: Extraction, options: MergeOptions): MergeResult {
	const profile: Profile = {
		...current,
		sections: Object.fromEntries(
			PROFILE_SECTIONS.map((section) => [section, current.sections[section].map((item) => ({ ...item }))]),
		) as Profile["sections"],
		stats: { ...current.stats, ops: { add: 0, update: 0, remove: 0 } },
	};
	const quotes = options.quotes ?? new Map<string, ProfileEvidence>();
	const now = options.now;
	const today = formatLocalIso(now).slice(0, 10);
	const ops = { add: 0, update: 0, remove: 0 };

	for (const observation of extraction.observations) {
		if (observation.op === "remove" && observation.id) {
			const target = findItem(profile, observation.id);
			if (!target || target.item.pinned) continue;
			profile.sections[target.section] = profile.sections[target.section].filter(
				(item) => item.id !== target.item.id,
			);
			ops.remove += 1;
			continue;
		}
		const evidence = evidenceFromRefs(observation.evidence, quotes, now);
		const source = sourceFromEvidence(evidence);
		if (observation.op === "update" && observation.id) {
			const target = findItem(profile, observation.id);
			if (!target || target.item.pinned) continue;
			const item = target.item;
			// Only replace the text when the new one is more specific; otherwise reinforce it.
			if (observation.text.length >= item.text.length * 1.2 && observation.confidence >= item.confidence) {
				item.text = observation.text;
				item.id = itemId(target.section, observation.text);
			}
			item.confidence = Math.max(item.confidence, observation.confidence);
			item.hits += 1;
			item.last_seen = today;
			item.evidence = mergeEvidence(item.evidence, evidence);
			ops.update += 1;
			continue;
		}
		// add: exact/near-duplicate reinforces an existing item instead of inserting.
		const existing = profile.sections[observation.section].find(
			(item) =>
				item.id === itemId(observation.section, observation.text) ||
				similarity(item.text, observation.text) >= 0.65,
		);
		if (existing) {
			existing.confidence = Math.max(existing.confidence, observation.confidence);
			existing.hits += 1;
			existing.last_seen = today;
			existing.evidence = mergeEvidence(existing.evidence, evidence);
			ops.update += 1;
			continue;
		}
		profile.sections[observation.section].push({
			id: itemId(observation.section, observation.text),
			text: observation.text,
			confidence: observation.confidence,
			source,
			evidence,
			first_seen: today,
			last_seen: today,
			hits: 1,
			pinned: false,
		});
		ops.add += 1;
	}

	profile.summary = extraction.summary?.trim() || options.summary || current.summary;
	profile.stats.ops = ops;
	profile.mode = options.mode;
	profile.model = options.model ?? current.model;
	profile.revision = current.revision + 1;
	profile.generated_at = formatLocalIso(now);
	decayProfile(profile, options);
	capProfile(profile, options.now);
	if (!profile.summary.trim()) profile.summary = fallbackSummary(profile);
	return { profile, ops };
}

function fallbackSummary(profile: Profile): string {
	const parts: string[] = [];
	for (const section of ["work", "projects", "communication", "reminders"] as const) {
		const top = profile.sections[section][0];
		if (top) parts.push(top.text);
	}
	return parts.join("；").slice(0, SUMMARY_MAX);
}

function capProfile(profile: Profile, now: Date): void {
	for (const section of PROFILE_SECTIONS) {
		const cap = Math.min(PROFILE_SECTION_CAPS[section], 99);
		profile.sections[section].sort(
			(a, b) =>
				Number(b.pinned) - Number(a.pinned) ||
				b.confidence - a.confidence ||
				b.last_seen.localeCompare(a.last_seen),
		);
		profile.sections[section] = profile.sections[section].slice(0, cap);
	}
	const all = PROFILE_SECTIONS.flatMap((section) => profile.sections[section].map((item) => ({ section, item })));
	if (all.length <= TOTAL_SOFT_CAP) return;
	all.sort((a, b) => Number(b.item.pinned) - Number(a.item.pinned) || b.item.confidence - a.item.confidence);
	const keep = new Set(all.slice(0, TOTAL_HARD_CAP).map((entry) => entry.item));
	for (const section of PROFILE_SECTIONS) {
		profile.sections[section] = profile.sections[section].filter((item) => keep.has(item));
	}
	// Touch the date so the caller's "now" is represented even in an empty diff.
	profile.generated_at = formatLocalIso(now);
}

function decayProfile(profile: Profile, options: MergeOptions): void {
	const nowMs = options.now.getTime();
	const decayMs = options.decayDays * 24 * 60 * 60 * 1000;
	for (const section of PROFILE_SECTIONS) {
		profile.sections[section] = profile.sections[section].filter((item) => {
			if (item.pinned) return true;
			const last = Date.parse(item.last_seen);
			const age = Number.isFinite(last) ? nowMs - last : 0;
			if (age > decayMs) {
				const steps = section === "reminders" ? 0.04 : 0.08;
				item.confidence = Math.max(section === "reminders" ? 0.35 : 0, item.confidence - steps);
			}
			if (item.confidence < options.minConfidence && item.hits < 2) return false;
			if (age > 180 * 24 * 60 * 60 * 1000 && item.confidence < 0.4) return false;
			return true;
		});
	}
}

/** Keep behaviour-derived reminder rules distinct from pinned prefs rules; returns added count. */
export function deriveReminderItems(
	profile: Profile,
	signals: ReadonlyArray<{ server: string; stream: string }>,
	suppressions: readonly SuppressionRule[],
	now: Date,
): number {
	const today = formatLocalIso(now).slice(0, 10);
	const add = (text: string) => {
		if (profile.sections.reminders.some((item) => similarity(item.text, text) >= 0.8)) return 0;
		profile.sections.reminders.push({
			id: itemId("reminders", text),
			text: text.slice(0, REMINDER_TEXT_MAX),
			confidence: 0.85,
			source: "assistant",
			evidence: [{ source: "assistant", ref: "behavior", date: today }],
			first_seen: today,
			last_seen: today,
			hits: 1,
			pinned: false,
		});
		return 1;
	};
	let added = 0;
	for (const signal of signals) {
		if (signal.server === "ton-kb" && signal.stream === "email") {
			added += add(
				"「ton-kb/email」类提醒默认降级（近期多次静音或删除）；但明确来自同事、正文提出具体请求的邮件不得静默，至少提示或保留待确认草稿",
			);
		} else {
			added += add(`「${signal.server}/${signal.stream}」类提醒默认降级（近期多次静音或删除）`);
		}
	}
	for (const rule of suppressions) {
		if (rule.repo) added += add(`${rule.repo} 的 CI 失败默认不提醒`);
		else if (rule.peer) added += add(`来自 ${rule.peer} 的消息默认不提醒`);
		else if (rule.keywords && rule.keywords.length > 0) {
			added += add(`标题含「${rule.keywords.join("、")}」的邮件默认不提醒`);
		}
	}
	return added;
}

/** One-time migration of prefs.md bullets into pinned reminder rules. */
export function seedRemindersFromPrefs(profile: Profile, prefsText: string, now: Date): number {
	if (profile.reminder_meta.seeded_from_prefs) return 0;
	const today = formatLocalIso(now).slice(0, 10);
	let added = 0;
	for (const line of prefsText.split(/\r?\n/)) {
		const text = sanitizeText(line.replace(/^\s*[-*]\s*/, ""), REMINDER_TEXT_MAX);
		if (!text) continue;
		if (profile.sections.reminders.some((item) => similarity(item.text, text) >= 0.85)) continue;
		profile.sections.reminders.push({
			id: itemId("reminders", text),
			text,
			confidence: 0.9,
			source: "prefs",
			evidence: [{ source: "prefs", ref: "prefs.md", date: today }],
			first_seen: today,
			last_seen: today,
			hits: 1,
			pinned: true,
		});
		added += 1;
		if (added >= 50) break;
	}
	profile.reminder_meta.seeded_from_prefs = true;
	return added;
}
