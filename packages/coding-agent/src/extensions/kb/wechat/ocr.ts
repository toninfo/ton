/**
 * 微信归档图片 OCR：扫描 images/ 下尚未 OCR 的图片，调用可配置的 MinerU 兼容端点，
 * 把 `[HH:MM:SS] 图片OCR: [图片OCR] 文件名: 文本` 追加到同会话的 text/<day>.md。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { loadOcrConfig, type WechatOcrConfig } from "./ocr-config.ts";

export { loadOcrConfig, type WechatOcrConfig } from "./ocr-config.ts";

export interface OcrRunOptions {
	limit?: number;
	/** 本轮总时间预算；到点就停，避免单轮被慢端点拖死 */
	budgetMs?: number;
	/** 测试注入；默认全局 fetch */
	fetchImpl?: typeof fetch;
}

export interface OcrRunResult {
	processed: number;
	skipped: number;
	failed: number;
	/** 本轮结束后仍未处理（含已放弃）的图片数 */
	pending: number;
	note: string;
}

const IMAGE_RE = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_.*\.(jpg|jpeg|png|webp|gif|bmp)$/i;

/** 去掉 base64/HTML/控制字符，折叠重复行，限制长度。 */
export function cleanOcrText(raw: string, maxChars = 4000): string {
	let text = raw
		.replace(/!\[[^\]]*\]\(data:image\/[^)]*\)/gs, "")
		.replace(/data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/g, "")
		.replace(/<[^>]+>/g, " ")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const norm = trimmed.replace(/[\p{P}\p{S}\p{Z}\d_\s]+/gu, "");
		if (!norm) continue;
		if (seen.has(norm)) continue;
		seen.add(norm);
		lines.push(trimmed);
	}
	text = lines.join("\n").trim();
	return text.length > maxChars ? text.slice(0, maxChars) : text;
}

interface ImageCandidate {
	path: string;
	name: string;
	textDir: string;
	day: string;
	clock: string;
}

function collectImages(root: string): ImageCandidate[] {
	const out: ImageCandidate[] = [];
	for (const kind of ["dm", "group"]) {
		const base = join(root, kind);
		if (!existsSync(base)) continue;
		let sessions: string[] = [];
		try {
			sessions = readdirSync(base);
		} catch {
			continue;
		}
		for (const session of sessions) {
			const imagesDir = join(base, session, "images");
			if (!existsSync(imagesDir)) continue;
			let files: string[] = [];
			try {
				files = readdirSync(imagesDir);
			} catch {
				continue;
			}
			for (const name of files) {
				const match = IMAGE_RE.exec(name);
				if (!match) continue;
				const day = `${match[1]}-${match[2]}-${match[3]}`;
				const clock = `${match[4]}:${match[5]}:${match[6]}`;
				out.push({
					path: join(imagesDir, name),
					name,
					textDir: join(base, session, "text"),
					day,
					clock,
				});
			}
		}
	}
	return out;
}

/** 检查任何 text 日文件里是否已有该图片的 OCR 行。 */
function alreadyOcrd(candidate: ImageCandidate): boolean {
	if (!existsSync(candidate.textDir)) return false;
	const marker = `[图片OCR] ${candidate.name}`;
	let files: string[] = [];
	try {
		files = readdirSync(candidate.textDir);
	} catch {
		return false;
	}
	for (const name of files) {
		if (!name.endsWith(".md")) continue;
		try {
			if (readFileSync(join(candidate.textDir, name), "utf8").includes(marker)) return true;
		} catch {
			// 跳过不可读文件
		}
	}
	return false;
}

function endpointOf(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return /\/v1$/.test(trimmed) ? `${trimmed}/file_parse` : `${trimmed}/v1/file_parse`;
}

interface OcrFailure {
	attempts: number;
	lastError: string;
	at: string;
}

function failuresPath(agentDir: string): string {
	return join(agentDir, "kb", "ocr-failures.json");
}

function readFailures(agentDir: string): Record<string, OcrFailure> {
	const path = failuresPath(agentDir);
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, OcrFailure>;
		return raw && typeof raw === "object" ? raw : {};
	} catch {
		return {};
	}
}

function writeFailures(agentDir: string, failures: Record<string, OcrFailure>): void {
	try {
		mkdirSync(join(agentDir, "kb"), { recursive: true });
		writeFileSync(failuresPath(agentDir), `${JSON.stringify(failures, null, 2)}\n`, "utf8");
	} catch {
		// 记录失败不影响主流程
	}
}

