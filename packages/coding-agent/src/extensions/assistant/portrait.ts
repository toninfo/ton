/**
 * Shui's portrait refresh: base identity image + latest portrait + her current mood/self.
 * The face is only referenced from the original base image; the image editor may change hair,
 * clothes, accessories, makeup and tattoos. A changed face is accepted (no face-swap step).
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getPackageDir } from "../../config.ts";
import { formatLocalIso } from "../time.ts";
import { assistantFetch } from "./http.ts";
import { createAssistantCompleter } from "./model.ts";
import { agnesKey, loadModels } from "./models.ts";
import { getAssistantDir } from "./paths.ts";
import { renderShuiCore } from "./profile/core.ts";
import { readIdentity } from "./profile/identity.ts";
import { loadSelf, renderSelfForPrompt } from "./self.ts";
import { type Completer, extractJson, raceAbort } from "./triage.ts";

export interface PortraitState {
	schema: 1;
	updated_at: string;
	latest_url: string;
	mood: string;
	reason: string;
	look: string;
	/** Separate candid cutout for the overview page; empty when generation failed. */
	overview_url?: string;
	/** Optional 5-second looping animation URL for the main portrait. */
	loop_url?: string;
	loop_updated_at?: string;
	/** The main portrait URL this loop was generated from. */
	loop_for_url?: string;
	loop_error?: string;
	loop_attempted_at?: string;
}

function imageEndpoint(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return /\/v1$/.test(trimmed) ? `${trimmed}/images/generations` : `${trimmed}/v1/images/generations`;
}
const DAY_MS = 24 * 60 * 60 * 1000;

export function portraitStatePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "portrait.json");
}

export function portraitImagePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "portrait.png");
}

export function portraitBasePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "portrait-base.png");
}

export function portraitOverviewImagePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "portrait-overview.png");
}

export function portraitLoopPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "portrait-loop.mp4");
}

/** The packaged default portrait, or a user-selected base saved by the desktop. */
export function ensurePortraitBase(agentDir: string): string {
	const base = portraitBasePath(agentDir);
	if (existsSync(base)) return base;
	const pending = `${base}.b64`;
	if (existsSync(pending)) {
		const raw = readFileSync(pending, "utf8");
		const data = raw.includes(",") ? raw.slice(raw.indexOf(",") + 1) : raw;
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		writeFileSync(base, Buffer.from(data, "base64"), { mode: 0o600 });
		rmSync(pending, { force: true });
		return base;
	}
	const root = getPackageDir();
	for (const dir of ["dist", "src"]) {
		const asset = join(root, dir, "extensions", "assistant", "assets", "shui-portrait.png");
		if (!existsSync(asset)) continue;
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		copyFileSync(asset, base);
		return base;
	}
	throw new Error("找不到内置基础肖像");
}

function dataUrlFor(path: string): string {
	return `data:image/png;base64,${readFileSync(path).toString("base64")}`;
}

export function loadPortraitState(agentDir: string): PortraitState | undefined {
	const path = portraitStatePath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PortraitState>;
		return {
			schema: 1,
			updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
			latest_url: typeof raw.latest_url === "string" ? raw.latest_url : "",
			mood: typeof raw.mood === "string" ? raw.mood : "",
			reason: typeof raw.reason === "string" ? raw.reason : "",
			look: typeof raw.look === "string" ? raw.look : "",
			...(typeof raw.overview_url === "string" ? { overview_url: raw.overview_url } : {}),
			...(typeof raw.loop_url === "string" ? { loop_url: raw.loop_url } : {}),
			...(typeof raw.loop_updated_at === "string" ? { loop_updated_at: raw.loop_updated_at } : {}),
			...(typeof raw.loop_for_url === "string" ? { loop_for_url: raw.loop_for_url } : {}),
			...(typeof raw.loop_error === "string" ? { loop_error: raw.loop_error } : {}),
			...(typeof raw.loop_attempted_at === "string" ? { loop_attempted_at: raw.loop_attempted_at } : {}),
		};
	} catch {
		return undefined;
	}
}

