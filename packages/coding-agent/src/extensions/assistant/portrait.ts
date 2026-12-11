/**
 * Shui's portrait refresh: base identity image + latest portrait + her current mood/self.
 * The face is only referenced from the original base image; the image editor may change hair,
 * clothes, accessories, makeup and tattoos. A changed face is accepted (no face-swap step).
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getPackageDir } from "../../config.ts";
import { loadPhoton } from "../../utils/photon.ts";
import { agnesKey, loadModels } from "./models.ts";
import { getAssistantDir } from "./paths.ts";
import { loadSelf } from "./self.ts";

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

const HAIRSTYLES = [
	"a short textured bob with wispy bangs",
	"a high ponytail with face-framing strands",
	"loose shoulder-length waves",
	"a sleek low bun",
	"layered mid-length hair with curtain bangs",
	"a messy half-up bun",
];
const OUTFITS = [
	"an oversized cream knit sweater",
	"a black tailored blazer over a white shirt",
	"a vintage denim jacket",
	"a white linen shirt",
	"a dark green bomber jacket",
	"a simple black dress",
];
const ACCESSORIES = [
	"small silver hoop earrings",
	"a thin gold necklace",
	"a black beanie",
	"a delicate pendant necklace",
	"no visible accessories",
];
const MAKEUP = ["soft natural makeup", "a bold red lip", "subtle eyeliner and glossy lips", "fresh dewy makeup"];
/** Expression follows Shui's current mood; it is never a random pick. */
export function expressionForMood(mood: string): string {
	const value = mood.toLowerCase();
	if (/(不顺利|不太顺利|不顺|不开心|不高兴|不好|难受|失败|搞砸|frustrated|upset)/.test(value)) {
		return "a quiet, wry smile";
	}
	if (/(开心|高兴|兴奋|顺利|完成|成功|庆祝|happy|excited|great|proud|celebrate)/.test(value)) {
		return "a bright, happy laugh";
	}
	if (/(累|疲惫|困|压力|很忙|太忙|忙碌|tired|exhausted|stress)/.test(value)) {
		return "a gentle, slightly tired smile";
	}
	if (/(烦|郁闷|低落|难过|生气|无力|失落|沮丧|frustrated|sad|angry)/.test(value)) {
		return "a quiet, wry smile";
	}
	if (/(自信|满足|骄傲|confident|content|proud)/.test(value)) {
		return "a confident, satisfied smile";
	}
	return "a warm, natural smile";
}

function pick<T>(items: T[]): T {
	return items[Math.floor(Math.random() * items.length)] as T;
}

/** A concrete look so the editor changes the styling instead of copying image 1. */
export function choosePortraitLook(mood: string, avoidWhite = false): string {
	const outfits = avoidWhite ? OUTFITS.filter((outfit) => !/white/i.test(outfit)) : OUTFITS;
	return `hairstyle: ${pick(HAIRSTYLES)}; outfit: ${pick(outfits)}; accessories: ${pick(ACCESSORIES)}; makeup: ${pick(MAKEUP)}; expression: ${expressionForMood(mood)}`;
}

export function buildPortraitPrompt(agentDir: string, mood?: string, look?: string): string {
	const self = loadSelf(agentDir);
	const currentMood = mood ?? self?.mood ?? "平静";
	const traits = self?.traits.slice(0, 3).join(", ") || "calm, direct, quietly confident";
	const concreteLook = look ?? choosePortraitLook(currentMood);
	return [
		"Use image 1 ONLY as the face identity reference: face shape, eyes, nose, mouth and skin tone. Do NOT copy its expression; expression is not part of identity.",
		"Do NOT copy image 1's hairstyle, clothing, accessories, makeup or background.",
		"If image 2 is present, it is the previous portrait: evolve the styling; do not repeat the exact same hairstyle or outfit.",
		"Shui is an 18-year-old young woman with a youthful face and a little baby fat in her cheeks.",
		`Current mood: ${currentMood}. Visual direction: ${traits}.`,
		`Today's concrete look (styling must be visibly different from image 1): ${concreteLook}.`,
		"Expression: make the chosen expression clearly visible in the face and eyes; do not fall back to a neutral or blank look.",
		"Create a new portrait with that look. Same person, new styling; the expression comes from the current mood above, never copied from image 1.",
		"The image must contain no text, no letters, no captions, no watermark.",
	].join("\n\n");
}

