/**
 * Shui's moment: whether she is on duty or off duty, she decides what she is doing, her mood,
 * her first-person narrative and the scene for a freshly generated look. A text model chooses
 * freely (work is allowed and so is tea, a walk, staying home or overtime by choice); an image
 * model paints the scene from her identity base. Nothing here is a fixed list of activities.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatLocalIso } from "../time.ts";
import { assistantFetch } from "./http.ts";
import { acquireNamedLock } from "./locks.ts";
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
	at: string;
	duty: MomentDuty;
	activity: string;
	mood: string;
	narrative: string;
	scene: string;
}

export interface MomentState {
	schema: 1;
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

export function momentStatePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "moment.json");
}

export function momentImagePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "portrait-moment.png");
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
		return {
			schema: 1,
			updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
			duty: raw.duty === "on" ? "on" : "off",
			activity: typeof raw.activity === "string" ? raw.activity.slice(0, 200) : "",
			mood: typeof raw.mood === "string" ? raw.mood.slice(0, 200) : "",
			narrative: typeof raw.narrative === "string" ? raw.narrative.slice(0, 4000) : "",
			scene: typeof raw.scene === "string" ? raw.scene.slice(0, 4000) : "",
			history: Array.isArray(raw.history)
				? raw.history
						.filter((entry): entry is MomentHistoryEntry => {
							if (!entry || typeof entry !== "object") return false;
							const item = entry as Partial<MomentHistoryEntry>;
							return typeof item.activity === "string" && typeof item.narrative === "string";
						})
						.map(
							(entry): MomentHistoryEntry => ({
								at: typeof entry.at === "string" ? entry.at : "",
								duty: entry.duty === "on" ? "on" : "off",
								activity: entry.activity.slice(0, 200),
								mood: typeof entry.mood === "string" ? entry.mood.slice(0, 200) : "",
								narrative: entry.narrative.slice(0, 2000),
								scene: typeof entry.scene === "string" ? entry.scene.slice(0, 2000) : "",
							}),
						)
						.slice(-12)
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
			history.push({
				at: state.updated_at,
				duty: state.duty,
				activity: state.activity,
				mood: state.mood,
				narrative: state.narrative,
				scene: state.scene,
			});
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
					updated_at: attemptAt,
					duty: options.duty,
					activity: moment.activity,
					mood: moment.mood,
					narrative: moment.narrative,
					scene: moment.scene,
					history: history.slice(-12),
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
