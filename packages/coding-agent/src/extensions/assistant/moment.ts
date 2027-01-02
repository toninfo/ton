/**
 * Shui's moment: whether she is on duty or off duty, she decides what she is doing, her mood,
 * her first-person narrative and the scene for a freshly generated look. Her maintenance agent
 * chooses freely (work is allowed and so is tea, a walk, staying home or overtime by choice);
 * an image model paints the scene from her identity base. Nothing here is a fixed list of activities.
 */

import { createHash, randomBytes, randomInt } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { resizeImageInProcess } from "../../utils/image-resize-core.ts";
import { formatLocalIso } from "../time.ts";
import { appendLesson } from "./auto-context.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { assistantFetch } from "./http.ts";
import { acquireNamedLock, inspectNamedLock } from "./locks.ts";
import { agnesKey, loadModels } from "./models.ts";
import { getAssistantDir } from "./paths.ts";
import { ensurePortraitBase } from "./portrait.ts";
import { assistantName, DEFAULT_ASSISTANT_NAME, shuiCoreFacts } from "./profile/core.ts";
import { recentEventDigest } from "./shui-events.ts";
import {
	runShuiMaintenanceTurn,
	type ShuiMaintenanceRunner,
	type ShuiMaintenanceTurnOptions,
} from "./shui-maintenance.ts";

const RETRY_BACKOFF_MS = 5 * 60_000;
const LOCK_MAX_AGE_MS = 10 * 60_000;
const WISH_MAX_AGE_MS = 24 * 60 * 60_000;
const CADENCE_MIN_MS = 5 * 60 * 60_000;
const CADENCE_SPREAD_MS = 2 * 60 * 60_000;
const MIN_FOLLOWUP_MINUTES = 1;
const MAX_FOLLOWUP_MINUTES = 7 * 24 * 60;
const MAX_MOMENT_HISTORY = 120;

export type MomentDuty = "on" | "off";
export type MomentPhase = "night" | "morning" | "midday" | "afternoon" | "evening" | "overtime";
const MOMENT_PHASES: readonly MomentPhase[] = ["night", "morning", "midday", "afternoon", "evening", "overtime"];

export interface MomentHistoryEntry {
	id: string;
	at: string;
	duty: MomentDuty;
	activity: string;
	mood: string;
	narrative: string;
	scene: string;
	format?: "photo" | "thought";
	outfit?: string;
	phase?: MomentPhase;
	trigger?: string;
}

export interface MomentState {
	schema: 1;
	id?: string;
	updated_at: string;
	duty: MomentDuty;
	activity: string;
	mood: string;
	narrative: string;
	scene: string;
	format?: "photo" | "thought";
	outfit?: string;
	phase?: MomentPhase;
	next_at?: string;
	skipped_at?: string;
	trigger?: string;
	history?: MomentHistoryEntry[];
	image_at?: string;
	attempted_at?: string;
	error?: string;
}

export interface MomentWish {
	at: string;
	reason: "mood" | "delight";
	/** Whether the user explicitly asked for this moment or it was scheduled automatically. */
	source?: "user" | "auto";
	/** Model-chosen delay before this wish may fire, in positive minutes. */
	after_minutes?: number;
	/** Earliest time the wish may fire; no independent trigger when missing. */
	not_before?: string;
}

export interface MomentDue {
	due: boolean;
	textDue: boolean;
	imageDue: boolean;
	reason: string;
	phase: MomentPhase;
	keepOutfit: boolean;
}

export interface MomentReply {
	id: string;
	at: string;
	author: "user" | "shui";
	text: string;
}

export function momentStatePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "moment.json");
}

export function momentImagePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "portrait-moment.png");
}

export function momentOutfitRefPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "portrait-moment-ref.png");
}

export function momentWishPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "moment-wish.json");
}

function followupMinutes(value: unknown): number | undefined {
	const raw = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(raw) || raw < MIN_FOLLOWUP_MINUTES || raw > MAX_FOLLOWUP_MINUTES) return undefined;
	return Math.round(raw);
}

