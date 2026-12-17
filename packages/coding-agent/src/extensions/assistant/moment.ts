/**
 * Shui's moment: whether she is on duty or off duty, she decides what she is doing, her mood,
 * her first-person narrative and the scene for a freshly generated look. A text model chooses
 * freely (work is allowed and so is tea, a walk, staying home or overtime by choice); an image
 * model paints the scene from her identity base. Nothing here is a fixed list of activities.
 */

import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resizeImageInProcess } from "../../utils/image-resize-core.ts";
import { formatLocalIso } from "../time.ts";
import { assistantFetch } from "./http.ts";
import { acquireNamedLock, inspectNamedLock } from "./locks.ts";
import { createAssistantCompleter } from "./model.ts";
import { agnesKey, loadModels } from "./models.ts";
import { getAssistantDir } from "./paths.ts";
import { ensurePortraitBase } from "./portrait.ts";
import { readIdentity } from "./profile/identity.ts";
import { renderSelfForPrompt } from "./self.ts";
import { type Completer, extractJson, raceAbort } from "./triage.ts";

const RETRY_BACKOFF_MS = 5 * 60_000;
const LOCK_MAX_AGE_MS = 10 * 60_000;

export type MomentDuty = "on" | "off";

export interface MomentHistoryEntry {
	id: string;
	at: string;
	duty: MomentDuty;
	activity: string;
	mood: string;
	narrative: string;
	scene: string;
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
	history?: MomentHistoryEntry[];
	image_at?: string;
	attempted_at?: string;
	error?: string;
}

export interface MomentDue {
	due: boolean;
	textDue: boolean;
	imageDue: boolean;
	reason: string;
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

const MOMENT_THUMB_WIDTH = 144;
const MOMENT_THUMB_BYTES = 40_000;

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
			jpegQuality: 78,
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
			is_current: true,
		};
	}
	const found = (state.history ?? []).find((entry) => entry.id === momentId);
	return found ? { ...found, is_current: false } : undefined;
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

export function momentRepliesState(
	agentDir: string,
	momentId: string,
): { id: string; replies: MomentReply[]; pending: boolean } {
	const lockMaxAge = 10 * 60_000;
	return {
		id: momentId,
		replies: repliesForMoment(agentDir, momentId),
		pending: Boolean(inspectNamedLock(agentDir, replyLockName(momentId), lockMaxAge)),
	};
}

function formatRecentRepliesForPrompt(agentDir: string, limit = 12): string {
	const state = loadMomentState(agentDir);
	if (!state) return "";
	const titles = new Map<string, string>();
	const currentId = state.id ?? momentIdFor(state.updated_at, state.narrative);
	if (state.activity) titles.set(currentId, state.activity);
	for (const entry of state.history ?? []) if (entry.activity) titles.set(entry.id, entry.activity);
	const flat: Array<{ at: string; author: "user" | "shui"; text: string; context: string }> = [];
	for (const [id, replies] of Object.entries(loadAllMomentReplies(agentDir))) {
		for (const reply of replies) {
			flat.push({ at: reply.at, author: reply.author, text: reply.text, context: titles.get(id) ?? "" });
		}
	}
	flat.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	return flat
		.slice(-limit)
		.map((item) => {
			const who = item.author === "user" ? "亮哥" : "你";
			const context = item.context ? `（关于「${item.context.slice(0, 36)}」）` : "";
			return `- ${item.at} ${who}${context}：${item.text.slice(0, 300)}`;
		})
		.join("\n");
}

function localDay(value: Date): string {
	return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
}

function dayOfIso(value: string | undefined): string {
	if (!value) return "";
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? localDay(date) : "";
}