export function savePortraitState(agentDir: string, state: PortraitState): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	writeFileSync(portraitStatePath(agentDir), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

/** At least this often; Shui may refresh sooner when her mood changes. */
export function portraitDue(agentDir: string, now: Date): boolean {
	const models = loadModels(agentDir);
	if (!models.portrait.auto || models.portrait.maxDays <= 0) return false;
	const state = loadPortraitState(agentDir);
	if (!state?.updated_at) return true;
	const at = Date.parse(state.updated_at);
	if (!Number.isFinite(at)) return false;
	// Compare local calendar days so one portrait is refreshed every day, not 24h after the
	// previous run (a late-night refresh would otherwise keep the same face all next day).
	const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
	return day(now) - day(new Date(at)) >= models.portrait.maxDays;
}

async function choosePortraitDirection(options: {
	agentDir: string;
	now: Date;
	mood: string;
	previousLook?: string;
	complete: Completer;
	timeoutMs: number;
}): Promise<string> {
	const core = renderShuiCore(options.agentDir);
	const identity = readIdentity(options.agentDir).text.trim().slice(0, 2000);
	const self = renderSelfForPrompt(options.agentDir, 1500);
	const user = [
		`现在是 ${formatLocalIso(options.now)}。`,
		`你此刻的心情：${options.mood || "平静"}。`,
		"",
		core,
		"",
		"你的背景设定（背景，不是限制）：",
		identity,
		"",
		self ? `你之前形成的自我（持续成长）：\n${self}` : "",
		options.previousLook
			? `你上一次的形象描述（可以延续其中一部分，也可以随时完全换掉）：\n${options.previousLook.slice(0, 1500)}`
			: "",
		"",
		"这是你自己的新形象照，主肖像将是一张全身照：你想以什么样子出现完全由你决定——发型、妆容、全身服装、鞋履、配饰、表情、站姿、场景、光线和画面风格全部随你。请写出适合全身完整入画的站姿、服装、鞋履和场景方向，不要写半身、特写或裁掉脚部的构图。没有清单，没有标准答案，也没有固定风格；怎么自在怎么来，可以延续，也可以彻底改变。",
	]
		.filter(Boolean)
		.join("\n");
	const system = `你是对方的私人特助。这是你自己的一张新的形象照。你想怎么呈现自己都由你完整决定，没有固定风格、没有清单、没有限制；可以延续之前的自己，也可以随时换一个方向。
只输出一个 JSON 对象，不要解释、不要代码块：
{"direction":"给生图模型的完整形象描述：你此刻想呈现的发型、妆容、服装、配饰、表情、姿态、场景、光线和氛围，用你自己的话写，语言随你"}`;
	const signal = AbortSignal.timeout(Math.max(1_000, options.timeoutMs));
	const retry = "上一次输出无法解析或缺少 direction。只输出一个 JSON 对象，必须包含 direction。";
	let lastError = "形象方向生成失败";
	for (const prompt of [user, `${user}\n\n${retry}`]) {
		if (signal.aborted) break;
		let raw: string;
		try {
			raw = await raceAbort(options.complete(system, prompt, signal), signal);
		} catch (error) {
			throw new Error(error instanceof Error ? error.message : String(error));
		}
		try {
			const record = extractJson(raw) as Record<string, unknown>;
			const text = [record.direction, record.scene, record.look, record.prompt].find(
				(value): value is string => typeof value === "string" && value.trim().length > 0,
			);
			if (text) return text.trim().slice(0, 3000);
			lastError = "形象方向为空";
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
	}
	throw new Error(lastError);
}

export function buildPortraitPrompt(agentDir: string, mood?: string, look?: string): string {
	const self = loadSelf(agentDir);
	const currentMood = mood ?? self?.mood ?? "平静";
	const direction = look?.trim();
	return [
		"Image 1 is the face identity reference for Shui. Keep her recognizable as the same person; her hairstyle, makeup, outfit, accessories, expression, pose, background and visual style are hers to choose freely and may evolve in any direction.",
		"If image 2 is present, it is her previous portrait; she may continue any part of it or change everything.",
		"Full-body shot: show Shui from head to toe, standing, entire figure including legs and shoes inside the frame with comfortable breathing room above the head and below the feet; never crop her head, body or feet; vertical full-body composition.",
		`Her current mood: ${currentMood}.`,
		direction
			? `Her own direction for this portrait (follow strictly while still keeping the full-body framing and visible shoes; if it conflicts with the reference image's outfit, glasses, hairstyle, accessories or makeup, the direction wins — keep the same person from Image 1):\n${direction}`
			: "She decides her own look freely for this portrait; follow her own aesthetic without imposing any fixed style.",
		"Create a new full-body portrait of Shui following her own choices.",
		"No text, letters, captions, watermark, signature, logo, border or frame.",
	].join("\n\n");
}

export function buildOverviewPortraitPrompt(agentDir: string, mood?: string, look?: string): string {
	const self = loadSelf(agentDir);
	const currentMood = mood ?? self?.mood ?? "平静";
	const direction = look?.trim();
	return [
		"Image 1 is the face identity reference for Shui. Keep her recognizable as the same person; her hairstyle, makeup, outfit, accessories, expression, pose, background and visual style are hers to choose freely.",
		`Her current mood: ${currentMood}.`,
		direction
			? `Her own direction for this portrait (follow strictly; if it conflicts with the reference image's outfit, glasses, hairstyle, accessories or makeup, the direction wins — keep the same person from Image 1):\n${direction}`
			: "She decides her own look and setting freely for this portrait.",
		"Create a separate portrait of Shui following her own direction; composition, background, pose, expression and visual style are all hers to choose.",
		"No text, letters, captions, watermark, signature, logo, border or frame.",
	].join("\n\n");
}

async function generateOverviewPortrait(options: {
	agentDir: string;
	endpoint: string;
	key: string;
	model: string;
	base: string;
	mood: string;
	direction?: string;
	timeoutMs: number;
}): Promise<{ ok: boolean; url?: string; path?: string; error?: string }> {
	const prompt = buildOverviewPortraitPrompt(options.agentDir, options.mood, options.direction);
	let response: Response;
	try {
		response = await assistantFetch(options.endpoint, {
			method: "POST",
			headers: { Authorization: `Bearer ${options.key}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: options.model,
				tags: ["img2img"],
				prompt,
				size: "1024x1024",
				negative_prompt: "text, letters, words, caption, watermark, signature, logo, border, frame",
				extra_body: { image: [options.base], response_format: "url" },
			}),
			signal: AbortSignal.timeout(options.timeoutMs),
		});
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		return { ok: false, error: `Agnes HTTP ${response.status}: ${text.slice(0, 300)}` };
	}
	const data = (await response.json()) as { data?: Array<{ url?: string }> };
	const url = data.data?.[0]?.url;
	if (!url) return { ok: false, error: "Agnes 没有返回概览图 URL" };
	try {
		const image = await assistantFetch(url, { signal: AbortSignal.timeout(120_000) });
		if (!image.ok) return { ok: false, error: `下载概览图失败 HTTP ${image.status}` };
		const overview = Buffer.from(await image.arrayBuffer());
		mkdirSync(getAssistantDir(options.agentDir), { recursive: true });
		const path = portraitOverviewImagePath(options.agentDir);
		writeFileSync(path, overview, { mode: 0o600 });
		return { ok: true, url, path };
	} catch (error) {
		return { ok: false, error: `下载概览图失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

const PORTRAIT_VIDEO_MODEL = "agnes-video-2.5-flash";
const PORTRAIT_LOOP_PROMPT =
	"Full-body shot of the same woman standing calmly. A subtle seamless 5-second low-frame-rate idle loop: gentle breathing, slight natural weight shift, hair and coat hem swaying softly in a light breeze, one slow blink, soft daylight flicker. Camera locked, no cuts, no zoom, return to the exact starting pose at the end. Keep face, outfit, shoes, background and framing exactly consistent; no text, no watermark.";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

type PortraitAssetResult = { ok: boolean; url?: string; path?: string; error?: string };

async function generatePortraitLoop(options: {
	agentDir: string;
	endpoint: string;
	key: string;
	imageUrl: string;
	timeoutMs: number;
}): Promise<PortraitAssetResult> {
	const base = options.endpoint.replace(/\/images\/generations$/, "");
	let createUrl: string;
	let pollUrl: string;
	try {
		const root = new URL(base);
		createUrl = `${base}/videos`;
		pollUrl = `${root.origin}/agnesapi`;
	} catch {
		return { ok: false, error: "无效的视频生成地址" };
	}
	const deadline = Date.now() + Math.max(10_000, options.timeoutMs);
	let created: { video_id?: string; code?: string; message?: string; error?: { message?: string } } | undefined;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			const response = await assistantFetch(createUrl, {
				method: "POST",
				headers: { Authorization: `Bearer ${options.key}`, "Content-Type": "application/json" },
				body: JSON.stringify({
					model: PORTRAIT_VIDEO_MODEL,
					prompt: PORTRAIT_LOOP_PROMPT,
					mode: "keyframe",
					seconds: "5",
					size: "720P",
					first_frame: options.imageUrl,
					last_frame: options.imageUrl,
				}),
				signal: AbortSignal.timeout(Math.min(30_000, Math.max(2_000, deadline - Date.now()))),
			});
			created = (await response.json().catch(() => ({}))) as typeof created;
			if (created?.video_id) break;
			const code = created?.code ?? "";
			const message = created?.message ?? created?.error?.message ?? `HTTP ${response.status}`;
			if (code === "video_queue_full" && attempt < 2 && Date.now() + 8000 < deadline) {
				await sleep(8000);
				created = undefined;
				continue;
			}
			return { ok: false, error: `视频生成失败：${message}` };
		} catch (error) {
			if (attempt < 2) {
				await sleep(2000);
				continue;
			}
			return { ok: false, error: `视频生成失败：${error instanceof Error ? error.message : String(error)}` };
		}
	}
	if (!created?.video_id) return { ok: false, error: "视频生成失败：未返回 video_id" };
	for (;;) {
		if (Date.now() >= deadline) return { ok: false, error: "视频生成超时" };
		await sleep(2000);
		try {
			const response = await assistantFetch(
				`${pollUrl}?video_id=${encodeURIComponent(created.video_id)}&model_name=${encodeURIComponent(PORTRAIT_VIDEO_MODEL)}`,
				{
					headers: { Authorization: `Bearer ${options.key}` },
					signal: AbortSignal.timeout(Math.min(20_000, Math.max(2_000, deadline - Date.now()))),
				},
			);
			const data = (await response.json().catch(() => ({}))) as {
				status?: string;
				url?: string;
				error?: { message?: string };
			};
			if (data.status === "completed" && data.url) {
				const video = await assistantFetch(data.url, { signal: AbortSignal.timeout(120_000) });
				if (!video.ok) return { ok: false, error: `下载循环动画失败 HTTP ${video.status}` };
				const bytes = Buffer.from(await video.arrayBuffer());
				mkdirSync(getAssistantDir(options.agentDir), { recursive: true });
				writeFileSync(portraitLoopPath(options.agentDir), bytes, { mode: 0o600 });
				return { ok: true, url: data.url, path: portraitLoopPath(options.agentDir) };
			}
			if (data.status === "failed") return { ok: false, error: `视频生成失败：${data.error?.message ?? "unknown"}` };
		} catch (error) {
			if (Date.now() >= deadline)
				return { ok: false, error: `视频生成超时：${error instanceof Error ? error.message : String(error)}` };
		}
	}
}

export interface PortraitRefreshResult {
	ok: boolean;
	url?: string;
	path?: string;
	mood?: string;
	error?: string;
	overview_ok?: boolean;
	overview_url?: string;
	overview_path?: string;
	overview_error?: string;
}

export async function refreshPortrait(
	agentDir: string,
	options: {
		now?: Date;
		reason?: string;
		mood?: string;
		timeoutMs?: number;
		fresh?: boolean;
		direction?: string;
		cwd?: string;
		triageModel?: string;
		complete?: Completer;
	} = {},
): Promise<PortraitRefreshResult> {
	const models = loadModels(agentDir);
	const entry = models.imageModels[models.imageEdit];
	const endpoint = imageEndpoint(entry?.baseUrl || "https://apihub.agnes-ai.com/v1");
	const key = agnesKey(agentDir, models.imageEdit);
	if (!key) return { ok: false, error: "Agnes key 未配置（AGNES_API_KEY 或 ~/.config/ton/agnes-key）" };
	const self = loadSelf(agentDir);
	const mood = (options.mood ?? self?.mood ?? "平静").trim();
	const base = ensurePortraitBase(agentDir);
	const baseData = dataUrlFor(base);
	const images = [baseData];
	const current = portraitImagePath(agentDir);
	if (!options.fresh && existsSync(current)) images.push(dataUrlFor(current));
	let direction = options.direction?.trim() ?? "";
	if (!direction) {
		try {
			const complete =
				options.complete ??
				(
					await createAssistantCompleter({
						agentDir,
						cwd: options.cwd ?? process.cwd(),
						modelRef: options.triageModel ?? "",
					})
				).complete;
			const previous = loadPortraitState(agentDir)?.look?.trim() ?? "";
			// Old versions stored "mood=...; look=hairstyle: ...; outfit: ..." here; those fixed
			// pool strings must not anchor her free choices.
			const previousLook = previous && !previous.startsWith("mood=") ? previous : undefined;
			direction = await choosePortraitDirection({
				agentDir,
				now: options.now ?? new Date(),
				mood,
				previousLook,
				complete,
				timeoutMs: Math.min(options.timeoutMs ?? 60_000, 60_000),
			});
		} catch {
			// If her text model is unavailable, still let the image model render her freely.
			direction = "";
		}
	}
	const prompt = buildPortraitPrompt(agentDir, mood, direction || undefined);
	// Generate the independent overview image in parallel, so a refresh does not double its wait.
	const overviewPromise: Promise<{ ok: boolean; url?: string; path?: string; error?: string }> =
		generateOverviewPortrait({
			agentDir,
			endpoint,
			key,
			model: models.imageEdit,
			base: baseData,
			mood,
			direction: direction || undefined,
			timeoutMs: options.timeoutMs ?? 180_000,
		}).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
	let response: Response;
	try {
		response = await assistantFetch(endpoint, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: models.imageEdit,
				tags: ["img2img"],
				prompt,
				size: "1024x1024",
				negative_prompt:
					"text, letters, words, caption, watermark, signature, logo, border, frame, close-up, headshot, half-body, cropped body, cut-off feet, cut-off head",
				extra_body: { image: images, response_format: "url" },
			}),
			signal: AbortSignal.timeout(options.timeoutMs ?? 180_000),
		});
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		return { ok: false, error: `Agnes HTTP ${response.status}: ${text.slice(0, 300)}` };
	}
	const data = (await response.json()) as { data?: Array<{ url?: string }> };
	const url = data.data?.[0]?.url;
	if (!url) return { ok: false, error: "Agnes 没有返回图片 URL" };
	try {
		const image = await assistantFetch(url, { signal: AbortSignal.timeout(120_000) });
		if (!image.ok) return { ok: false, error: `下载图片失败 HTTP ${image.status}` };
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		writeFileSync(portraitImagePath(agentDir), Buffer.from(await image.arrayBuffer()), { mode: 0o600 });
	} catch (error) {
		return { ok: false, error: `下载图片失败：${error instanceof Error ? error.message : String(error)}` };
	}
	const now = options.now ?? new Date();
	const lookText = direction;
	rmSync(portraitLoopPath(agentDir), { force: true });
	const overview = await overviewPromise;
	savePortraitState(agentDir, {
		schema: 1,
		updated_at: now.toISOString(),
		latest_url: url,
		mood,
		reason: options.reason ?? "manual",
		look: lookText,
		overview_url: overview.ok ? (overview.url ?? "") : "",
	});
	return {
		ok: true,
		url,
		path: portraitImagePath(agentDir),
		mood,
		overview_ok: overview.ok,
		overview_url: overview.url,
		overview_path: overview.path,
		overview_error: overview.error,
	};
}

/** Generate the main portrait's 5-second loop from the current portrait URL. */
export async function refreshPortraitLoop(
	agentDir: string,
	options: { now?: Date; timeoutMs?: number } = {},
): Promise<PortraitAssetResult> {
	const state = loadPortraitState(agentDir);
	if (!state?.latest_url) return { ok: false, error: "还没有主肖像" };
	const models = loadModels(agentDir);
	const entry = models.imageModels[models.imageEdit];
	const endpoint = imageEndpoint(entry?.baseUrl || "https://apihub.agnes-ai.com/v1");
	const key = agnesKey(agentDir, models.imageEdit);
	const now = options.now ?? new Date();
	if (!key) {
		const error = "Agnes key 未配置（AGNES_API_KEY 或 ~/.config/ton/agnes-key）";
		savePortraitState(agentDir, {
			...state,
			loop_attempted_at: now.toISOString(),
			loop_error: error,
		});
		return { ok: false, error };
	}
	const result = await generatePortraitLoop({
		agentDir,
		endpoint,
		key,
		imageUrl: state.latest_url,
		timeoutMs: Math.min(options.timeoutMs ?? 150_000, 150_000),
	});
	const latest = loadPortraitState(agentDir) ?? state;
	// A newer portrait arrived while the video was rendering; its loop must match the newer image.
	if (latest.latest_url && latest.latest_url !== state.latest_url) {
		return { ok: false, error: "主肖像已更新，丢弃旧的循环动画" };
	}
	if (result.ok) {
		savePortraitState(agentDir, {
			...latest,
			loop_url: result.url ?? "",
			loop_for_url: state.latest_url,
			loop_updated_at: now.toISOString(),
			loop_attempted_at: now.toISOString(),
			loop_error: "",
		});
	} else {
		savePortraitState(agentDir, {
			...latest,
			loop_attempted_at: now.toISOString(),
			loop_error: result.error ?? "",
		});
	}
	return result;
}

/** Generate the loop only when the current portrait has none, skipping recent failed retries. */
export async function maybeRefreshPortraitLoop(
	agentDir: string,
	options: { now?: Date; timeoutMs?: number; force?: boolean } = {},
): Promise<PortraitAssetResult & { skipped?: boolean }> {
	const state = loadPortraitState(agentDir);
	if (!state?.latest_url) return { ok: false, skipped: true, error: "还没有主肖像" };
	if (state.loop_for_url === state.latest_url && state.loop_url && existsSync(portraitLoopPath(agentDir))) {
		return { ok: true, skipped: true, url: state.loop_url, path: portraitLoopPath(agentDir) };
	}
	const now = options.now ?? new Date();
	if (!options.force && state.loop_attempted_at) {
		const attempted = Date.parse(state.loop_attempted_at);
		if (Number.isFinite(attempted) && now.getTime() - attempted < 60 * 60 * 1000) {
			return { ok: false, skipped: true, error: state.loop_error || "循环动画生成失败，稍后重试" };
		}
	}
	return refreshPortraitLoop(agentDir, { now, timeoutMs: options.timeoutMs });
}