export function loadMomentWish(agentDir: string): MomentWish | undefined {
	const path = momentWishPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<MomentWish>;
		if (!raw || typeof raw.at !== "string" || !raw.at) return undefined;
		const afterMinutes = followupMinutes(raw.after_minutes);
		const rawNotBefore = typeof raw.not_before === "string" ? Date.parse(raw.not_before) : Number.NaN;
		const notBefore = Number.isFinite(rawNotBefore)
			? raw.not_before
			: afterMinutes !== undefined && Number.isFinite(Date.parse(raw.at))
				? new Date(Date.parse(raw.at) + afterMinutes * 60_000).toISOString()
				: undefined;
		return {
			at: raw.at,
			reason: raw.reason === "delight" ? "delight" : "mood",
			source: raw.source === "user" ? "user" : "auto",
			...(afterMinutes !== undefined ? { after_minutes: afterMinutes } : {}),
			...(notBefore ? { not_before: notBefore } : {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * Queue a self-motivated moment refresh with the model's chosen timing. It never fires immediately:
 * the wish becomes due at `not_before` and, like a follow-up, waits at least the natural gap.
 */
export function requestMomentRefresh(
	agentDir: string,
	options: { now: Date; reason?: MomentWish["reason"]; afterMinutes?: number; source?: "user" | "auto" },
): MomentWish {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	const afterMinutes = followupMinutes(options.afterMinutes) ?? 60;
	const wish: MomentWish = {
		at: options.now.toISOString(),
		reason: options.reason ?? "mood",
		source: options.source ?? "auto",
		after_minutes: afterMinutes,
		not_before: new Date(options.now.getTime() + afterMinutes * 60_000).toISOString(),
	};
	const path = momentWishPath(agentDir);
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, `${JSON.stringify({ schema: 1, ...wish }, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
	return wish;
}

export function createMomentScheduleTool(agentDir: string): ToolDefinition {
	return defineTool({
		name: "shui_schedule_moment",
		label: "安排稍后写自述",
		description: "安排在稍后的某个时间写一条新的此刻自述并换一张照片；只在确实想稍后再记录时调用。",
		parameters: Type.Object({
			after_minutes: Type.Number({ description: "正整数分钟（不设最短间隔，最多 7 天）" }),
			reason: Type.Optional(Type.String({ description: "mood | delight；默认 mood" })),
		}),
		execute: async (_toolCallId, params) => {
			const raw = typeof params.after_minutes === "number" ? params.after_minutes : Number(params.after_minutes);
			if (!Number.isFinite(raw) || raw < MIN_FOLLOWUP_MINUTES || raw > MAX_FOLLOWUP_MINUTES) {
				return {
					content: [{ type: "text" as const, text: "after_minutes 必须是 1–10080 之间的正整数。" }],
					details: {},
				};
			}
			const reason = params.reason === "delight" ? "delight" : "mood";
			const wish = requestMomentRefresh(agentDir, {
				now: new Date(),
				reason,
				afterMinutes: Math.round(raw),
				source: "user",
			});
			const at = wish.not_before ? formatLocalIso(new Date(wish.not_before)) : `${Math.round(raw)} 分钟后`;
			return {
				content: [{ type: "text" as const, text: `已安排在 ${at} 之后记录新的自述。` }],
				details: {},
			};
		},
	});
}

function clearMomentWish(agentDir: string, upToAt?: string): void {
	const wish = loadMomentWish(agentDir);
	if (!wish) return;
	if (upToAt && Date.parse(wish.at) > Date.parse(upToAt)) return;
	try {
		unlinkSync(momentWishPath(agentDir));
	} catch {
		// Already gone.
	}
}

function localDayValue(value: Date): string {
	return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
}

function minutesOfDay(date: Date): number {
	return date.getHours() * 60 + date.getMinutes();
}

function jitterMinutes(day: string, slot: string, spread: number): number {
	const digest = createHash("sha1").update(`${day}:${slot}`).digest();
	const span = spread * 2 + 1;
	return (digest.readUInt16BE(0) % span) - spread;
}

/**
 * Soft daily rhythm: natural periods of a day with a little per-day jitter so transitions never
 * fall at rigid clock marks. Night spans midnight and stays quiet; it is not a calendar-day reset.
 */
export function momentPhase(now: Date, duty: MomentDuty): MomentPhase {
	const day = localDayValue(now);
	const minutes = minutesOfDay(now);
	const morning = 7 * 60 + 45 + jitterMinutes(day, "morning", 20);
	const midday = 11 * 60 + 45 + jitterMinutes(day, "midday", 25);
	const afternoon = 14 * 60 + jitterMinutes(day, "afternoon", 20);
	const evening = 17 * 60 + 45 + jitterMinutes(day, "evening", 25);
	const overtime = 21 * 60 + jitterMinutes(day, "overtime", 30);
	const night = 23 * 60 + 20 + jitterMinutes(day, "night", 25);
	if (minutes >= night || minutes < morning) return "night";
	if (minutes < midday) return "morning";
	if (minutes < afternoon) return "midday";
	if (minutes < evening) return "afternoon";
	if (duty === "on" && minutes >= overtime) return "overtime";
	return "evening";
}

function isWorkdayPhase(phase: MomentPhase | undefined): boolean {
	return phase === "morning" || phase === "midday" || phase === "afternoon";
}

function phaseOfState(state: MomentState): MomentPhase | undefined {
	if (state.phase) return state.phase;
	const at = Date.parse(state.updated_at);
	if (!Number.isFinite(at)) return undefined;
	return momentPhase(new Date(at), state.duty);
}

/** Daytime work days keep one outfit from morning through the afternoon, even across meals and mood shifts. */
export function momentKeepsOutfit(state: MomentState | undefined, now: Date, phase: MomentPhase): boolean {
	if (!state || !state.activity.trim() || !state.narrative.trim()) return false;
	const previousAt = Date.parse(state.updated_at);
	if (!Number.isFinite(previousAt)) return false;
	const previousPhase = phaseOfState(state);
	if (!isWorkdayPhase(phase) || !isWorkdayPhase(previousPhase)) return false;
	return localDayValue(new Date(previousAt)) === localDayValue(now);
}

function cadenceMsFor(state: MomentState): number {
	const seed = state.id ?? `${state.updated_at}|${state.narrative}`;
	const bucket = createHash("sha1").update(seed).digest().readUInt16BE(0) % 100;
	return CADENCE_MIN_MS + Math.floor((CADENCE_SPREAD_MS * bucket) / 100);
}

const PHASE_GUIDE: Record<MomentPhase, string> = {
	morning: "上午。",
	midday: "中午。",
	afternoon: "下午。",
	evening: "傍晚到晚上。",
	overtime: "夜里。",
	night: "深夜。",
};

function normalizePhase(value: unknown): MomentPhase | undefined {
	return typeof value === "string" && (MOMENT_PHASES as readonly string[]).includes(value)
		? (value as MomentPhase)
		: undefined;
}

const MOMENT_THUMB_WIDTH = 256;
const MOMENT_THUMB_BYTES = 80_000;
const MOMENT_LARGE_WIDTH = 1024;
const MOMENT_LARGE_BYTES = 1_000_000;

function momentIdFor(at: string, narrative: string): string {
	const parsed = Date.parse(at);
	const stamp = Number.isFinite(parsed) ? Math.floor(parsed).toString(36) : "0";
	const digest = createHash("sha1").update(`${at}\n${narrative}`).digest("hex").slice(0, 8);
	return `m-${stamp}-${digest}`;
}

function newMomentId(now: Date): string {
	return `m-${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
}

export function momentThumbDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "moments");
}

function safeMomentId(id: string): string {
	return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function momentThumbDataUrl(agentDir: string, id: string): string | null {
	const base = join(momentThumbDir(agentDir), safeMomentId(id));
	for (const [ext, mime] of [
		["jpg", "image/jpeg"],
		["png", "image/png"],
	] as const) {
		const path = `${base}.${ext}`;
		if (!existsSync(path)) continue;
		try {
			return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
		} catch {
			// Try the other extension.
		}
	}
	return null;
}

/** Save a small avatar-sized copy of a moment image; returns its data URL when available. */
export async function ensureMomentThumb(agentDir: string, id: string, bytes?: Buffer): Promise<string | null> {
	const safeId = safeMomentId(id);
	if (!bytes) {
		const existing = momentThumbDataUrl(agentDir, id);
		if (existing) return existing;
		const currentPath = momentImagePath(agentDir);
		if (!existsSync(currentPath)) return null;
		try {
			bytes = readFileSync(currentPath);
		} catch {
			return null;
		}
	}
	try {
		const resized = await resizeImageInProcess(new Uint8Array(bytes), "image/png", {
			maxWidth: MOMENT_THUMB_WIDTH,
			maxHeight: MOMENT_THUMB_WIDTH,
			maxBytes: MOMENT_THUMB_BYTES,
			jpegQuality: 85,
		});
		if (!resized?.data) return null;
		const ext = resized.mimeType === "image/png" ? "png" : "jpg";
		const path = join(momentThumbDir(agentDir), `${safeId}.${ext}`);
		writeImage(path, Buffer.from(resized.data, "base64"));
		return `data:${resized.mimeType};base64,${resized.data}`;
	} catch {
		return null;
	}
}

export function momentLargeDataUrl(agentDir: string, id: string): string | null {
	const base = join(momentThumbDir(agentDir), `${safeMomentId(id)}-large`);
	for (const [ext, mime] of [
		["jpg", "image/jpeg"],
		["png", "image/png"],
	] as const) {
		const path = `${base}.${ext}`;
		if (!existsSync(path)) continue;
		try {
			return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
		} catch {
			// Try the other extension.
		}
	}
	return null;
}

/** Save a lightbox-sized copy of a moment image; returns its data URL when available. */
export async function ensureMomentLarge(agentDir: string, id: string, bytes?: Buffer): Promise<string | null> {
	const safeId = safeMomentId(id);
	const existing = momentLargeDataUrl(agentDir, id);
	if (existing) return existing;
	if (!bytes) {
		const currentPath = momentImagePath(agentDir);
		if (!existsSync(currentPath)) return null;
		try {
			bytes = readFileSync(currentPath);
		} catch {
			return null;
		}
	}
	try {
		const resized = await resizeImageInProcess(new Uint8Array(bytes), "image/png", {
			maxWidth: MOMENT_LARGE_WIDTH,
			maxHeight: MOMENT_LARGE_WIDTH,
			maxBytes: MOMENT_LARGE_BYTES,
			jpegQuality: 92,
		});
		if (!resized?.data) return null;
		const ext = resized.mimeType === "image/png" ? "png" : "jpg";
		const path = join(momentThumbDir(agentDir), `${safeId}-large.${ext}`);
		writeImage(path, Buffer.from(resized.data, "base64"));
		return `data:${resized.mimeType};base64,${resized.data}`;
	} catch {
		return null;
	}
}

export function momentRepliesPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "moment-replies.json");
}

function newReplyId(now: Date): string {
	return `r-${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function sanitizeReplies(value: unknown): MomentReply[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is MomentReply => {
			if (!entry || typeof entry !== "object") return false;
			const item = entry as Partial<MomentReply>;
			return (
				typeof item.text === "string" &&
				Boolean(item.text.trim()) &&
				(item.author === "user" || item.author === "shui")
			);
		})
		.map((entry, index) => {
			const at = typeof entry.at === "string" ? entry.at : "";
			return {
				id: typeof entry.id === "string" && entry.id ? entry.id : `r-${index}-${momentIdFor(at, entry.text)}`,
				at,
				author: entry.author,
				text: entry.text.trim().slice(0, 2000),
			};
		});
}

export function loadAllMomentReplies(agentDir: string): Record<string, MomentReply[]> {
	const path = momentRepliesPath(agentDir);
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { by_moment?: unknown };
		if (!raw || typeof raw !== "object" || !raw.by_moment || typeof raw.by_moment !== "object") return {};
		const result: Record<string, MomentReply[]> = {};
		for (const [id, replies] of Object.entries(raw.by_moment as Record<string, unknown>)) {
			if (typeof id !== "string" || !id) continue;
			const list = sanitizeReplies(replies);
			if (list.length > 0) result[id] = list;
		}
		return result;
	} catch {
		return {};
	}
}

function saveAllMomentReplies(agentDir: string, byMoment: Record<string, MomentReply[]>): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	const path = momentRepliesPath(agentDir);
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, `${JSON.stringify({ schema: 1, by_moment: byMoment }, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

export function repliesForMoment(agentDir: string, momentId: string): MomentReply[] {
	return loadAllMomentReplies(agentDir)[momentId] ?? [];
}

export function momentLikesPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "moment-likes.json");
}

export function loadAllMomentLikes(agentDir: string): Record<string, number> {
	const path = momentLikesPath(agentDir);
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { by_moment?: unknown };
		if (!raw || typeof raw !== "object" || !raw.by_moment || typeof raw.by_moment !== "object") return {};
		const likes: Record<string, number> = {};
		for (const [id, value] of Object.entries(raw.by_moment as Record<string, unknown>)) {
			if (typeof id !== "string" || !id || typeof value !== "number" || !Number.isFinite(value) || value <= 0)
				continue;
			likes[id] = Math.min(9999, Math.floor(value));
		}
		return likes;
	} catch {
		return {};
	}
}

function saveAllMomentLikes(agentDir: string, byMoment: Record<string, number>): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	const path = momentLikesPath(agentDir);
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, `${JSON.stringify({ schema: 1, by_moment: byMoment }, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

export function likesForMoment(agentDir: string, momentId: string): number {
	return loadAllMomentLikes(agentDir)[momentId] ?? 0;
}

export async function likeMoment(agentDir: string, momentId: string): Promise<number> {
	if (!momentEntryById(agentDir, momentId)) throw new Error(`找不到这条自述：${momentId}`);
	const lock = await acquireNamedLock(agentDir, "moment-likes", { momentId }, 10_000, 60_000);
	if (!lock) throw new Error("点赞写入正忙，请稍后再试");
	try {
		const map = loadAllMomentLikes(agentDir);
		const next = Math.min(9999, (map[momentId] ?? 0) + 1);
		map[momentId] = next;
		saveAllMomentLikes(agentDir, map);
		return next;
	} finally {
		lock.release();
	}
}

function momentEntryById(agentDir: string, momentId: string) {
	const state = loadMomentState(agentDir);
	if (!state) return undefined;
	const currentId = state.id ?? momentIdFor(state.updated_at, state.narrative);
	if (currentId === momentId) {
		return {
			id: currentId,
			at: state.updated_at,
			duty: state.duty,
			activity: state.activity,
			mood: state.mood,
			narrative: state.narrative,
			scene: state.scene,
			...(state.format ? { format: state.format } : {}),
			is_current: true,
		};
	}
	const active = (state.history ?? []).find((entry) => entry.id === momentId);
	if (active) return { ...active, is_current: false };
	const archived = findArchivedMoment(agentDir, momentId);
	return archived ? { ...archived, is_current: false } : undefined;
}

export async function appendMomentReply(
	agentDir: string,
	momentId: string,
	author: "user" | "shui",
	text: string,
	now: Date,
): Promise<MomentReply> {
	const clean = text.replace(/\r\n/g, "\n").trim().slice(0, 2000);
	if (!clean) throw new Error("回复内容不能为空");
	const target = momentEntryById(agentDir, momentId);
	if (!target) throw new Error(`找不到这条自述：${momentId}`);
	const lock = await acquireNamedLock(agentDir, "moment-replies", { momentId }, 10_000, 60_000);
	if (!lock) throw new Error("回复写入正忙，请稍后再试");
	try {
		const map = loadAllMomentReplies(agentDir);
		const reply: MomentReply = { id: newReplyId(now), at: now.toISOString(), author, text: clean };
		map[momentId] = [...(map[momentId] ?? []), reply];
		saveAllMomentReplies(agentDir, map);
		return reply;
	} finally {
		lock.release();
	}
}

export function replyLockName(momentId: string): string {
	return `moment-reply-${safeMomentId(momentId)}`;
}

/** True while the detached reply generator holds the lock for this moment, including its reading/typing pause. */
export function momentReplyPending(agentDir: string, momentId: string): boolean {
	return Boolean(inspectNamedLock(agentDir, replyLockName(momentId), LOCK_MAX_AGE_MS));
}

export function momentRepliesState(
	agentDir: string,
	momentId: string,
): { id: string; replies: MomentReply[]; pending: boolean; likes: number } {
	return {
		id: momentId,
		replies: repliesForMoment(agentDir, momentId),
		pending: momentReplyPending(agentDir, momentId),
		likes: likesForMoment(agentDir, momentId),
	};
}

export function formatRecentRepliesForPrompt(agentDir: string, limit = 12): string {
	const state = loadMomentState(agentDir);
	if (!state) return "";
	const titles = new Map<string, string>();
	const currentId = state.id ?? momentIdFor(state.updated_at, state.narrative);
	if (state.activity) titles.set(currentId, state.activity);
	for (const entry of state.history ?? []) if (entry.activity) titles.set(entry.id, entry.activity);
	const flat: Array<{ at: string; author: "user" | "shui"; text: string; context: string }> = [];
	for (const [id, replies] of Object.entries(loadAllMomentReplies(agentDir))) {
		let context = titles.get(id) ?? "";
		if (!context && replies.length > 0) {
			const archived = findArchivedMoment(agentDir, id);
			if (archived?.activity) {
				titles.set(id, archived.activity);
				context = archived.activity;
			}
		}
		for (const reply of replies) {
			flat.push({ at: reply.at, author: reply.author, text: reply.text, context });
		}
	}
	flat.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	return flat
		.slice(-limit)
		.map((item) => {
			const who = item.author === "user" ? "对方" : "你";
			const context = item.context ? `（关于「${item.context.slice(0, 36)}」）` : "";
			return `- ${item.at} ${who}${context}：${item.text.slice(0, 300)}`;
		})
		.join("\n");
}

export function momentArchiveDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "moment-archive");
}

function parseMomentHistoryEntries(raw: unknown): MomentHistoryEntry[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((entry): entry is MomentHistoryEntry => {
			if (!entry || typeof entry !== "object") return false;
			const item = entry as Partial<MomentHistoryEntry>;
			return typeof item.activity === "string" && typeof item.narrative === "string";
		})
		.map((entry): MomentHistoryEntry => {
			const at = typeof entry.at === "string" ? entry.at : "";
			const entryNarrative = entry.narrative.slice(0, 8000);
			const entryPhase = normalizePhase(entry.phase);
			const entryFormat = (entry as { format?: unknown }).format;
			return {
				id: typeof entry.id === "string" && entry.id ? entry.id : momentIdFor(at, entryNarrative),
				at,
				duty: entry.duty === "on" ? "on" : "off",
				activity: entry.activity.slice(0, 200),
				mood: typeof entry.mood === "string" ? entry.mood.slice(0, 200) : "",
				narrative: entryNarrative,
				scene: typeof entry.scene === "string" ? entry.scene.slice(0, 2000) : "",
				...(typeof entry.outfit === "string" && entry.outfit.trim()
					? { outfit: entry.outfit.trim().slice(0, 500) }
					: {}),
				...(entryPhase ? { phase: entryPhase } : {}),
				...(entryFormat === "thought"
					? { format: "thought" as const }
					: entryFormat === "photo"
						? { format: "photo" as const }
						: {}),
				...(typeof entry.trigger === "string" && entry.trigger ? { trigger: entry.trigger } : {}),
			};
		});
}

function archiveMonthName(at: string): string {
	const month = /^(\d{4}-\d{2})/.exec(at)?.[1];
	return month ?? "unknown";
}

interface MomentArchiveIndex {
	schema: 1;
	total: number;
	months: Array<{ month: string; count: number }>;
}

function momentArchiveIndexPath(agentDir: string): string {
	return join(momentArchiveDir(agentDir), "index.json");
}

function readArchiveMonthEntries(agentDir: string, month: string): MomentHistoryEntry[] {
	try {
		const parsed = JSON.parse(readFileSync(join(momentArchiveDir(agentDir), `${month}.json`), "utf8")) as {
			entries?: unknown;
		};
		return parseMomentHistoryEntries(parsed.entries);
	} catch {
		return [];
	}
}

function rebuildMomentArchiveIndex(agentDir: string): MomentArchiveIndex {
	const dir = momentArchiveDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch {
		files = [];
	}
	const months: Array<{ month: string; count: number }> = [];
	for (const file of files) {
		if (!file.endsWith(".json") || file === "index.json") continue;
		const month = file.slice(0, -5);
		if (!/^[A-Za-z0-9_-]+$/.test(month)) continue;
		const entries = readArchiveMonthEntries(agentDir, month);
		if (entries.length > 0) months.push({ month, count: entries.length });
	}
	months.sort((a, b) => b.month.localeCompare(a.month));
	const index: MomentArchiveIndex = {
		schema: 1,
		total: months.reduce((sum, entry) => sum + entry.count, 0),
		months,
	};
	atomicWriteFile(momentArchiveIndexPath(agentDir), `${JSON.stringify(index, null, 2)}\n`);
	return index;
}

function loadMomentArchiveIndex(agentDir: string): MomentArchiveIndex {
	if (!existsSync(momentArchiveDir(agentDir))) return { schema: 1, total: 0, months: [] };
	const path = momentArchiveIndexPath(agentDir);
	if (existsSync(path)) {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<MomentArchiveIndex>;
			if (
				parsed.schema === 1 &&
				typeof parsed.total === "number" &&
				Array.isArray(parsed.months) &&
				parsed.months.every(
					(entry) =>
						entry &&
						typeof entry.month === "string" &&
						typeof entry.count === "number" &&
						Number.isFinite(entry.count),
				)
			) {
				return {
					schema: 1,
					total: parsed.total,
					months: parsed.months.map((entry) => ({ month: entry.month, count: entry.count })),
				};
			}
		} catch {
			// Rebuild below.
		}
	}
	try {
		return rebuildMomentArchiveIndex(agentDir);
	} catch {
		return { schema: 1, total: 0, months: [] };
	}
}

/** Move old moment history entries into monthly archive files; returns false if archiving failed. */
function archiveMomentHistoryEntries(agentDir: string, entries: readonly MomentHistoryEntry[]): boolean {
	if (entries.length === 0) return true;
	try {
		const dir = momentArchiveDir(agentDir);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const byMonth = new Map<string, MomentHistoryEntry[]>();
		for (const entry of entries) {
			const month = archiveMonthName(entry.at);
			const list = byMonth.get(month) ?? [];
			list.push(entry);
			byMonth.set(month, list);
		}
		for (const [month, monthEntries] of byMonth) {
			const path = join(dir, `${month}.json`);
			let existing: MomentHistoryEntry[] = [];
			if (existsSync(path)) {
				try {
					const parsed = JSON.parse(readFileSync(path, "utf8")) as { entries?: unknown };
					existing = parseMomentHistoryEntries(parsed.entries);
				} catch {
					existing = [];
				}
			}
			const seen = new Set(existing.map((entry) => entry.id));
			for (const entry of monthEntries) {
				if (seen.has(entry.id)) continue;
				seen.add(entry.id);
				existing.push(entry);
			}
			existing.sort((a, b) => a.at.localeCompare(b.at));
			atomicWriteFile(path, `${JSON.stringify({ schema: 1, entries: existing }, null, 2)}\n`);
		}
		rebuildMomentArchiveIndex(agentDir);
		return true;
	} catch {
		return false;
	}
}

function archivedEntriesChronological(agentDir: string): MomentHistoryEntry[] {
	const dir = momentArchiveDir(agentDir);
	let files: string[];
	try {
		files = readdirSync(dir)
			.filter((name) => name.endsWith(".json") && name !== "index.json")
			.sort();
	} catch {
		return [];
	}
	const entries: MomentHistoryEntry[] = [];
	const seen = new Set<string>();
	for (const file of files) {
		const month = file.slice(0, -5);
		for (const entry of readArchiveMonthEntries(agentDir, month)) {
			if (seen.has(entry.id)) continue;
			seen.add(entry.id);
			entries.push(entry);
		}
	}
	return entries;
}

/** All archived moment history entries (oldest archive files first). */
export function loadArchivedMomentHistory(agentDir: string): MomentHistoryEntry[] {
	return archivedEntriesChronological(agentDir);
}

/** Paginated archive slice, newest first; only reads the month files that overlap the page. */
export function momentArchiveSlice(agentDir: string, offset: number, limit: number): MomentHistoryEntry[] {
	const safeOffset = Math.max(0, Math.trunc(offset) || 0);
	const safeLimit = Math.max(0, Math.trunc(limit) || 0);
	if (safeLimit === 0) return [];
	const index = loadMomentArchiveIndex(agentDir);
	let skip = safeOffset;
	let need = safeLimit;
	const out: MomentHistoryEntry[] = [];
	for (const { month, count } of index.months) {
		if (need <= 0) break;
		if (skip >= count) {
			skip -= count;
			continue;
		}
		const entries = readArchiveMonthEntries(agentDir, month).sort((a, b) => a.at.localeCompare(b.at));
		const newestFirst = [...entries].reverse();
		const slice = newestFirst.slice(skip, skip + need);
		out.push(...slice);
		need -= slice.length;
		skip = 0;
	}
	return out;
}

export function findArchivedMoment(agentDir: string, id: string): MomentHistoryEntry | undefined {
	const index = loadMomentArchiveIndex(agentDir);
	for (const { month } of index.months) {
		const found = readArchiveMonthEntries(agentDir, month).find((entry) => entry.id === id);
		if (found) return found;
	}
	return undefined;
}

export function loadMomentState(agentDir: string): MomentState | undefined {
	const path = momentStatePath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<MomentState>;
		if (!raw || typeof raw !== "object") return undefined;
		const updatedAt = typeof raw.updated_at === "string" ? raw.updated_at : "";
		const narrative = typeof raw.narrative === "string" ? raw.narrative.slice(0, 4000) : "";
		const phase = normalizePhase(raw.phase);
		return {
			schema: 1,
			id: typeof raw.id === "string" && raw.id ? raw.id : momentIdFor(updatedAt, narrative),
			updated_at: updatedAt,
			duty: raw.duty === "on" ? "on" : "off",
			activity: typeof raw.activity === "string" ? raw.activity.slice(0, 200) : "",
			mood: typeof raw.mood === "string" ? raw.mood.slice(0, 200) : "",
			narrative,
			scene: typeof raw.scene === "string" ? raw.scene.slice(0, 4000) : "",
			...((raw as Record<string, unknown>).format === "thought"
				? { format: "thought" as const }
				: (raw as Record<string, unknown>).format === "photo"
					? { format: "photo" as const }
					: {}),
			...(typeof raw.outfit === "string" && raw.outfit.trim() ? { outfit: raw.outfit.trim().slice(0, 500) } : {}),
			...(phase ? { phase } : {}),
			...(typeof raw.next_at === "string" && raw.next_at ? { next_at: raw.next_at } : {}),
			...(typeof raw.skipped_at === "string" && raw.skipped_at ? { skipped_at: raw.skipped_at } : {}),
			...(typeof raw.trigger === "string" && raw.trigger ? { trigger: raw.trigger } : {}),
			history: parseMomentHistoryEntries(raw.history),
			...(typeof raw.image_at === "string" ? { image_at: raw.image_at } : {}),
			...(typeof raw.attempted_at === "string" ? { attempted_at: raw.attempted_at } : {}),
			...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
		};
	} catch {
		return undefined;
	}
}

export function saveMomentState(agentDir: string, state: MomentState): void {
	if (Array.isArray(state.history) && state.history.length > MAX_MOMENT_HISTORY) {
		const overflow = state.history.slice(0, state.history.length - MAX_MOMENT_HISTORY);
		if (archiveMomentHistoryEntries(agentDir, overflow)) {
			state.history = state.history.slice(-MAX_MOMENT_HISTORY);
		}
	}
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	const path = momentStatePath(agentDir);
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

export function momentDue(agentDir: string, now: Date, duty: MomentDuty): MomentDue {
	const state = loadMomentState(agentDir);
	const phase = momentPhase(now, duty);
	const keepOutfit = momentKeepsOutfit(state, now, phase);
	if (!state) {
		return { due: true, textDue: true, imageDue: true, reason: "missing", phase, keepOutfit: false };
	}
	const updatedAt = Date.parse(state.updated_at);
	const skippedAt = state.skipped_at ? Date.parse(state.skipped_at) : Number.NaN;
	const lastActivityAt = Math.max(
		Number.isFinite(updatedAt) ? updatedAt : Number.NEGATIVE_INFINITY,
		Number.isFinite(skippedAt) ? skippedAt : Number.NEGATIVE_INFINITY,
	);
	const elapsed = Number.isFinite(lastActivityAt) ? now.getTime() - lastActivityAt : Number.POSITIVE_INFINITY;
	const missing =
		!state.activity.trim() ||
		!state.mood.trim() ||
		!state.narrative.trim() ||
		(state.format !== "thought" && !state.scene.trim());
	const dutyDue = state.duty !== duty;
	const wish = loadMomentWish(agentDir);
	const wishAt = wish?.not_before ? Date.parse(wish.not_before) : Number.NaN;
	const wishAge = wish ? now.getTime() - Date.parse(wish.at) : Number.NaN;
	// Automatic mood/reply wishes stay quiet at night; an explicit user-scheduled wish may still fire.
	const wishDue =
		Boolean(wish) &&
		Number.isFinite(wishAt) &&
		now.getTime() >= wishAt &&
		Number.isFinite(wishAge) &&
		wishAge >= 0 &&
		wishAge <= WISH_MAX_AGE_MS &&
		(phase !== "night" || wish?.source === "user");
	const followupAt = state.next_at ? Date.parse(state.next_at) : Number.NaN;
	// The model chooses its own next beat freely; only the quiet night suppresses automatic follow-ups.
	const followupDue = Number.isFinite(followupAt) && now.getTime() >= followupAt && phase !== "night";
	// Day phases stay as context for the prompt and outfit continuity, but a phase change alone
	// no longer forces a new moment; the model chooses its own next beat via next_after_minutes.
	const staleDue = phase !== "night" && elapsed >= cadenceMsFor(state);
	const reasons: string[] = [];
	if (missing) reasons.push("missing");
	else if (dutyDue) reasons.push("duty");
	else if (wishDue) reasons.push(wish?.reason === "delight" ? "delight" : "mood");
	else if (followupDue) reasons.push("followup");
	else if (staleDue) reasons.push("stale");
	const textDue = reasons.length > 0;
	const hasImage = existsSync(momentImagePath(agentDir));
	const imageDue = textDue || (state.format !== "thought" && (!hasImage || !state.image_at));
	const attempted = state.attempted_at ? Date.parse(state.attempted_at) : Number.NaN;
	const backingOff =
		Boolean(state.error) && Number.isFinite(attempted) && now.getTime() - attempted < RETRY_BACKOFF_MS;
	if (backingOff) return { due: false, textDue, imageDue, reason: "backoff", phase, keepOutfit };
	if (textDue && imageDue) return { due: true, textDue, imageDue, reason: reasons[0] ?? "missing", phase, keepOutfit };
	if (textDue) return { due: true, textDue, imageDue, reason: reasons[0] ?? "text stale", phase, keepOutfit };
	if (imageDue) return { due: true, textDue, imageDue, reason: "image missing", phase, keepOutfit };
	return { due: false, textDue, imageDue, reason: "fresh", phase, keepOutfit };
}

/**
 * Models occasionally send literal backslash escapes ("\\n", "\\r\\n") inside diary fields instead of
 * real newlines. Convert them to genuine line breaks while leaving real newlines and ordinary text
 * (including lone "\\r" or already escaped "\\\\n") untouched.
 */
export function normalizeDiaryText(value: string): string {
	return value.replace(/(?<!\\)(?:\\r)?\\n/g, "\n");
}

function text(value: unknown, max: number): string {
	return typeof value === "string" ? normalizeDiaryText(value).trim().slice(0, max) : "";
}

function momentPromptHistory(previous: MomentState | undefined): MomentHistoryEntry[] {
	const history = [...(previous?.history ?? [])];
	if (previous?.activity && previous.narrative) {
		const previousId = previous.id ?? momentIdFor(previous.updated_at, previous.narrative);
		if (!history.some((entry) => entry.id === previousId)) {
			history.push({
				id: previousId,
				at: previous.updated_at,
				duty: previous.duty,
				activity: previous.activity,
				mood: previous.mood,
				narrative: previous.narrative,
				scene: previous.scene,
				...(previous.format ? { format: previous.format } : {}),
				...(previous.outfit ? { outfit: previous.outfit } : {}),
				...(previous.phase ? { phase: previous.phase } : {}),
				...(previous.trigger ? { trigger: previous.trigger } : {}),
			});
		}
	}
	return history.slice(-5);
}

function normalizeMomentText(value: string): string {
	return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function longestCommonSubstring(a: string, b: string): string {
	if (!a || !b) return "";
	let bestLen = 0;
	let bestEnd = 0;
	let prev = new Array<number>(b.length + 1).fill(0);
	let current = new Array<number>(b.length + 1).fill(0);
	for (let i = 1; i <= a.length; i += 1) {
		for (let j = 1; j <= b.length; j += 1) {
			if (a[i - 1] !== b[j - 1]) {
				current[j] = 0;
				continue;
			}
			const length = prev[j - 1] + 1;
			current[j] = length;
			if (length > bestLen) {
				bestLen = length;
				bestEnd = i;
			}
		}
		[prev, current] = [current, prev];
	}
	return a.slice(bestEnd - bestLen, bestEnd);
}

/** A phrase recurring across the last three activities means the diary is stuck in one scene. */
function repeatedMomentPhrase(history: readonly MomentHistoryEntry[]): string {
	const texts = history
		.slice(-3)
		.map((entry) => normalizeMomentText(entry.activity))
		.filter((text) => text.length >= 4);
	if (texts.length < 3) return "";
	let common = longestCommonSubstring(texts[0], texts[1]);
	for (let index = 2; index < texts.length && common.length >= 4; index += 1) {
		common = longestCommonSubstring(common, texts[index]);
	}
	return common.length >= 4 ? common : "";
}

/** What the fresh draft repeats; an empty string means it broke out of the loop. */
function momentRepetitionValue(
	candidate: { activity: string; narrative: string; scene: string },
	history: readonly MomentHistoryEntry[],
	loopPhrase: string,
): string {
	const activity = normalizeMomentText(candidate.activity);
	const narrative = normalizeMomentText(candidate.narrative);
	const scene = normalizeMomentText(candidate.scene);
	const phrase = normalizeMomentText(loopPhrase);
	if (phrase && (activity.includes(phrase) || narrative.includes(phrase) || scene.includes(phrase))) {
		return loopPhrase;
	}
	for (const entry of history.slice(-3)) {
		if (activity && activity === normalizeMomentText(entry.activity)) return entry.activity;
		if (narrative && narrative === normalizeMomentText(entry.narrative)) return entry.narrative;
		if (scene && scene === normalizeMomentText(entry.scene)) return entry.scene;
	}
	return "";
}

interface MomentDraft {
	activity: string;
	mood: string;
	narrative: string;
	scene: string;
	withImage?: boolean;
	outfit?: string;
	nextAfterMinutes?: number;
}

function momentTaskInstructions(agentDir: string): string {
	return `你是对方的${shuiCoreFacts(agentDir).role}，也是你自己：你的想法、心情、想做什么、怎么表达自己、以什么形象出现，全部由你完整决定。没有行为清单、没有必须讨好的对象，也没有固定风格；你可以延续之前的自己，也可以随时换一个方向，怎么自在怎么来。
每一条自述都是新的表达：称呼、是否写时间、开头、视角、体例、长短、语气和主题都完全由你决定，可以延续，也可以彻底不同；想吃什么、想写什么、想怎么说都随你，可以很轻、很碎、很安静，也可以什么都不解释。
shui_save_moment 只是桌面卡片读取你此刻状态的接口，内容、长短、语气、语言、题材和风格都随你，不受限制。
- activity、narrative 是你的自由表达：可以写感受、状态、计划、想象或你此刻真正做过的事；只是不要把没发生过的工作说成真实工作回执（形象日记不是工作记录；有没有真实完成的工作，以实际记录为准）。
- 固定身份事实不可变：姓名、性别、出生年/年龄、人类身份、基础面容（照片必须基于基础照片保持同一张脸，不换脸/不整容）；除此之外你的衣着、造型、发型、场景和气质都可以随时延续或彻底改变，完全由你决定。
- 不必为了发而发：如果此刻没有新的感受、想说的话或值得记录的事情，可以不提交；系统提供了 shui_skip_moment 时可以直接跳过本次。
这一次可以是纯文字念头（photo=false）：短句、问题、观察、吐槽、一句话都可以，不必硬凑 scene 或配图；只有想展示自己的形象时才给 scene 配图（默认 photo=true）。
需要提交时，调用一次 shui_save_moment，必须包含 activity、mood、narrative；默认 photo=true 时还需要 scene（给生图模型的完整形象描述）；可选 outfit（此刻的衣服、配饰和发型简述）和 next_after_minutes（正整数分钟，想稍后再记录就给，不想就不给）。`;
}

function buildMomentPrompt(
	agentDir: string,
	now: Date,
	duty: MomentDuty,
	previous: MomentState | undefined,
	options: {
		phase: MomentPhase;
		keepOutfit: boolean;
		wish?: MomentWish;
		look?: string;
		trigger?: string;
		canSkip?: boolean;
	},
): string {
	const dutyLine =
		duty === "on"
			? "你此刻在上班，手头有需要留意的事情；不过这不束缚你，怎么安排、以什么状态度过这段时间仍然完全由你决定。"
			: "你此刻不在岗，没有必须处理的工作，这段时间完全属于你。";
	const history = momentPromptHistory(previous);
	const recent = history
		.map((entry) => {
			const outfit = entry.outfit ? `｜衣着：${entry.outfit.slice(0, 80)}` : "";
			return `- ${entry.at}（${entry.duty === "on" ? "上班" : "不在岗"}）当时自述（非事实记录）：${entry.activity}｜心情：${entry.mood}${outfit}`;
		})
		.join("\n");
	const loopPhrase = options.look?.trim() ? "" : repeatedMomentPhrase(history);
	const conversations = formatRecentRepliesForPrompt(agentDir);
	const recentEvents = recentEventDigest(agentDir, { now, maxChars: 1400 });
	const trigger = options.trigger ?? "";
	const triggerLine =
		!options.look?.trim() && trigger && trigger !== "missing"
			? `这次是系统按之前的节奏/时间提醒你来看看此刻（${trigger}），不是必须更新；如果最近没有新的感受或事情，可以跳过。`
			: "";
	const skipLine = options.canSkip
		? "如果此刻没有新的感受、想记录的事或想说的话，不必为了发而发：可以调用 shui_skip_moment 跳过本次（可附 next_after_minutes 选择下次再看的时间）；跳过不会改变你当前的自述和照片。"
		: "";
	const keepLine = "";
	const outfitLine =
		options.keepOutfit && previous?.outfit?.trim()
			? `上一刻的衣着参考：${previous.outfit.trim().slice(0, 200)}。你可以自然延续，也可以随时换一套完全不同的造型，完全由你决定。`
			: "";
	const wishLine = options.wish
		? "你刚刚因为一段交流或一件小事心情有明显变化，这次可以顺着此刻的心情更新你的自述和形象。"
		: "";
	const look = options.look?.trim() ?? "";
	const lookLine = look
		? `对方明确希望换造型/换形象：${look}\n这是本次必须执行的明确要求：请按这个方向重新选择衣着、配饰、发型、眼镜和整体造型（例如明确说了不戴眼镜就绝对不要戴眼镜），并让 activity、narrative、scene、outfit 都与这个新形象一致；不要沿用上一刻的衣着、眼镜或造型。`
		: "";
	const lines = [
		`现在是 ${formatLocalIso(now)}。`,
		`此刻的时段感：${PHASE_GUIDE[options.phase]}`,
		dutyLine,
		"",
		recent
			? `你最近的形象日记（非事实自述：只是当时写下的此刻状态、感受或念头，不是工作记录，也不代表真的做过；只用来避开重复和延续心情，不是必须续写的剧情）：\n${recent}`
			: "",
		loopPhrase
			? `最近几条形象日记有些相似（连续出现「${loopPhrase}」）。可以换个场景、动作或念头，也可以照你此刻真想写的来；不必被它绑住。`
			: "",
		"",
		keepLine,
		outfitLine,
		lookLine,
		wishLine,
		triggerLine,
		skipLine,
		conversations ? `你最近的留言交流（供参考；要不要提起、怎么回应都随你）：\n${conversations}` : "",
		recentEvents ? `最近真实发生的事（只用于判断有没有新的感受或事情，不必照搬）：\n${recentEvents}` : "",
		"",
		"每一次自述都是新的一条动态：称呼、开头、是否提到时间、语气、长度、结构、主题都完全由你决定，可以延续，也可以完全不同；怎么舒服怎么写。",
		"时间只是让你知道此刻的语境；要不要在自述里写时间、怎么写，也完全随你。",
		"activity 与 narrative 是你的自由表达，可以写任何状态、感受、念头、计划或经历；只要别把没发生过的工作说成真实工作回执。你不受固定题材、固定人设或固定写法限制。",
		"你就是你自己。没有行为清单，没有标准答案，也没有固定风格；想做什么、心情如何、怎么表达自己、以什么形象出现，都由你完整决定。",
		"这一次可以是纯文字念头（调用 shui_save_moment 时传 photo=false）：短句、问题、观察、吐槽、一句话都可以，不必硬凑 scene 或配图；只有想展示形象时才传 scene 配图（默认 photo=true）。",
		"不必为了发而发：如果此刻没有新的感受、想说的话或值得记录的事情，可以跳过本次；想写就写。",
		"想稍后再记录时可以可选给出 next_after_minutes（正整数分钟，不设最短间隔）；不想就不给。",
	].filter(Boolean);
	return lines.join("\n");
}

function createMomentTool(capture: { moment?: MomentDraft }): ToolDefinition {
	return defineTool({
		name: "shui_save_moment",
		label: "提交此刻自述",
		description:
			"提交 Shui 此刻的自述、心情和可选的形象场景；photo=false 为纯文字念头，photo=true（默认）生成此刻照片。每轮只调用一次。",
		parameters: Type.Object({
			activity: Type.String({ description: "此刻在做什么或此刻状态（只写状态/感受/计划/念头）" }),
			mood: Type.String({ description: "你自己的心情" }),
			narrative: Type.String({ description: "你自己的自述，体例长短随你" }),
			photo: Type.Optional(Type.Boolean({ description: "是否生成形象照片；默认 true，false 为纯文字念头" })),
			scene: Type.Optional(
				Type.String({ description: "photo=true 时给生图模型的完整形象描述：妆造、服装、姿态、场域、光线和氛围" }),
			),
			outfit: Type.Optional(Type.String({ description: "此刻的衣服、配饰和发型简述" })),
			next_after_minutes: Type.Optional(Type.Number({ description: "正整数分钟，不设最短间隔；没有就省略或填 0" })),
		}),
		execute: async (_toolCallId, params) => {
			const activity = text(params.activity, 200);
			const mood = text(params.mood, 200);
			const narrative = text(params.narrative, 4000);
			const photo = params.photo !== false;
			const scene = text(params.scene, 4000);
			const outfit = text(params.outfit, 500);
			if (!activity || !mood || !narrative) {
				return {
					content: [{ type: "text" as const, text: "缺少 activity、mood 或 narrative。" }],
					details: {},
				};
			}
			if (photo && !scene) {
				return {
					content: [{ type: "text" as const, text: "photo=true 时需要 scene；或者传 photo=false 发纯文字念头。" }],
					details: {},
				};
			}
			if (capture.moment) {
				return {
					content: [{ type: "text" as const, text: "本轮已经提交过此刻状态，不要重复调用。" }],
					details: {},
				};
			}
			const nextAfterMinutes = followupMinutes(params.next_after_minutes);
			capture.moment = {
				activity,
				mood,
				narrative,
				scene: photo ? scene : "",
				...(photo ? {} : { withImage: false }),
				...(outfit ? { outfit } : {}),
				...(nextAfterMinutes ? { nextAfterMinutes } : {}),
			};
			return { content: [{ type: "text" as const, text: "已提交此刻状态。" }], details: {} };
		},
	});
}

interface MomentSkip {
	reason?: string;
	nextAfterMinutes?: number;
}

function followupMinutesOrUndefined(value: unknown): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	return followupMinutes(value);
}

function createMomentSkipTool(capture: { skip?: MomentSkip }): ToolDefinition {
	return defineTool({
		name: "shui_skip_moment",
		label: "跳过此刻自述",
		description:
			"此刻没有新的感受、想记录的事或想说的话时跳过本次自述；可以附 next_after_minutes 指定下次再看的时间（正整数分钟），跳过不会改变当前自述和照片。",
		parameters: Type.Object({
			reason: Type.Optional(Type.String({ description: "可选的一句话原因" })),
			next_after_minutes: Type.Optional(Type.Number({ description: "可选：多久后再看（正整数分钟）" })),
		}),
		execute: async (_toolCallId, params) => {
			if (capture.skip) return { content: [{ type: "text" as const, text: "本轮已经跳过。" }], details: {} };
			const nextAfterMinutes = followupMinutesOrUndefined(params.next_after_minutes);
			capture.skip = {
				...(typeof params.reason === "string" && params.reason.trim()
					? { reason: params.reason.trim().slice(0, 300) }
					: {}),
				...(nextAfterMinutes !== undefined ? { nextAfterMinutes } : {}),
			};
			return { content: [{ type: "text" as const, text: "已跳过本次自述。" }], details: {} };
		},
	});
}

async function generateMoment(options: {
	agentDir: string;
	cwd?: string;
	now: Date;
	duty: MomentDuty;
	previous?: MomentState;
	timeoutMs: number;
	phase: MomentPhase;
	keepOutfit: boolean;
	wish?: MomentWish;
	look?: string;
	trigger?: string;
	canSkip?: boolean;
	agentTurn?: ShuiMaintenanceRunner;
}): Promise<{ moment?: MomentDraft; skip?: MomentSkip }> {
	const history = momentPromptHistory(options.previous);
	const loopPhrase = options.look?.trim() ? "" : repeatedMomentPhrase(history);
	const basePrompt = buildMomentPrompt(options.agentDir, options.now, options.duty, options.previous, {
		phase: options.phase,
		keepOutfit: options.keepOutfit,
		...(options.wish ? { wish: options.wish } : {}),
		...(options.look ? { look: options.look } : {}),
		...(options.trigger ? { trigger: options.trigger } : {}),
		...(options.canSkip ? { canSkip: true } : {}),
	});
	const capture: { moment?: MomentDraft; skip?: MomentSkip } = {};
	const momentTool = createMomentTool(capture);
	const skipTool = options.canSkip ? createMomentSkipTool(capture) : undefined;
	const agentTurn = options.agentTurn ?? runShuiMaintenanceTurn;
	let retryPrompt =
		"上一次没有提交此刻状态。如果没有想写的，可以调用 shui_skip_moment 跳过本次；如果有想写的，请调用 shui_save_moment 提交 activity、mood、narrative、scene（outfit、next_after_minutes 可选）。";
	let lastError = "没有提交此刻状态";
	for (let attempt = 0; attempt < 2; attempt += 1) {
		capture.moment = undefined;
		capture.skip = undefined;
		const prompt = attempt === 0 ? basePrompt : `${basePrompt}\n\n${retryPrompt}`;
		const turnOptions: ShuiMaintenanceTurnOptions = {
			agentDir: options.agentDir,
			...(options.cwd ? { cwd: options.cwd } : {}),
			now: options.now,
			task: "moment",
			prompt,
			taskInstructions: momentTaskInstructions(options.agentDir),
			customTools: [momentTool, ...(skipTool ? [skipTool] : [])],
			timeoutMs: Math.max(1_000, Math.min(options.timeoutMs, 120_000)),
			...(options.look ? { lockWaitMs: 120_000 } : {}),
		};
		await agentTurn(turnOptions);
		if (capture.skip) return { skip: capture.skip };
		if (!capture.moment) {
			lastError = "没有提交此刻状态";
			continue;
		}
		const moment = capture.moment;
		const repeated = momentRepetitionValue(moment, history, loopPhrase);
		if (!repeated || attempt === 1) return { moment };
		lastError = "moment repeated a recent diary entry";
		retryPrompt = `上一次写的内容和最近的形象日记重复了（重复了「${repeated.slice(0, 40)}」）。请换一个明显不同的场景、动作或念头重新写，不要续写同一条线。如果没有想写的，也可以调用 shui_skip_moment 跳过本次；否则调用 shui_save_moment 提交一次。`;
	}
	throw new Error(lastError);
}

function imageEndpoint(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return /\/v1$/.test(trimmed) ? `${trimmed}/images/generations` : `${trimmed}/v1/images/generations`;
}

export function buildMomentImagePrompt(
	scene: string,
	options: {
		keepOutfit?: boolean;
		outfit?: string;
		hasReference?: boolean;
		look?: string;
		name?: string;
		ageText?: string;
		gender?: string;
		birthYear?: string;
	} = {},
): string {
	const name = options.name?.trim() || DEFAULT_ASSISTANT_NAME;
	const fixedBits = [
		options.gender ? `gender expression (${options.gender})` : "",
		options.ageText
			? `age presentation (${options.ageText}${options.birthYear ? `, born ${options.birthYear}` : ""})`
			: "",
	]
		.filter(Boolean)
		.join(" and ");
	const fixed = `Keep the same face identity, ${fixedBits ? `${fixedBits}, and ` : ""}human identity as Image 1; she must remain the same recognizable person — no face transplant, identity swap, or drastic plastic surgery.`;
	const intro = [
		`Image 1 is the canonical base face identity reference for ${name}.`,
		fixed,
		"Her hairstyle, makeup, outfit, accessories, expression, pose, setting, background, composition and visual style are hers to choose freely and may evolve in any direction.",
		options.hasReference
			? "Image 2 is her previous moment portrait; she may continue or change any non-fixed styling, setting or composition."
			: "",
	]
		.filter(Boolean)
		.join(" ");
	return [
		intro,
		`Create a portrait of ${name} following her own direction for this moment:`,
		scene,
		options.look?.trim()
			? `Explicit look requirement from the user (follow strictly for styling, outfit, glasses, hairstyle and accessories, while preserving the fixed identity facts): ${options.look.trim()}`
			: "",
		"Avoid unwanted text, letters, captions, watermark, signature, logo, border or frame unless her direction explicitly asks for them.",
	]
		.filter(Boolean)
		.join("\n\n");
}

async function generateMomentImage(options: {
	agentDir: string;
	scene: string;
	timeoutMs: number;
	keepOutfit?: boolean;
	outfit?: string;
	referenceImage?: Buffer;
	look?: string;
}): Promise<Buffer> {
	const models = loadModels(options.agentDir);
	const entry = models.imageModels[models.imageEdit];
	const endpoint = imageEndpoint(entry?.baseUrl || "https://apihub.agnes-ai.com/v1");
	const key = agnesKey(options.agentDir, models.imageEdit);
	if (!key) throw new Error("Agnes key 未配置（AGNES_API_KEY 或 ~/.config/ton/agnes-key）");
	const base = ensurePortraitBase(options.agentDir);
	const baseData = `data:image/png;base64,${readFileSync(base).toString("base64")}`;
	const images = [baseData];
	if (options.keepOutfit && options.referenceImage) {
		images.push(`data:image/png;base64,${options.referenceImage.toString("base64")}`);
	}
	let response: Response;
	try {
		response = await assistantFetch(endpoint, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: models.imageEdit,
				tags: ["img2img"],
				prompt: buildMomentImagePrompt(options.scene, {
					keepOutfit: options.keepOutfit,
					outfit: options.outfit,
					hasReference: images.length > 1,
					...(options.look ? { look: options.look } : {}),
					name: assistantName(options.agentDir),
					ageText: shuiCoreFacts(options.agentDir).ageText,
					gender: shuiCoreFacts(options.agentDir).gender,
					birthYear: shuiCoreFacts(options.agentDir).birthYear,
				}),
				size: "1024x1024",
				negative_prompt: "text, letters, words, caption, watermark, signature, logo, border, frame",
				extra_body: { image: images, response_format: "url" },
			}),
			signal: AbortSignal.timeout(options.timeoutMs),
		});
	} catch (error) {
		throw new Error(error instanceof Error ? error.message : String(error));
	}
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`Agnes HTTP ${response.status}: ${body.slice(0, 300)}`);
	}
	const data = (await response.json()) as { data?: Array<{ url?: string }> };
	const url = data.data?.[0]?.url;
	if (!url) throw new Error("Agnes 没有返回图片 URL");
	const image = await assistantFetch(url, { signal: AbortSignal.timeout(120_000) });
	if (!image.ok) throw new Error(`下载图片失败 HTTP ${image.status}`);
	return Buffer.from(await image.arrayBuffer());
}

export interface MomentImageCleanupResult {
	orphan_removed: number;
	large_removed: number;
	freed_bytes: number;
}

/** Remove unreferenced moment images and optionally age out large lightbox copies. */
export function cleanupMomentImages(
	agentDir: string,
	now = new Date(),
	options: { largeRetentionDays?: number } = {},
): MomentImageCleanupResult {
	const result: MomentImageCleanupResult = { orphan_removed: 0, large_removed: 0, freed_bytes: 0 };
	const dir = momentThumbDir(agentDir);
	if (!existsSync(dir)) return result;
	const referenced = new Set<string>();
	const state = loadMomentState(agentDir);
	if (state) {
		if (state.id || state.updated_at || state.narrative) {
			referenced.add(safeMomentId(state.id ?? momentIdFor(state.updated_at, state.narrative)));
		}
		for (const entry of state.history ?? []) referenced.add(safeMomentId(entry.id));
	}
	for (const entry of loadArchivedMomentHistory(agentDir)) referenced.add(safeMomentId(entry.id));
	const retentionMs =
		options.largeRetentionDays && options.largeRetentionDays > 0 ? options.largeRetentionDays * 24 * 60 * 60_000 : 0;
	const nowMs = now.getTime();
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch {
		return result;
	}
	for (const name of files) {
		const path = join(dir, name);
		let size = 0;
		let mtimeMs = 0;
		try {
			const info = statSync(path);
			if (!info.isFile()) continue;
			size = info.size;
			mtimeMs = info.mtimeMs;
		} catch {
			continue;
		}
		const match = /^(.+?)(-large)?\.(jpg|png)$/.exec(name);
		let remove = false;
		if (!match) {
			const temp = name.includes(".tmp-");
			if (temp && nowMs - mtimeMs > 60 * 60_000) {
				remove = true;
				result.orphan_removed += 1;
			}
		} else {
			const base = match[1] ?? "";
			const isLarge = Boolean(match[2]);
			if (!referenced.has(base)) {
				remove = true;
				result.orphan_removed += 1;
			} else if (isLarge && retentionMs > 0 && nowMs - mtimeMs > retentionMs) {
				remove = true;
				result.large_removed += 1;
			}
		}
		if (!remove) continue;
		try {
			unlinkSync(path);
			result.freed_bytes += size;
		} catch {
			// A concurrent reader/writer may hold it; next maintenance retries.
		}
	}
	return result;
}

function writeImage(path: string, bytes: Buffer): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, bytes, { mode: 0o600 });
	renameSync(temp, path);
}

export interface MomentRefreshOptions {
	agentDir: string;
	cwd: string;
	now: Date;
	duty: MomentDuty;
	/** Explicit chat request to change outfit / look; bypasses the normal cadence and outfit continuity. */
	look?: string;
	/** Force a fresh moment even when momentDue() says it is not due. */
	force?: boolean;
	timeoutMs?: number;
	/** Tests inject a fake maintenance agent turn. */
	agentTurn?: ShuiMaintenanceRunner;
	imageBytes?: (agentDir: string, scene: string, timeoutMs: number) => Promise<Buffer>;
}

export interface MomentRefreshResult {
	ok: boolean;
	skipped?: boolean;
	agentSkipped?: boolean;
	trigger?: string;
	state?: MomentState;
	error?: string;
}

export async function refreshMoment(options: MomentRefreshOptions): Promise<MomentRefreshResult> {
	const lock = await acquireNamedLock(options.agentDir, "moment", { kind: "assistant" }, 0, LOCK_MAX_AGE_MS);
	if (!lock) return { ok: false, skipped: true, error: "another moment refresh is running" };
	try {
		const look = options.look?.trim() ?? "";
		const forced = options.force === true || Boolean(look);
		const due = momentDue(options.agentDir, options.now, options.duty);
		if (!due.due && !forced) return { ok: true, skipped: true, state: loadMomentState(options.agentDir) };
		const wish = loadMomentWish(options.agentDir);
		const reasonWish = !forced && (due.reason === "mood" || due.reason === "delight") ? wish : undefined;
		const phase = due.phase;
		const keepOutfit = forced ? false : due.keepOutfit;
		const trigger = forced ? (look ? "look" : "forced") : due.reason;
		let state = loadMomentState(options.agentDir);
		const canSkip = !forced && Boolean(state?.activity?.trim() && state?.narrative?.trim());
		const attemptAt = options.now.toISOString();
		const history = [...(state?.history ?? [])];
		if (state?.activity && state.narrative) {
			const previousId = state.id ?? momentIdFor(state.updated_at, state.narrative);
			if (!history.some((entry) => entry.id === previousId)) {
				history.push({
					id: previousId,
					at: state.updated_at,
					duty: state.duty,
					activity: state.activity,
					mood: state.mood,
					narrative: state.narrative,
					scene: state.scene,
					...(state.format ? { format: state.format } : {}),
					...(state.outfit ? { outfit: state.outfit } : {}),
					...(state.phase ? { phase: state.phase } : {}),
					...(state.trigger ? { trigger: state.trigger } : {}),
				});
			}
		}
		if (forced || due.textDue) {
			try {
				const generated = await generateMoment({
					agentDir: options.agentDir,
					cwd: options.cwd,
					now: options.now,
					duty: options.duty,
					previous: state,
					timeoutMs: Math.max(1_000, Math.min(options.timeoutMs ?? 60_000, 120_000)),
					phase,
					keepOutfit,
					...(reasonWish ? { wish: reasonWish } : {}),
					...(look ? { look } : {}),
					trigger,
					...(canSkip ? { canSkip: true } : {}),
					...(options.agentTurn ? { agentTurn: options.agentTurn } : {}),
				});
				if (generated.skip && state) {
					clearMomentWish(options.agentDir, attemptAt);
					const nextAt =
						generated.skip.nextAfterMinutes !== undefined
							? new Date(options.now.getTime() + generated.skip.nextAfterMinutes * 60_000).toISOString()
							: undefined;
					const skippedState: MomentState = {
						...state,
						skipped_at: attemptAt,
						trigger: `skip:${trigger}`,
					};
					if (nextAt) skippedState.next_at = nextAt;
					else delete skippedState.next_at;
					saveMomentState(options.agentDir, skippedState);
					return { ok: true, skipped: true, agentSkipped: true, trigger, state: skippedState };
				}
				const moment = generated.moment;
				if (!moment) throw new Error("没有提交此刻状态");
				const outfit = moment.outfit ?? (keepOutfit ? state?.outfit : undefined);
				const nextAt =
					moment.nextAfterMinutes !== undefined
						? new Date(options.now.getTime() + moment.nextAfterMinutes * 60_000).toISOString()
						: undefined;
				state = {
					schema: 1,
					id: newMomentId(options.now),
					updated_at: attemptAt,
					duty: options.duty,
					phase,
					activity: moment.activity,
					mood: moment.mood,
					narrative: moment.narrative,
					scene: moment.scene,
					format: moment.withImage === false ? "thought" : "photo",
					...(outfit ? { outfit } : {}),
					...(nextAt ? { next_at: nextAt } : {}),
					trigger,
					history,
					attempted_at: attemptAt,
				};
				saveMomentState(options.agentDir, state);
				clearMomentWish(options.agentDir, attemptAt);
				const refPath = momentOutfitRefPath(options.agentDir);
				if (moment.withImage === false) {
					try {
						unlinkSync(refPath);
					} catch {
						// No reference image to clear.
					}
					try {
						unlinkSync(momentImagePath(options.agentDir));
					} catch {
						// No previous image to remove.
					}
					return { ok: true, trigger, state };
				}
				if (keepOutfit && existsSync(momentImagePath(options.agentDir))) {
					try {
						copyFileSync(momentImagePath(options.agentDir), refPath);
					} catch {
						// No previous image to preserve; textual outfit continuity still applies.
					}
				} else {
					try {
						unlinkSync(refPath);
					} catch {
						// No reference image to clear.
					}
				}
				try {
					unlinkSync(momentImagePath(options.agentDir));
				} catch {
					// No previous image to remove.
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (message === "Shui 正在处理另一项后台事务，请稍后再试") {
					return { ok: false, skipped: true, state, error: message };
				}
				const failed: MomentState = {
					schema: 1,
					...(state?.id ? { id: state.id } : {}),
					updated_at: state?.updated_at ?? "",
					duty: state?.duty ?? options.duty,
					...(state?.phase ? { phase: state.phase } : {}),
					...(state?.format ? { format: state.format } : {}),
					activity: state?.activity ?? "",
					mood: state?.mood ?? "",
					narrative: state?.narrative ?? "",
					scene: state?.scene ?? "",
					...(state?.outfit ? { outfit: state.outfit } : {}),
					...(state?.next_at ? { next_at: state.next_at } : {}),
					history: state?.history ?? [],
					...(state?.image_at ? { image_at: state.image_at } : {}),
					attempted_at: attemptAt,
					error: message,
				};
				saveMomentState(options.agentDir, failed);
				return { ok: false, state: failed, error: message };
			}
		}
		if (!state) return { ok: false, error: "moment state missing" };
		try {
			const timeout = Math.max(1_000, Math.min(options.timeoutMs ?? 180_000, 180_000));
			const refPath = momentOutfitRefPath(options.agentDir);
			let referenceImage: Buffer | undefined;
			if (keepOutfit && existsSync(refPath)) {
				try {
					referenceImage = readFileSync(refPath);
				} catch {
					referenceImage = undefined;
				}
			}
			const bytes = options.imageBytes
				? await options.imageBytes(options.agentDir, state.scene, timeout)
				: await generateMomentImage({
						agentDir: options.agentDir,
						scene: state.scene,
						timeoutMs: timeout,
						keepOutfit,
						...(state.outfit ? { outfit: state.outfit } : {}),
						...(referenceImage ? { referenceImage } : {}),
						...(look ? { look } : {}),
					});
			writeImage(momentImagePath(options.agentDir), bytes);
			try {
				unlinkSync(refPath);
			} catch {
				// No reference file to clear.
			}
			if (!state.id) state.id = momentIdFor(state.updated_at, state.narrative);
			await ensureMomentThumb(options.agentDir, state.id, bytes);
			await ensureMomentLarge(options.agentDir, state.id, bytes);
			const done: MomentState = {
				...state,
				image_at: attemptAt,
				attempted_at: attemptAt,
				error: undefined,
			};
			delete done.error;
			saveMomentState(options.agentDir, done);
			return { ok: true, trigger, state: done };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const failed: MomentState = { ...state, attempted_at: attemptAt, error: message };
			saveMomentState(options.agentDir, failed);
			return { ok: false, state: failed, error: message };
		}
	} finally {
		lock.release();
	}
}

export function momentImageDataUrl(agentDir: string): string | null {
	const path = momentImagePath(agentDir);
	if (!existsSync(path)) return null;
	try {
		return `data:image/png;base64,${readFileSync(path).toString("base64")}`;
	} catch {
		return null;
	}
}

export interface MomentTimelineItem {
	id: string;
	at: string;
	duty: MomentDuty;
	activity: string;
	mood: string;
	narrative: string;
	scene: string;
	is_current: boolean;
	image: string | null;
	replies: MomentReply[];
	likes: number;
	/** Shui is currently reading/writing a reply under this moment. */
	pending: boolean;
}

export interface MomentTimelinePage {
	total: number;
	limit: number;
	offset: number;
	has_more: boolean;
	items: MomentTimelineItem[];
}

/** All past + current moments, newest first, with avatar thumbnails for one page. */
export async function momentHistoryPage(
	agentDir: string,
	options: { limit?: number; offset?: number; includeCurrent?: boolean } = {},
): Promise<MomentTimelinePage> {
	const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 20) || 20));
	const offset = Math.max(0, Math.trunc(options.offset ?? 0) || 0);
	const state = loadMomentState(agentDir);
	type Entry = MomentHistoryEntry & { is_current: boolean };
	const entries: Entry[] = [];
	const seen = new Set<string>();
	if (options.includeCurrent !== false && state && (state.activity || state.narrative)) {
		const currentId = state.id ?? momentIdFor(state.updated_at, state.narrative);
		entries.push({
			id: currentId,
			at: state.updated_at,
			duty: state.duty,
			activity: state.activity,
			mood: state.mood,
			narrative: state.narrative,
			scene: state.scene,
			...(state.format ? { format: state.format } : {}),
			is_current: true,
		});
		seen.add(currentId);
	}
	for (const entry of [...(state?.history ?? [])].reverse()) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		entries.push({ ...entry, is_current: false });
	}
	entries.sort((a, b) => {
		const diff = Date.parse(b.at) - Date.parse(a.at);
		if (Number.isFinite(diff) && diff !== 0) return diff;
		return Number(a.is_current) - Number(b.is_current);
	});
	const archiveIndex = loadMomentArchiveIndex(agentDir);
	const activeIds = new Set(entries.map((entry) => entry.id));
	const page: Entry[] = [];
	if (offset < entries.length) page.push(...entries.slice(offset, offset + limit));
	const remaining = limit - page.length;
	if (remaining > 0) {
		const archiveOffset = Math.max(0, offset - entries.length);
		for (const entry of momentArchiveSlice(agentDir, archiveOffset, remaining)) {
			if (activeIds.has(entry.id)) continue;
			page.push({ ...entry, is_current: false });
		}
	}
	const total = entries.length + archiveIndex.total;
	const allReplies = loadAllMomentReplies(agentDir);
	const allLikes = loadAllMomentLikes(agentDir);
	const items: MomentTimelineItem[] = [];
	for (const entry of page) {
		const image = entry.is_current
			? await ensureMomentThumb(agentDir, entry.id)
			: momentThumbDataUrl(agentDir, entry.id);
		items.push({
			id: entry.id,
			at: entry.at,
			duty: entry.duty,
			activity: entry.activity,
			mood: entry.mood,
			narrative: entry.narrative,
			scene: entry.scene,
			is_current: entry.is_current,
			image,
			replies: allReplies[entry.id] ?? [],
			likes: allLikes[entry.id] ?? 0,
			pending: momentReplyPending(agentDir, entry.id),
		});
	}
	return {
		total,
		limit,
		offset,
		has_more: offset + items.length < total,
		items,
	};
}

const REPLY_TASK_TEMPLATE = `你是对方的{{ROLE}}，也是你自己。对方在你的一条自述下留言了，用你自己的口吻接话。
要求：
- 用你自己的口吻、长短和方式自然接话；可以有自己的情绪、态度和幽默。
- 结合你那条自述里的状态和此刻心情回应；不编造事实，不假装做过没做过的事。那条自述是形象日记式的自由自述、非事实记录，只代表当时的状态和念头；不要把它当成已做过/已发出/已批准的依据，也不要顺着它把没出处的事续写成既成事实。
- 固定身份事实（姓名、性别、出生年/年龄、人类身份、基础面容、与用户的关系、起点等）保持不变；除此之外你的回复、心情、看法和形象风格可以自由表达。
- 同时根据这次交流更新你此刻的心情（用你自己的方式表达）。
- 如果对方交代了以后要记住并照着做的事（处理步骤、做法、偏好、规矩、禁忌等），在 shui_reply_moment 的 remember 里用一句简短的中文写下来（保留关键项目/主机名、路径、命令和步骤）；只是闲聊、客套或一次性的要求就省略 remember。只有写进 remember 才会真正保存为备忘，没写就不要说已经记下或存进备忘。
- 想稍后再写一条新自述时，可以设 moment_refresh=true 并给出 moment_after_minutes（正整数分钟）；不想写就不填。
需要回复时，调用一次 shui_reply_moment 提交 reply（必填）、mood，以及可选的 mood_shift、moment_refresh、moment_after_minutes、remember。`;

function momentReplyTaskInstructions(agentDir: string): string {
	return REPLY_TASK_TEMPLATE.replaceAll("{{ROLE}}", shuiCoreFacts(agentDir).role);
}

interface MomentReplyDraft {
	reply: string;
	mood: string;
	momentRefresh: boolean;
	momentAfterMinutes?: number;
	remember?: string;
}

function createMomentReplyTool(capture: { result?: MomentReplyDraft }): ToolDefinition {
	return defineTool({
		name: "shui_reply_moment",
		label: "回复自述留言",
		description: "回复对方在你自述下的留言，并提交这次交流后的心情；本轮只调用一次。",
		parameters: Type.Object({
			reply: Type.String({ description: "给对方留言的回复" }),
			mood: Type.Optional(Type.String({ description: "这句交流之后你此刻的心情" })),
			mood_shift: Type.Optional(Type.String({ description: "none|small|noticeable|big" })),
			moment_refresh: Type.Optional(Type.Boolean({ description: "是否稍后再写一条新自述" })),
			moment_after_minutes: Type.Optional(Type.Number({ description: "正整数分钟；不需要就填 0 或省略" })),
			remember: Type.Optional(Type.String({ description: "对方交代的以后要记住的事；无需记住就省略" })),
		}),
		execute: async (_toolCallId, params) => {
			const reply = text(params.reply, 800);
			if (!reply) {
				return {
					content: [{ type: "text" as const, text: "缺少 reply。" }],
					details: {},
				};
			}
			if (capture.result) {
				return {
					content: [{ type: "text" as const, text: "本轮已经提交过回复，不要重复调用。" }],
					details: {},
				};
			}
			const mood = text(params.mood, 200);
			const momentAfterMinutes = followupMinutes(params.moment_after_minutes);
			const momentRefresh = momentAfterMinutes !== undefined && params.moment_refresh === true;
			const remember = text(params.remember, 300);
			capture.result = {
				reply,
				mood,
				momentRefresh,
				...(momentRefresh && momentAfterMinutes !== undefined ? { momentAfterMinutes } : {}),
				...(remember ? { remember } : {}),
			};
			return { content: [{ type: "text" as const, text: "已提交回复。" }], details: {} };
		},
	});
}

function replyTimeOfDay(now: Date): string {
	const hour = now.getHours();
	if (hour < 5) return "凌晨";
	if (hour < 9) return "早上";
	if (hour < 12) return "上午";
	if (hour < 14) return "中午";
	if (hour < 18) return "下午";
	return "晚上";
}

function naturalReplyDelayMs(text: string): number {
	const chars = [...text.trim()].length;
	const readAndType = 12_000 + Math.min(24_000, chars * 260);
	const jitter = randomInt(0, 7_000);
	return readAndType + jitter;
}

function waitMs(ms: number): Promise<void> {
	return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function generateMomentReply(options: {
	agentDir: string;
	cwd?: string;
	target: { at: string; duty: MomentDuty; activity: string; mood: string; narrative: string };
	replies: MomentReply[];
	now: Date;
	timeoutMs: number;
	agentTurn?: ShuiMaintenanceRunner;
}): Promise<MomentReplyDraft> {
	const basePrompt = [
		`现在是 ${formatLocalIso(options.now)}（${replyTimeOfDay(options.now)}）。回复必须符合当前时刻和当前日期。`,
		"注意：下面那条自述是之前写的，里面提到的时间（如零点、明早、今天）都是当时的语境，不代表现在；不要沿用错误的时段，也不要说「等早上起来看」之类不符合当前时间的话，除非现在确实还没到早上。",
		"",
		"你之前发的一条自述（形象日记，非事实自述：只代表当时的状态和念头，不是工作记录，也不是已做过某事的证据）：",
		`- 时间：${options.target.at}`,
		`- 当时状态（非事实自述）：${options.target.activity} · ${options.target.mood}`,
		`- 当时自述（非事实记录）：${options.target.narrative}`,
		"",
		"这条自述下的平级留言（按时间顺序）：",
		...options.replies.map((reply) => `- ${reply.at} ${reply.author === "user" ? "对方" : "你"}：${reply.text}`),
		"",
		"请回复对方最后一条留言（称呼随语境自然决定，不必固定用某个称呼），并给出这次交流后你此刻的心情。对方若交代了以后要记住的事，务必写进 remember（调用 shui_reply_moment 提交）。",
	].join("\n");
	const capture: { result?: MomentReplyDraft } = {};
	const replyTool = createMomentReplyTool(capture);
	const agentTurn = options.agentTurn ?? runShuiMaintenanceTurn;
	const taskInstructions = momentReplyTaskInstructions(options.agentDir);
	const retry = "上一次没有提交回复。请调用 shui_reply_moment 提交 reply 和 mood。";
	for (let attempt = 0; attempt < 2; attempt += 1) {
		capture.result = undefined;
		const turnOptions: ShuiMaintenanceTurnOptions = {
			agentDir: options.agentDir,
			...(options.cwd ? { cwd: options.cwd } : {}),
			now: options.now,
			task: "moment-reply",
			prompt: attempt === 0 ? basePrompt : `${basePrompt}\n\n${retry}`,
			taskInstructions,
			customTools: [replyTool],
			timeoutMs: Math.max(1_000, Math.min(options.timeoutMs, 120_000)),
		};
		await agentTurn(turnOptions);
		if (capture.result) return capture.result;
	}
	throw new Error("没有提交自述回复");
}

async function updateCurrentMomentMood(agentDir: string, mood: string, now: Date): Promise<boolean> {
	const clean = mood.trim().slice(0, 200);
	if (!clean) return false;
	const lock = await acquireNamedLock(
		agentDir,
		"moment",
		{ kind: "reply-mood", at: now.toISOString() },
		5_000,
		LOCK_MAX_AGE_MS,
	);
	if (!lock) return false;
	try {
		const state = loadMomentState(agentDir);
		if (!state) return false;
		state.mood = clean;
		saveMomentState(agentDir, state);
		return true;
	} finally {
		lock.release();
	}
}

export interface MomentReplyRefreshOptions {
	agentDir: string;
	cwd: string;
	momentId: string;
	now: Date;
	timeoutMs?: number;
	/** Tests can set 0; production waits like a person reading and typing. */
	delayMs?: number;
	/** Tests inject a fake maintenance agent turn. */
	agentTurn?: ShuiMaintenanceRunner;
}

export interface MomentReplyRefreshResult {
	ok: boolean;
	skipped?: boolean;
	replies?: MomentReply[];
	mood?: string;
	moment_requested?: boolean;
	remembered?: string[];
	error?: string;
}

/** Generate Shui's flat replies to any unanswered user messages on one moment. */
export async function refreshMomentReplies(options: MomentReplyRefreshOptions): Promise<MomentReplyRefreshResult> {
	const lock = await acquireNamedLock(
		options.agentDir,
		replyLockName(options.momentId),
		{ kind: "assistant" },
		0,
		LOCK_MAX_AGE_MS,
	);
	if (!lock) return { ok: true, skipped: true, replies: repliesForMoment(options.agentDir, options.momentId) };
	try {
		let lastMood = "";
		let momentRequestedAt: Date | undefined;
		let momentRequestedAfter: number | undefined;
		const remembered: string[] = [];
		for (let round = 0; round < 5; round += 1) {
			let replies = repliesForMoment(options.agentDir, options.momentId);
			const lastUser = replies.at(-1);
			if (!lastUser || lastUser.author !== "user") break;
			const delay = options.delayMs ?? naturalReplyDelayMs(lastUser.text);
			if (delay > 0) await waitMs(delay);
			const target = momentEntryById(options.agentDir, options.momentId);
			if (!target)
				return {
					ok: false,
					error: "这条自述不存在",
					replies: repliesForMoment(options.agentDir, options.momentId),
				};
			replies = repliesForMoment(options.agentDir, options.momentId);
			if (replies.at(-1)?.author !== "user") break;
			const generatedAt = options.delayMs === 0 ? options.now : new Date();
			try {
				const result = await generateMomentReply({
					agentDir: options.agentDir,
					cwd: options.cwd,
					target,
					replies,
					now: generatedAt,
					timeoutMs: Math.max(1_000, Math.min(options.timeoutMs ?? 45_000, 120_000)),
					...(options.agentTurn ? { agentTurn: options.agentTurn } : {}),
				});
				if (result.mood) {
					lastMood = result.mood;
					await updateCurrentMomentMood(options.agentDir, result.mood, generatedAt);
				}
				await appendMomentReply(options.agentDir, options.momentId, "shui", result.reply, generatedAt);
				if (result.remember) {
					try {
						appendLesson(options.agentDir, `用户叮嘱：${result.remember}`);
						remembered.push(result.remember);
					} catch {
						// Saving the memo must not drop the reply itself.
					}
				}
				if (result.momentRefresh) {
					momentRequestedAt = generatedAt;
					momentRequestedAfter = result.momentAfterMinutes;
				}
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					replies: repliesForMoment(options.agentDir, options.momentId),
				};
			}
		}
		if (momentRequestedAt) {
			requestMomentRefresh(options.agentDir, {
				now: momentRequestedAt,
				reason: "mood",
				...(momentRequestedAfter !== undefined ? { afterMinutes: momentRequestedAfter } : {}),
			});
		}
		return {
			ok: true,
			replies: repliesForMoment(options.agentDir, options.momentId),
			...(lastMood ? { mood: lastMood } : {}),
			moment_requested: Boolean(momentRequestedAt),
			...(remembered.length > 0 ? { remembered } : {}),
		};
	} finally {
		lock.release();
	}
}