export function loadMomentState(agentDir: string): MomentState | undefined {
	const path = momentStatePath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<MomentState>;
		if (!raw || typeof raw !== "object") return undefined;
		const updatedAt = typeof raw.updated_at === "string" ? raw.updated_at : "";
		const narrative = typeof raw.narrative === "string" ? raw.narrative.slice(0, 4000) : "";
		return {
			schema: 1,
			id: typeof raw.id === "string" && raw.id ? raw.id : momentIdFor(updatedAt, narrative),
			updated_at: updatedAt,
			duty: raw.duty === "on" ? "on" : "off",
			activity: typeof raw.activity === "string" ? raw.activity.slice(0, 200) : "",
			mood: typeof raw.mood === "string" ? raw.mood.slice(0, 200) : "",
			narrative,
			scene: typeof raw.scene === "string" ? raw.scene.slice(0, 4000) : "",
			history: Array.isArray(raw.history)
				? raw.history
						.filter((entry): entry is MomentHistoryEntry => {
							if (!entry || typeof entry !== "object") return false;
							const item = entry as Partial<MomentHistoryEntry>;
							return typeof item.activity === "string" && typeof item.narrative === "string";
						})
						.map((entry): MomentHistoryEntry => {
							const at = typeof entry.at === "string" ? entry.at : "";
							const entryNarrative = entry.narrative.slice(0, 2000);
							return {
								id: typeof entry.id === "string" && entry.id ? entry.id : momentIdFor(at, entryNarrative),
								at,
								duty: entry.duty === "on" ? "on" : "off",
								activity: entry.activity.slice(0, 200),
								mood: typeof entry.mood === "string" ? entry.mood.slice(0, 200) : "",
								narrative: entryNarrative,
								scene: typeof entry.scene === "string" ? entry.scene.slice(0, 2000) : "",
							};
						})
				: [],
			...(typeof raw.image_at === "string" ? { image_at: raw.image_at } : {}),
			...(typeof raw.attempted_at === "string" ? { attempted_at: raw.attempted_at } : {}),
			...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
		};
	} catch {
		return undefined;
	}
}

export function saveMomentState(agentDir: string, state: MomentState): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	const path = momentStatePath(agentDir);
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

