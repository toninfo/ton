/**
 * Shui's portrait refresh: base identity image + latest portrait + her current mood/self.
 * The face is only referenced from the original base image; the image editor may change hair,
 * clothes, accessories, makeup and tattoos. A changed face is accepted (no face-swap step).
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { getPackageDir } from "../../config.ts";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { formatLocalIso } from "../time.ts";
import { assistantFetch } from "./http.ts";
import { agnesKey, loadModels } from "./models.ts";
import { getAssistantDir } from "./paths.ts";
import { shuiCoreFacts } from "./profile/core.ts";
import { loadSelf } from "./self.ts";
import {
	runShuiMaintenanceTurn,
	type ShuiMaintenanceRunner,
	type ShuiMaintenanceTurnOptions,
} from "./shui-maintenance.ts";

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

function createPortraitDirectionTool(capture: { direction?: string }): ToolDefinition {
	return defineTool({
		name: "shui_portrait_direction",
		label: "决定形象方向",
		description: "提交 Shui 新形象照的完整造型方向；本轮只调用一次。",
		parameters: Type.Object({
			direction: Type.String({
				description:
					"给生图模型的完整形象描述：你此刻想呈现的发型、妆容、服装、配饰、表情、姿态、光线和氛围，用你自己的话写，语言随你",
			}),
		}),
		execute: async (_toolCallId, params) => {
			const direction = typeof params.direction === "string" ? params.direction.trim().slice(0, 3000) : "";
			if (!direction) {
				return { content: [{ type: "text" as const, text: "缺少 direction。" }], details: {} };
			}
			if (capture.direction) {
				return {
					content: [{ type: "text" as const, text: "本轮已经提交过形象方向，不要重复调用。" }],
					details: {},
				};
			}
			capture.direction = direction;
			return { content: [{ type: "text" as const, text: "已记下新的形象方向。" }], details: {} };
		},
	});
}

async function choosePortraitDirection(options: {
	agentDir: string;
	now: Date;
	mood: string;
	previousLook?: string;
	timeoutMs: number;
	agentTurn?: ShuiMaintenanceRunner;
}): Promise<string> {
	const facts = shuiCoreFacts(options.agentDir);
	const prompt = [
		`现在是 ${formatLocalIso(options.now)}。`,
		`你此刻的心情：${options.mood || "平静"}。`,
		options.previousLook
			? `你上一次的形象描述（可以延续一部分，也可以完全换掉）：\n${options.previousLook.slice(0, 1500)}`
			: "",
		"",
		`这是你自己的新形象照，主肖像是半身照，使用深色背景。基础要求只有这些：你是 ${facts.ageNumber} 岁、半身照、深色背景。发型、妆容、服装、配饰、表情、姿态、光线、氛围和画面风格全部由你决定，贴合你自主进化出的个性；没有固定风格、清单或固化规则，可以延续也可以彻底改变。请写出具体方向。`,
	]
		.filter(Boolean)
		.join("\n");
	const taskInstructions = `这是你自己的一张新的形象照（半身照，深色背景）。除了年龄和半身照、深色背景这些基础信息，你想怎么呈现自己由你决定，没有固定风格或限制；可以延续之前的自己，也可以随时换一个方向。
请调用一次 shui_portrait_direction 提交完整 direction。`;
	const capture: { direction?: string } = {};
	const agentTurn = options.agentTurn ?? runShuiMaintenanceTurn;
	const turnOptions: ShuiMaintenanceTurnOptions = {
		agentDir: options.agentDir,
		now: options.now,
		task: "portrait-direction",
		prompt,
		taskInstructions,
		customTools: [createPortraitDirectionTool(capture)],
		timeoutMs: Math.max(1_000, Math.min(options.timeoutMs, 60_000)),
	};
	await agentTurn(turnOptions);
	if (!capture.direction) throw new Error("形象方向为空");
	return capture.direction;
}

export function buildPortraitPrompt(agentDir: string, mood?: string, look?: string): string {
	const self = loadSelf(agentDir);
	const currentMood = mood ?? self?.mood ?? "平静";
	const direction = look?.trim();
	const facts = shuiCoreFacts(agentDir);
	const person = facts.gender === "女" ? "woman" : "person";
	return [
		`Image 1 is the face identity reference for ${facts.name}. Keep her recognizable as the same person; her hairstyle, makeup, outfit, accessories, expression, pose, lighting and visual style are hers to choose freely.`,
		"If image 2 is present, it is her previous portrait; she may continue any part of it or change everything.",
		`${facts.name} is an ${facts.ageNumber}-year-old ${person}.`,
		"Half-body portrait.",
		"Dark background.",
		`Her current mood: ${currentMood}.`,
		direction
			? `Her own direction for this portrait (follow strictly; if it conflicts with the reference image's outfit, glasses, hairstyle, accessories or makeup, the direction wins — keep the same person from Image 1):\n${direction}`
			: "She decides her own look freely for this portrait; follow her own evolving personality without imposing any fixed style.",
		`Create a new half-body portrait of ${facts.name} with a dark background.`,
		"No text, letters, captions, watermark, signature, logo, border or frame.",
	].join("\n\n");
}

export function buildOverviewPortraitPrompt(agentDir: string, mood?: string, look?: string): string {
	const self = loadSelf(agentDir);
	const currentMood = mood ?? self?.mood ?? "平静";
	const direction = look?.trim();
	const facts = shuiCoreFacts(agentDir);
	const person = facts.gender === "女" ? "woman" : "person";
	return [
		`Image 1 is the face identity reference for ${facts.name}. Keep her recognizable as the same person; her hairstyle, outfit, accessories, expression, pose, background and visual style are hers to choose freely.`,
		`${facts.name} is an ${facts.ageNumber}-year-old ${person}.`,
		`Her current mood: ${currentMood}.`,
		direction
			? `Her own direction for this portrait (follow strictly; if it conflicts with the reference image's outfit, glasses, hairstyle, accessories or makeup, the direction wins — keep the same person from Image 1):\n${direction}`
			: "She decides her own look and setting freely for this portrait.",
		`Create a separate portrait of ${facts.name} following her own direction; composition, background, pose, expression and visual style are all hers to choose.`,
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
		/** Tests inject a fake maintenance agent turn. */
		agentTurn?: ShuiMaintenanceRunner;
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
			const previous = loadPortraitState(agentDir)?.look?.trim() ?? "";
			// Old versions stored "mood=...; look=hairstyle: ...; outfit: ..." here; those fixed
			// pool strings must not anchor her free choices.
			const previousLook = previous && !previous.startsWith("mood=") ? previous : undefined;
			direction = await choosePortraitDirection({
				agentDir,
				now: options.now ?? new Date(),
				mood,
				previousLook,
				timeoutMs: Math.min(options.timeoutMs ?? 60_000, 60_000),
				...(options.agentTurn ? { agentTurn: options.agentTurn } : {}),
			});
		} catch {
			// If her agent turn is unavailable, still let the image model render her freely.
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
				negative_prompt: "text, letters, words, caption, watermark, signature, logo, border, frame",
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
