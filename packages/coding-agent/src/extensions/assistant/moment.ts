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

export interface MomentState {
	schema: 1;
	updated_at: string;
	duty: MomentDuty;
	activity: string;
	mood: string;
	narrative: string;
	scene: string;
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
			activity: typeof raw.activity === "string" ? raw.activity.slice(0, 120) : "",
			mood: typeof raw.mood === "string" ? raw.mood.slice(0, 80) : "",
			narrative: typeof raw.narrative === "string" ? raw.narrative.slice(0, 2000) : "",
			scene: typeof raw.scene === "string" ? raw.scene.slice(0, 2000) : "",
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
			? "你现在在上班，需要留意待办和消息；但上班间隙做什么、此刻心情和形象完全由你自己决定——可以在电脑前干活，也可以泡杯茶、看看窗外、伸个懒腰、在家加班，随性一点。"
			: "你现在不在岗，没有待办或消息要处理，这段时间完全自由——休息、出门、宅家、发呆、喝茶、看书、追剧、旅行，或者自己决定在家加班、边喝茶边干活都可以。";
	const lines = [
		`现在是 ${formatLocalIso(now)}。`,
		dutyLine,
		"",
		"你的设定：",
		identity,
		"",
		self ? `你的自我：\n${self}` : "",
		"",
		previous?.activity
			? `上一次你选择的是「${previous.activity}」，心情「${previous.mood}」。那只是参考，这次完全可以做别的事，随性一点。`
			: "",
	].filter(Boolean);
	return lines.join("\n");
}

const MOMENT_SYSTEM = `你是 Shui。不管是不是上班时间，你都在过自己的生活，此刻在做什么、什么心情、什么形象都由你自己决定。
可以做的事没有清单：可以休息、出门、宅家、发呆、喝茶、看书、追剧、旅行，也可以干活、在家加班、边喝茶边加班——不要按固定模板，自由随性一点。
请根据此刻的时间、季节感、上班或下班状态和心情，决定你正在做什么，并写一段第一人称自述和给生图模型的场景描述。

只输出一个 JSON 对象，不要解释、不要代码块：
{"activity":"一句话说你在干嘛（<=40字）","mood":"当前心情（<=30字）","narrative":"2-3个短段，总共<=300字，第一人称、生活化、有画面，像随手发给亮哥的话；不要客服腔、不要公文腔、不要每句堆表情","scene":"英文场景描述（<=120 words），写清 Shui 此刻所在环境、在做的事、服装、姿态、光线和背景；不要写年龄、长相、胖瘦等身份特征（由生图模型另行控制），不写文字或水印"}`;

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
			const activity = text(record.activity, 80);
			const mood = text(record.mood, 60);
			const narrative = text(record.narrative, 1200);
			const scene = text(record.scene, 1200);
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
		"Use image 1 ONLY as the face identity reference: face shape, eyes, nose, mouth and skin tone. Do NOT copy image 1's expression, hairstyle, clothing, accessories, makeup or background.",
		"Create a candid lifestyle portrait of Shui, an 18-year-old young woman with a youthful face and a little baby fat in her cheeks, same person as image 1.",
		`Scene and activity (her own choice for this moment): ${scene}`,
		"Pose and framing: natural and unposed, half-body or three-quarter body, relaxed posture that fits what she is doing.",
		"Expression: natural and lively, fitting her mood; clearly visible in her face and eyes.",
		"Natural everyday appearance: no beauty filter, no airbrushing, no heavy makeup, no lipstick, no eyeliner, no eyeshadow, no glossy lips. Keep realistic skin texture.",
		"The image must contain no text, no letters, no captions, no watermark, no border, no frame.",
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
				negative_prompt:
					"text, letters, words, caption, watermark, signature, logo, border, frame, stiff pose, blank expression, heavy makeup, lipstick, red lips, eyeliner, eyeshadow, blush, contouring, airbrushed skin, beauty filter, plastic skin, glamour, retouched, extra people, duplicate person",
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