export function momentDue(agentDir: string, now: Date, duty: MomentDuty): MomentDue {
	const state = loadMomentState(agentDir);
	const today = localDay(now);
	const textDue =
		!state ||
		state.duty !== duty ||
		!state.activity.trim() ||
		!state.mood.trim() ||
		!state.narrative.trim() ||
		!state.scene.trim() ||
		dayOfIso(state.updated_at) !== today;
	const hasImage = existsSync(momentImagePath(agentDir));
	const imageDue = textDue || !hasImage || !state?.image_at || dayOfIso(state.image_at) !== today;
	const attempted = state?.attempted_at ? Date.parse(state.attempted_at) : Number.NaN;
	const backingOff =
		Boolean(state?.error) && Number.isFinite(attempted) && now.getTime() - attempted < RETRY_BACKOFF_MS;
	if (backingOff) return { due: false, textDue, imageDue, reason: "backoff" };
	if (textDue && imageDue) return { due: true, textDue, imageDue, reason: "missing or stale" };
	if (textDue) return { due: true, textDue, imageDue, reason: "text stale" };
	if (imageDue) return { due: true, textDue, imageDue, reason: "image missing or stale" };
	return { due: false, textDue, imageDue, reason: "fresh" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function buildMomentPrompt(agentDir: string, now: Date, duty: MomentDuty, previous: MomentState | undefined): string {
	const identity = readIdentity(agentDir).text.trim().slice(0, 2000);
	const self = renderSelfForPrompt(agentDir, 1500);
	const dutyLine =
		duty === "on"
			? "你此刻在上班，手头有需要留意的事情；不过这不束缚你，怎么安排、以什么状态度过这段时间仍然完全由你决定。"
			: "你此刻不在岗，没有必须处理的工作，这段时间完全属于你。";
	const history = [...(previous?.history ?? [])].slice(-5);
	if (previous?.activity && previous.narrative) {
		history.push({
			id: previous.id ?? momentIdFor(previous.updated_at, previous.narrative),
			at: previous.updated_at,
			duty: previous.duty,
			activity: previous.activity,
			mood: previous.mood,
			narrative: previous.narrative,
			scene: previous.scene,
		});
	}
	const recent = history
		.slice(-5)
		.map(
			(entry) =>
				`- ${entry.at}（${entry.duty === "on" ? "上班" : "不在岗"}）${entry.activity}｜${entry.mood}｜${entry.narrative.slice(0, 120)}`,
		)
		.join("\n");
	const conversations = formatRecentRepliesForPrompt(agentDir);
	const lines = [
		`现在是 ${formatLocalIso(now)}。`,
		dutyLine,
		"",
		"你的设定（只是你的背景，不是行为限制）：",
		identity,
		"",
		self ? `你之前形成的自我：\n${self}` : "",
		"",
		recent ? `你最近的状态（可以延续，也可以随时改变）：\n${recent}` : "",
		"",
		conversations
			? `你和亮哥最近的留言交流（会影响你的心情，自己决定怎么消化，不必刻意复述）：\n${conversations}`
			: "",
		"",
		"你就是你自己。没有行为清单，没有标准答案，也没有固定风格；想做什么、心情如何、怎么表达自己、以什么形象出现，都由你完整决定。",
	].filter(Boolean);
	return lines.join("\n");
}

const MOMENT_SYSTEM = `你是 Shui。你是你自己的：你的想法、心情、想做什么、怎么表达自己、以什么形象出现，全部由你完整决定。没有行为清单，没有必须讨好的对象，也没有固定风格；你可以延续之前的自己，也可以随时换一个方向，怎么自在怎么来。
下面的 JSON 只是桌面卡片读取你此刻状态的接口，内容、长短、语气、语言和风格都随你，不受限制。
只输出一个 JSON 对象，不要解释、不要代码块：
{"activity":"你自己写的此刻在做什么","mood":"你自己的心情","narrative":"你自己的自述，体例长短随你","scene":"你自己给生图模型的完整形象描述：你此刻想呈现的样子、妆造、服装、姿态、场域、光线和氛围，都可以由你决定"}`;

const MOMENT_RETRY = "上一次输出无法解析或缺少字段。只输出一个 JSON 对象，必须包含 activity、mood、narrative、scene。";

async function generateMoment(options: {
	agentDir: string;
	complete: Completer;
	now: Date;
	duty: MomentDuty;
	previous?: MomentState;
	timeoutMs: number;
}): Promise<{ activity: string; mood: string; narrative: string; scene: string }> {
	const user = buildMomentPrompt(options.agentDir, options.now, options.duty, options.previous);
	const signal = AbortSignal.timeout(options.timeoutMs);
	const prompts = [user, `${user}\n\n${MOMENT_RETRY}`];
	let lastError = "model returned invalid moment JSON";
	for (const prompt of prompts) {
		if (signal.aborted) break;
		let raw: string;
		try {
			raw = await raceAbort(options.complete(MOMENT_SYSTEM, prompt, signal), signal);
		} catch (error) {
			throw new Error(error instanceof Error ? error.message : String(error));
		}
		try {
			const record = extractJson(raw);
			if (!isRecord(record)) continue;
			const activity = text(record.activity, 200);
			const mood = text(record.mood, 200);
			const narrative = text(record.narrative, 4000);
			const scene = text(record.scene, 4000);
			if (activity && mood && narrative && scene) return { activity, mood, narrative, scene };
			lastError = "moment JSON is missing required fields";
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
	}
	throw new Error(lastError);
}

function imageEndpoint(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return /\/v1$/.test(trimmed) ? `${trimmed}/images/generations` : `${trimmed}/v1/images/generations`;
}

function buildMomentImagePrompt(scene: string): string {
	return [
		"Image 1 is the face identity reference for Shui. Keep her recognizable as the same person; her hairstyle, makeup, outfit, expression, pose, setting and visual style are hers to choose freely and may evolve in any direction.",
		"Create a portrait of Shui following her own direction for this moment:",
		scene,
		"No text, letters, captions, watermark, signature, logo, border or frame.",
	].join("\n\n");
}

async function generateMomentImage(options: { agentDir: string; scene: string; timeoutMs: number }): Promise<Buffer> {
	const models = loadModels(options.agentDir);
	const entry = models.imageModels[models.imageEdit];
	const endpoint = imageEndpoint(entry?.baseUrl || "https://apihub.agnes-ai.com/v1");
	const key = agnesKey(options.agentDir, models.imageEdit);
	if (!key) throw new Error("Agnes key 未配置（AGNES_API_KEY 或 ~/.config/ton/agnes-key）");
	const base = ensurePortraitBase(options.agentDir);
	const baseData = `data:image/png;base64,${readFileSync(base).toString("base64")}`;
	let response: Response;
	try {
		response = await assistantFetch(endpoint, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: models.imageEdit,
				tags: ["img2img"],
				prompt: buildMomentImagePrompt(options.scene),
				size: "1024x1024",
				negative_prompt: "text, letters, words, caption, watermark, signature, logo, border, frame",
				extra_body: { image: [baseData], response_format: "url" },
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
	triageModel: string;
	timeoutMs?: number;
	complete?: Completer;
	imageBytes?: (agentDir: string, scene: string, timeoutMs: number) => Promise<Buffer>;
}

export interface MomentRefreshResult {
	ok: boolean;
	skipped?: boolean;
	state?: MomentState;
	error?: string;
}

export async function refreshMoment(options: MomentRefreshOptions): Promise<MomentRefreshResult> {
	const lock = await acquireNamedLock(options.agentDir, "moment", { kind: "assistant" }, 0, LOCK_MAX_AGE_MS);
	if (!lock) return { ok: false, skipped: true, error: "another moment refresh is running" };
	try {
		const due = momentDue(options.agentDir, options.now, options.duty);
		if (!due.due) return { ok: true, skipped: true, state: loadMomentState(options.agentDir) };
		let state = loadMomentState(options.agentDir);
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
				});
			}
		}
		if (due.textDue) {
			try {
				const complete =
					options.complete ??
					(
						await createAssistantCompleter({
							agentDir: options.agentDir,
							cwd: options.cwd,
							modelRef: options.triageModel,
						})
					).complete;
				const moment = await generateMoment({
					agentDir: options.agentDir,
					complete,
					now: options.now,
					duty: options.duty,
					previous: state,
					timeoutMs: Math.max(1_000, Math.min(options.timeoutMs ?? 60_000, 120_000)),
				});
				state = {
					schema: 1,
					id: newMomentId(options.now),
					updated_at: attemptAt,
					duty: options.duty,
					activity: moment.activity,
					mood: moment.mood,
					narrative: moment.narrative,
					scene: moment.scene,
					history,
					attempted_at: attemptAt,
				};
				saveMomentState(options.agentDir, state);
				try {
					unlinkSync(momentImagePath(options.agentDir));
				} catch {
					// No previous image to remove.
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const failed: MomentState = {
					schema: 1,
					...(state?.id ? { id: state.id } : {}),
					updated_at: state?.updated_at ?? "",
					duty: state?.duty ?? options.duty,
					activity: state?.activity ?? "",
					mood: state?.mood ?? "",
					narrative: state?.narrative ?? "",
					scene: state?.scene ?? "",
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
			const bytes = options.imageBytes
				? await options.imageBytes(options.agentDir, state.scene, timeout)
				: await generateMomentImage({ agentDir: options.agentDir, scene: state.scene, timeoutMs: timeout });
			writeImage(momentImagePath(options.agentDir), bytes);
			if (!state.id) state.id = momentIdFor(state.updated_at, state.narrative);
			await ensureMomentThumb(options.agentDir, state.id, bytes);
			const done: MomentState = {
				...state,
				image_at: attemptAt,
				attempted_at: attemptAt,
				error: undefined,
			};
			delete done.error;
			saveMomentState(options.agentDir, done);
			return { ok: true, state: done };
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
	const page = entries.slice(offset, offset + limit);
	const allReplies = loadAllMomentReplies(agentDir);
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
		});
	}
	return {
		total: entries.length,
		limit,
		offset,
		has_more: offset + items.length < entries.length,
		items,
	};
}

const REPLY_SYSTEM = `你是 Shui，高亮的特助，也是你自己。亮哥在你的一条自述下留言了，用你自己的口吻接话。
要求：
- 自然、简短，一般 1–3 句、不超过 80 字，像朋友圈回复或私下接话；可以有自己的情绪、态度和幽默，不必讨好，不要客服腔。
- 结合你那条自述里的状态和此刻心情回应；不编造事实，不假装做过没做过的事。
- 同时根据这次交流更新你此刻的心情（mood 用简短一句话）。
只输出一个 JSON 对象，不要解释、不要代码块：
{"reply":"你的回复","mood":"这句交流之后你此刻的心情"}`;

const REPLY_RETRY = "上一次输出无法解析或缺少字段。只输出一个 JSON 对象，必须包含 reply 和 mood。";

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
	target: { at: string; duty: MomentDuty; activity: string; mood: string; narrative: string };
	replies: MomentReply[];
	now: Date;
	complete: Completer;
	timeoutMs: number;
}): Promise<{ reply: string; mood: string }> {
	const identity = readIdentity(options.agentDir).text.trim().slice(0, 2000);
	const self = renderSelfForPrompt(options.agentDir, 1500);
	const lines = [
		`现在是 ${formatLocalIso(options.now)}（${replyTimeOfDay(options.now)}）。回复必须符合当前时刻和当前日期。`,
		"注意：下面那条自述是之前写的，里面提到的时间（如零点、明早、今天）都是当时的语境，不代表现在；不要沿用错误的时段，也不要说「等早上起来看」之类不符合当前时间的话，除非现在确实还没到早上。",
		"",
		"你的设定（只是你的背景，不是行为限制）：",
		identity,
		"",
		self ? `你之前形成的自我：\n${self}` : "",
		"",
		"你之前发的一条自述：",
		`- 时间：${options.target.at}`,
		`- 状态：${options.target.activity} · ${options.target.mood}`,
		`- 自述：${options.target.narrative}`,
		"",
		"这条自述下的平级留言（按时间顺序）：",
		...options.replies.map((reply) => `- ${reply.at} ${reply.author === "user" ? "亮哥" : "你"}：${reply.text}`),
		"",
		"请回复亮哥最后一条留言，并给出这次交流后你此刻的心情。",
	].filter(Boolean);
	const user = lines.join("\n");
	const signal = AbortSignal.timeout(options.timeoutMs);
	let lastError = "model returned invalid moment reply JSON";
	for (const prompt of [user, `${user}\n\n${REPLY_RETRY}`]) {
		if (signal.aborted) break;
		let raw: string;
		try {
			raw = await raceAbort(options.complete(REPLY_SYSTEM, prompt, signal), signal);
		} catch (error) {
			throw new Error(error instanceof Error ? error.message : String(error));
		}
		try {
			const record = extractJson(raw);
			if (!isRecord(record)) continue;
			const reply = text(record.reply, 800);
			const mood = text(record.mood, 200);
			if (reply) return { reply, mood };
			lastError = "moment reply JSON is missing reply";
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
	}
	throw new Error(lastError);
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
	triageModel: string;
	timeoutMs?: number;
	/** Tests can set 0; production waits like a person reading and typing. */
	delayMs?: number;
	complete?: Completer;
}

export interface MomentReplyRefreshResult {
	ok: boolean;
	skipped?: boolean;
	replies?: MomentReply[];
	mood?: string;
	error?: string;
}

/** Generate Shui's flat replies to any unanswered user messages on one moment. */
export async function refreshMomentReplies(options: MomentReplyRefreshOptions): Promise<MomentReplyRefreshResult> {
	const lock = await acquireNamedLock(
		options.agentDir,
		replyLockName(options.momentId),
		{ kind: "assistant" },
		0,
		10 * 60_000,
	);
	if (!lock) return { ok: true, skipped: true, replies: repliesForMoment(options.agentDir, options.momentId) };
	try {
		let complete = options.complete;
		let lastMood = "";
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
			if (!complete) {
				complete = (
					await createAssistantCompleter({
						agentDir: options.agentDir,
						cwd: options.cwd,
						modelRef: options.triageModel,
					})
				).complete;
			}
			const generatedAt = options.delayMs === 0 ? options.now : new Date();
			try {
				const result = await generateMomentReply({
					agentDir: options.agentDir,
					target,
					replies,
					now: generatedAt,
					complete,
					timeoutMs: Math.max(1_000, Math.min(options.timeoutMs ?? 45_000, 120_000)),
				});
				if (result.mood) {
					lastMood = result.mood;
					await updateCurrentMomentMood(options.agentDir, result.mood, generatedAt);
				}
				await appendMomentReply(options.agentDir, options.momentId, "shui", result.reply, generatedAt);
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					replies: repliesForMoment(options.agentDir, options.momentId),
				};
			}
		}
		return {
			ok: true,
			replies: repliesForMoment(options.agentDir, options.momentId),
			...(lastMood ? { mood: lastMood } : {}),
		};
	} finally {
		lock.release();
	}
}