async function ocrImageFile(
	path: string,
	config: WechatOcrConfig,
	fetchImpl: typeof fetch,
): Promise<{ text: string; error: string }> {
	const data = readFileSync(path);
	const ext = extname(path).slice(1).toLowerCase();
	const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
	const url = new URL(endpointOf(config.baseUrl));
	url.searchParams.set("tier", config.tier);
	url.searchParams.set("ocr_mode", config.mode);
	url.searchParams.set("output_formats", "markdown");
	let lastError = "";
	for (let attempt = 0; attempt <= config.retries; attempt++) {
		try {
			const form = new FormData();
			form.append("files", new Blob([data], { type: mime }), basename(path));
			const response = await fetchImpl(url, {
				method: "POST",
				body: form,
				signal: AbortSignal.timeout(config.timeoutSeconds * 1000),
			});
			if (!response.ok) {
				lastError = `HTTP ${response.status}`;
				continue;
			}
			const payload = (await response.json()) as {
				files?: Array<{ content?: { markdown?: string } }>;
			};
			const markdown = payload.files?.[0]?.content?.markdown ?? "";
			return { text: cleanOcrText(markdown, config.maxTextChars), error: "" };
		} catch (error) {
			lastError =
				error instanceof Error && error.name === "TimeoutError"
					? "timeout"
					: error instanceof Error
						? error.message.slice(0, 120)
						: String(error);
		}
	}
	return { text: "", error: lastError || "empty response" };
}

/** 跑一轮 OCR；默认每轮最多 limitPerRun 张（可被 options.limit 覆盖）。 */
export async function runWechatOcr(agentDir: string, root: string, options: OcrRunOptions = {}): Promise<OcrRunResult> {
	const config = loadOcrConfig(agentDir);
	if (!config.enabled)
		return { processed: 0, skipped: 0, failed: 0, pending: 0, note: "OCR 未启用（kb/ocr.json enabled=false）" };
	if (!config.baseUrl.trim()) return { processed: 0, skipped: 0, failed: 0, pending: 0, note: "OCR 未配置 baseUrl" };
	const fetchImpl = options.fetchImpl ?? fetch;
	const limit = Math.max(1, options.limit ?? config.limitPerRun);
	const failures = readFailures(agentDir);
	const candidates = collectImages(root).filter((candidate) => !alreadyOcrd(candidate));
	let processed = 0;
	let failed = 0;
	let skipped = 0;
	let dead = 0;
	let budgetHit = false;
	const deadline = options.budgetMs && options.budgetMs > 0 ? Date.now() + options.budgetMs : Infinity;
	for (const candidate of candidates) {
		if (processed >= limit) break;
		if (Date.now() >= deadline) {
			budgetHit = true;
			break;
		}
		const previous = failures[candidate.path];
		if (previous && previous.attempts >= 3) {
			dead += 1;
			continue;
		}
		let size = 0;
		try {
			size = readFileSync(candidate.path).byteLength;
		} catch {
			skipped += 1;
			continue;
		}
		if (size <= 0 || size > config.maxImageBytes) {
			skipped += 1;
			continue;
		}
		const result = await ocrImageFile(candidate.path, config, fetchImpl);
		if (!result.text) {
			if (!result.error) {
				// 图片本身没有可识别文字：记成不再重试，但不算失败。
				skipped += 1;
				failures[candidate.path] = { attempts: 3, lastError: "no text", at: new Date().toISOString() };
				continue;
			}
			failed += 1;
			failures[candidate.path] = {
				attempts: (previous?.attempts ?? 0) + 1,
				lastError: result.error,
				at: new Date().toISOString(),
			};
			continue;
		}
		if (previous) delete failures[candidate.path];
		const text = result.text;
		mkdirSync(candidate.textDir, { recursive: true });
		const file = join(candidate.textDir, `${candidate.day}.md`);
		const prev = existsSync(file) ? readFileSync(file, "utf8") : "";
		const singleLine = text.replace(/\s+/g, " ").trim();
		writeFileSync(file, `${prev}[${candidate.clock}] 图片OCR: [图片OCR] ${candidate.name}: ${singleLine}\n`, "utf8");
		processed += 1;
	}
	writeFailures(agentDir, failures);
	const deadNote = dead > 0 ? `，放弃 ${dead}` : "";
	const pending = Math.max(0, candidates.length - processed - skipped - failed - dead);
	return {
		processed,
		skipped,
		failed,
		pending,
		note: `OCR 完成：写入 ${processed}，跳过 ${skipped}，失败 ${failed}${deadNote}${pending > 0 ? `，待处理 ${pending}` : ""}${budgetHit ? "（本轮时间预算已到）" : ""}`,
	};
}