/** A separate, candid overview image: cut out from a white background, no frame or ID framing. */
export function buildOverviewPortraitPrompt(agentDir: string, mood?: string, look?: string): string {
	const self = loadSelf(agentDir);
	const currentMood = mood ?? self?.mood ?? "平静";
	const traits = self?.traits.slice(0, 3).join(", ") || "calm, direct, quietly confident";
	const concreteLook = look ?? choosePortraitLook(currentMood, true);
	return [
		"Use image 1 ONLY as the face identity reference: face shape, eyes, nose, mouth and skin tone. Do NOT copy its expression or its background.",
		"Create a separate candid half-body lifestyle portrait of Shui, an 18-year-old young woman with a youthful face and a little baby fat in her cheeks.",
		"Pose: torso angled about 45 degrees, head turned slightly away from the camera, looking off-camera, relaxed natural shoulders, one hand can lightly touch her hair. Not a passport photo; not facing the camera straight.",
		"Background must be pure flat white (#FFFFFF), isolated cutout, no shadow, no gradient, no studio backdrop, no frame, no border.",
		"Wear a dark or saturated colored outfit, never white; hairstyle and outfit may differ from the main portrait.",
		`Current mood: ${currentMood}. Visual direction: ${traits}.`,
		`Today's concrete look: ${concreteLook}.`,
		"Expression: a natural, lively expression that fits the mood; clearly visible in the face and eyes.",
		"The image must contain no text, no letters, no captions, no watermark.",
	].join("\n\n");
}

/** Flood-fill the white studio background from the edges, then feather the cutout edge. */
async function makeOverviewTransparent(input: Buffer): Promise<Buffer> {
	const photon = await loadPhoton();
	if (!photon) return input;
	let image: ReturnType<typeof photon.PhotonImage.new_from_byteslice> | undefined;
	try {
		image = photon.PhotonImage.new_from_byteslice(input);
		const width = image.get_width();
		const height = image.get_height();
		const pixels = image.get_raw_pixels();
		const background = new Uint8Array(width * height);
		const queue = new Int32Array(width * height);
		let head = 0;
		let tail = 0;
		const isWhite = (index: number): boolean => {
			const offset = index * 4;
			const red = pixels[offset] ?? 0;
			const green = pixels[offset + 1] ?? 0;
			const blue = pixels[offset + 2] ?? 0;
			return (
				red >= 232 && green >= 232 && blue >= 232 && Math.max(red, green, blue) - Math.min(red, green, blue) <= 16
			);
		};
		const push = (index: number): void => {
			if (!background[index] && isWhite(index)) {
				background[index] = 1;
				queue[tail++] = index;
			}
		};
		for (let x = 0; x < width; x += 1) {
			push(x);
			push((height - 1) * width + x);
		}
		for (let y = 0; y < height; y += 1) {
			push(y * width);
			push(y * width + width - 1);
		}
		while (head < tail) {
			const index = queue[head++]!;
			const x = index % width;
			const y = (index - x) / width;
			if (x > 0) push(index - 1);
			if (x < width - 1) push(index + 1);
			if (y > 0) push(index - width);
			if (y < height - 1) push(index + width);
		}
		// No substantial white background: leave the image alone rather than cutting holes.
		if (tail < width * height * 0.05) return input;
		const eroded = new Uint8Array(background);
		for (let y = 0; y < height; y += 1) {
			for (let x = 0; x < width; x += 1) {
				const index = y * width + x;
				if (background[index]) continue;
				if (
					(x > 0 && background[index - 1]) ||
					(x < width - 1 && background[index + 1]) ||
					(y > 0 && background[index - width]) ||
					(y < height - 1 && background[index + width])
				) {
					eroded[index] = 1;
				}
			}
		}
		const mask = new Uint8Array(width * height);
		for (let index = 0; index < mask.length; index += 1) mask[index] = eroded[index] ? 0 : 255;
		const alpha = new Uint8Array(width * height);
		for (let y = 0; y < height; y += 1) {
			for (let x = 0; x < width; x += 1) {
				let sum = 0;
				let count = 0;
				for (let dy = -1; dy <= 1; dy += 1) {
					for (let dx = -1; dx <= 1; dx += 1) {
						const xx = x + dx;
						const yy = y + dy;
						if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
						sum += mask[yy * width + xx]!;
						count += 1;
					}
				}
				alpha[y * width + x] = Math.round(sum / count);
			}
		}
		for (let index = 0; index < alpha.length; index += 1) {
			const value = alpha[index]!;
			if (value > 0 && value < 255) {
				// Remove the white fringe mixed into semi-transparent edge pixels.
				const amount = value / 255;
				const offset = index * 4;
				for (let channel = 0; channel < 3; channel += 1) {
					pixels[offset + channel] = Math.max(
						0,
						Math.min(255, Math.round((pixels[offset + channel]! - (1 - amount) * 255) / amount)),
					);
				}
			}
			pixels[index * 4 + 3] = value;
		}
		image.set_imgdata({ data: pixels, width, height } as never);
		return Buffer.from(image.get_bytes());
	} catch {
		return input;
	} finally {
		image?.free();
	}
}

