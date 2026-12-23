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
			? `你上一次的形象描述（仅作参考，不必延续；如果显得成熟、老气，或与你现在 18 岁、刚入职的年龄身份不符，请直接换掉）：\n${options.previousLook.slice(0, 1500)}`
			: "",
		"",
		"这是你自己的新员工形象照，设置页主肖像是一张类似员工照的干净半身照。发型、服装、配饰、表情可以在适合你年龄和岗位的范围内自由决定，也可以延续或改变；但整体必须符合你 18 岁、2026 年刚入职场、担任私人特助的身份：清爽、年轻、自然、有学生气的新鲜感但不幼稚，不要成熟厚重、老气或精明强干的职业装造型。背景会统一为简洁干净的浅色纯色背景，光线柔和均匀，正面看向镜头。请写出具体方向：发型、妆容、得体的年轻职场半身着装、配饰、自然表情和姿态。",
	]
		.filter(Boolean)
		.join("\n");
	const system = `你是对方的私人特助。这是你自己的一张新的员工形象照（半身照）。形象细节由你决定，但要符合你 18 岁、刚入职场做特助的年龄和身份：清爽、年轻、自然、得体，避免成熟老气的造型。只输出一个 JSON 对象，不要解释、不要代码块：
{"direction":"给生图模型的完整形象描述：你此刻想呈现的适合 18 岁新人的发型、淡妆、年轻职场半身着装、配饰、表情和姿态，用你自己的话写，语言随你"}`;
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
		"Image 1 is the face identity reference for Shui. Keep her recognizable as the same person, but ignore the reference image's clothing, hairstyle, makeup, pose and background; render her as a fresh, natural 18-year-old young woman — clearly youthful and age-appropriate, not a mature executive.",
		"If image 2 is present, it is her previous portrait; keep only her face identity and continuity as the same person, ignoring any mature outfit, styling or framing.",
		"Employee-photo style half-body portrait: Shui from head down to around the waist/upper torso, centered, facing the camera with a natural, approachable expression; clean plain light neutral background (soft off-white, light gray or very pale blue); soft even studio lighting; realistic photographic look, modest and professional.",
		"Age-appropriate wardrobe and styling: simple, fresh, youthful smart-casual workwear for an 18-year-old new special assistant (for example a light-colored collared shirt or soft blouse, optionally with a neat fine-knit cardigan or simple vest); light natural makeup, simple youthful hairstyle, minimal understated accessories. Do not style her in heavy long coats, mature dark power suits, formal mature executive wear, heavy makeup, or glamorous/evening fashion.",
		`Her current mood: ${currentMood}.`,
		direction
			? `Her own direction for this portrait (follow its hairstyle, outfit, accessory and expression choices where they fit this age-appropriate employee half-body photo; keep the same face from Image 1; ignore any part of the direction that asks for full-body framing, a dramatic scene, mature styling or heavy makeup):\n${direction}`
			: "She chooses her own look within this age-appropriate employee half-body style.",
		"Create a new half-body employee-style portrait of Shui.",
		"No text, letters, captions, watermark, signature, logo, border or frame.",
	].join("\n\n");
}

export function buildOverviewPortraitPrompt(agentDir: string, mood?: string, look?: string): string {
	const self = loadSelf(agentDir);
	const currentMood = mood ?? self?.mood ?? "平静";
	const direction = look?.trim();
	return [
		"Image 1 is the face identity reference for Shui. Keep her recognizable as the same person; her hairstyle, outfit, accessories, expression, pose, background and visual style are hers to choose freely, but she should clearly look like a fresh, natural 18-year-old young woman rather than a mature executive.",
		`Her current mood: ${currentMood}.`,
		direction
			? `Her own direction for this portrait (follow its outfit, hairstyle, accessory and expression choices; if it conflicts with the reference image's clothing or styling, the direction wins — keep the same person from Image 1; keep the styling age-appropriate for an 18-year-old new assistant and ignore mature/heavy business styling):\n${direction}`
			: "She decides her own look and setting freely for this portrait, with fresh, age-appropriate styling for an 18-year-old new assistant.",
		"Create a separate portrait of Shui with fresh, youthful, age-appropriate styling; composition, background, pose, expression and visual style are hers to choose.",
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
				negative_prompt:
					"text, letters, words, caption, watermark, signature, logo, border, frame, mature older woman, heavy makeup, mature business suit, long wool coat, trench coat, executive styling, glamour photography",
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
					"text, letters, words, caption, watermark, signature, logo, border, frame, full-body, cropped head, tight face-only close-up, mature older woman, heavy makeup, mature business suit, long wool coat, trench coat, executive styling, dramatic background, fashion editorial, glamour photography",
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