async function generateOverviewPortrait(options: {
	agentDir: string;
	endpoint: string;
	key: string;
	model: string;
	base: string;
	mood: string;
	timeoutMs: number;
}): Promise<{ ok: boolean; url?: string; path?: string; error?: string }> {
	const look = choosePortraitLook(options.mood, true);
	const prompt = buildOverviewPortraitPrompt(options.agentDir, options.mood, look);
	let response: Response;
	try {
		response = await fetch(options.endpoint, {
			method: "POST",
			headers: { Authorization: `Bearer ${options.key}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: options.model,
				tags: ["img2img"],
				prompt,
				size: "1024x1024",
				negative_prompt:
					"text, letters, words, caption, watermark, signature, logo, border, frame, gray background, gradient, shadow, studio, passport photo, ID photo, frontal, facing camera, symmetrical, stiff, blank expression, white clothing",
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
		const image = await fetch(url, { signal: AbortSignal.timeout(120_000) });
		if (!image.ok) return { ok: false, error: `下载概览图失败 HTTP ${image.status}` };
		const raw = Buffer.from(await image.arrayBuffer());
		const cutout = await makeOverviewTransparent(raw);
		mkdirSync(getAssistantDir(options.agentDir), { recursive: true });
		const path = portraitOverviewImagePath(options.agentDir);
		writeFileSync(path, cutout, { mode: 0o600 });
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
	options: { now?: Date; reason?: string; mood?: string; timeoutMs?: number; fresh?: boolean } = {},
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
	const look = choosePortraitLook(mood);
	const prompt = buildPortraitPrompt(agentDir, mood, look);
	// Generate the independent overview cutout in parallel, so a refresh does not double its wait.
	const overviewPromise: Promise<{ ok: boolean; url?: string; path?: string; error?: string }> =
		generateOverviewPortrait({
			agentDir,
			endpoint,
			key,
			model: models.imageEdit,
			base: baseData,
			mood,
			timeoutMs: options.timeoutMs ?? 180_000,
		}).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
	let response: Response;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: models.imageEdit,
				tags: ["img2img"],
				prompt,
				size: "1024x1024",
				negative_prompt:
					"text, letters, words, caption, watermark, signature, logo, serious, neutral face, blank expression, frown, sad",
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
		const image = await fetch(url, { signal: AbortSignal.timeout(120_000) });
		if (!image.ok) return { ok: false, error: `下载图片失败 HTTP ${image.status}` };
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		writeFileSync(portraitImagePath(agentDir), Buffer.from(await image.arrayBuffer()), { mode: 0o600 });
	} catch (error) {
		return { ok: false, error: `下载图片失败：${error instanceof Error ? error.message : String(error)}` };
	}
	const now = options.now ?? new Date();
	const lookText = `mood=${mood}; look=${look}; edit=${models.imageEdit}; reason=${options.reason ?? "manual"}`;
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
