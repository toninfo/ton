/**
 * 腾讯文档采集器：OAuth 三元组 → 纯文本导出 → <归档根>/tencent-docs。
 * 凭证：collectors.json tencent-docs.* 或 TON_TENCENT_DOCS_* 环境变量。
 *
 * 调用量控制：
 * - 列表 mtime 未变则跳过导出；仅 fileIds 的条目先查 metadata（lastModifyTime），
 *   拿不到 mtime 时用正文 hash 兜底（hash 未变不重写）。
 * - 异步导出进度用指数退避轮询（500ms → 1s → 2s → 4s → 8s），单篇总预算 30s。
 * - 单次同步有 API 调用上限（默认 500），超出立即中止并返回明确原因。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { request } from "undici";
import { expandTildePath } from "../../../config.ts";
import { loadCollectorsConfig } from "./collectors-config.ts";
import { ensureArchiveLayout } from "./layout.ts";

const API = "https://docs.qq.com/openapi";
const DEFAULT_MAX_API_CALLS = 500;
const DEFAULT_MIN_INTERVAL_MINUTES = 360;
const DEFAULT_DAILY_API_LIMIT = 800;
const DEFAULT_POLL_INITIAL_DELAY_MS = 500;
const DEFAULT_POLL_MAX_DELAY_MS = 8_000;
const DEFAULT_POLL_TIMEOUT_MS = 30_000;
const EXPORTABLE_TYPES = new Set(["doc", "document", "smartsheet", "sheet", ""]);

export interface TencentDocsSyncResult {
	archiveRoot: string;
	docsDir: string;
	written: number;
	skipped: number;
	/** 本次同步实际发出的 HTTP 请求数（列表、metadata、导出、轮询、下载） */
	apiCalls: number;
	/** 达到单次同步调用上限而提前中止 */
	budgetExceeded: boolean;
	note: string;
}

export interface TencentDocsHttpInit {
	method: "GET" | "POST";
	headers?: Record<string, string>;
	body?: string;
}

export interface TencentDocsHttpResponse {
	statusCode: number;
	body: {
		text(): Promise<string>;
		arrayBuffer(): Promise<ArrayBuffer>;
	};
}

export type TencentDocsHttpRequest = (url: string | URL, init: TencentDocsHttpInit) => Promise<TencentDocsHttpResponse>;

export interface TencentDocsSyncOptions {
	/** 单次同步最多发出的请求数；默认 500 */
	maxApiCalls?: number;
	/** 两次列表同步的最小间隔；默认 360 分钟。`force` 时忽略。 */
	minIntervalMinutes?: number;
	/** 每日 API 请求预算；默认 800。`force` 时忽略。 */
	dailyApiLimit?: number;
	/** 手动强制同步，忽略间隔/日预算/配额退避。 */
	force?: boolean;
	/** 导出进度轮询初始间隔；默认 500ms，逐次翻倍至 pollMaxDelayMs */
	pollInitialDelayMs?: number;
	pollMaxDelayMs?: number;
	/** 单篇异步导出的轮询总预算；默认 30s */
	pollTimeoutMs?: number;
	/** 测试注入点；默认走 undici + setTimeout + Date.now */
	request?: TencentDocsHttpRequest;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

export class TencentDocsApiBudgetError extends Error {
	readonly limit: number;

	constructor(limit: number) {
		super(`腾讯文档 API 调用达到单次同步上限（${limit} 次）`);
		this.name = "TencentDocsApiBudgetError";
		this.limit = limit;
	}
}

interface Auth {
	clientId: string;
	openId: string;
	accessToken: string;
}

interface SyncClient {
	request: TencentDocsHttpRequest;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
	used: number;
	limit: number;
	pollInitialDelayMs: number;
	pollMaxDelayMs: number;
	pollTimeoutMs: number;
}

interface ApiContext {
	auth: Auth;
	client: SyncClient;
}

function envOr(cfg: string | undefined, ...names: string[]): string {
	for (const name of names) {
		const v = process.env[name];
		if (v?.trim()) return v.trim();
	}
	return (cfg || "").trim();
}

function resolveAuth(agentDir: string): Auth | undefined {
	const cfg = loadCollectorsConfig(agentDir)["tencent-docs"] || {};
	let file: Record<string, unknown> = {};
	if (cfg.tokenFile?.trim()) {
		try {
			file = JSON.parse(readFileSync(resolve(expandTildePath(cfg.tokenFile.trim())), "utf8")) as Record<
				string,
				unknown
			>;
		} catch {
			file = {};
		}
	}
	const pick = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : "");
	const clientId = envOr(cfg.clientId, "TON_TENCENT_DOCS_CLIENT_ID") || pick(file.client_id);
	const openId = envOr(cfg.openId, "TON_TENCENT_DOCS_OPEN_ID") || pick(file.open_id);
	const accessToken = envOr(cfg.accessToken, "TON_TENCENT_DOCS_ACCESS_TOKEN") || pick(file.access_token);
	if (!clientId || !openId || !accessToken) return undefined;
	return { clientId, openId, accessToken };
}

function safeName(title: string, fallback: string): string {
	const s = (title || fallback)
		.replace(/[\\/:*?"<>|\n\r\t]+/g, "_")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
	return s || fallback;
}

function createClient(options: TencentDocsSyncOptions): SyncClient {
	const limit =
		options.maxApiCalls && options.maxApiCalls > 0 ? Math.floor(options.maxApiCalls) : DEFAULT_MAX_API_CALLS;
	return {
		request: options.request ?? ((url, init) => request(url, init)),
		sleep: options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
		now: options.now ?? Date.now,
		used: 0,
		limit,
		pollInitialDelayMs: Math.max(1, Math.floor(options.pollInitialDelayMs ?? DEFAULT_POLL_INITIAL_DELAY_MS)),
		pollMaxDelayMs: Math.max(1, Math.floor(options.pollMaxDelayMs ?? DEFAULT_POLL_MAX_DELAY_MS)),
		pollTimeoutMs: Math.max(0, Math.floor(options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS)),
	};
}

/** 所有网络请求的唯一出口：先扣预算再发请求，保证 apiCalls 不超上限。 */
async function send(
	client: SyncClient,
	url: string | URL,
	init: TencentDocsHttpInit,
): Promise<TencentDocsHttpResponse> {
	if (client.used >= client.limit) throw new TencentDocsApiBudgetError(client.limit);
	client.used += 1;
	return client.request(url, init);
}

async function apiGet(ctx: ApiContext, path: string, query?: Record<string, string>): Promise<unknown> {
	const url = new URL(`${API}${path}`);
	if (query) {
		for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
	}
	const res = await send(ctx.client, url, {
		method: "GET",
		headers: {
			"Access-Token": ctx.auth.accessToken,
			"Client-Id": ctx.auth.clientId,
			"Open-Id": ctx.auth.openId,
		},
	});
	const text = await res.body.text();
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`腾讯文档非 JSON HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
	}
	const ret = typeof json === "object" && json && "ret" in json ? Number((json as { ret: unknown }).ret) : 0;
	if (res.statusCode >= 400 || (Number.isFinite(ret) && ret !== 0)) {
		const msg =
			typeof json === "object" && json && "msg" in json
				? String((json as { msg: unknown }).msg)
				: text.slice(0, 200);
		throw new Error(`腾讯文档 API ret=${ret}: ${msg}`);
	}
	return typeof json === "object" && json && "data" in json ? (json as { data: unknown }).data : json;
}

async function apiPost(ctx: ApiContext, path: string, body: unknown): Promise<unknown> {
	const res = await send(ctx.client, `${API}${path}`, {
		method: "POST",
		headers: {
			"Access-Token": ctx.auth.accessToken,
			"Client-Id": ctx.auth.clientId,
			"Open-Id": ctx.auth.openId,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});
	const text = await res.body.text();
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`腾讯文档非 JSON HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
	}
	const ret = typeof json === "object" && json && "ret" in json ? Number((json as { ret: unknown }).ret) : 0;
	if (res.statusCode >= 400 || (Number.isFinite(ret) && ret !== 0)) {
		throw new Error(`腾讯文档 API ret=${ret}`);
	}
	return typeof json === "object" && json && "data" in json ? (json as { data: unknown }).data : json;
}

/** v3 同步导出对部分文档返回 404；退回异步导出（先 text，轮询 progress，再下载）。 */
async function asyncExportText(ctx: ApiContext, fileId: string): Promise<string> {
	const encoded = encodeURIComponent(fileId);
	const created = (await apiPost(ctx, `/drive/v2/files/${encoded}/async-export`, { exportType: "text" })) as {
		operationID?: string;
	};
	const operation = created?.operationID;
	if (!operation) return "";
	const deadline = ctx.client.now() + ctx.client.pollTimeoutMs;
	let delay = ctx.client.pollInitialDelayMs;
	for (;;) {
		const progress = (await apiGet(ctx, `/drive/v2/files/${encoded}/export-progress`, {
			operationID: operation,
		})) as { progress?: number; url?: string };
		const url = typeof progress?.url === "string" ? progress.url : "";
		if ((progress?.progress ?? 0) >= 100 && url) {
			const res = await send(ctx.client, url, { method: "GET" });
			const buffer = Buffer.from(await res.body.arrayBuffer());
			return decodeExportBuffer(buffer);
		}
		if ((progress?.progress ?? 0) < 0) return "";
		const remaining = deadline - ctx.client.now();
		if (remaining <= 0) return "";
		const wait = Math.min(delay, remaining);
		await ctx.client.sleep(wait);
		// 等待被总预算截断，说明预算已用完，不再多发一次进度查询。
		if (wait < delay) return "";
		delay = Math.min(delay * 2, ctx.client.pollMaxDelayMs);
	}
}

interface ListedFile {
	id: string;
	title: string;
	type: string;
	mtime: string;
}

async function listFolder(ctx: ApiContext, folderId: string): Promise<ListedFile[]> {
	const out: ListedFile[] = [];
	let start = 0;
	for (let page = 0; page < 40; page++) {
		const fid = (folderId || "").trim();
		const path = !fid || fid === "/" ? "/drive/v2/folders/" : `/drive/v2/folders/${encodeURIComponent(fid)}`;
		const data = (await apiGet(ctx, path, {
			start: String(start),
			limit: "50",
			sortType: "browse",
			asc: "0",
		})) as { list?: Array<Record<string, unknown>>; next?: number };
		for (const it of data.list || []) {
			const id = String(it.ID || it.id || "");
			const title = String(it.title || it.name || id);
			const type = String(it.type || it.fileType || "").toLowerCase();
			const isFolder = type === "folder" || it.isFolder === true;
			if (isFolder) continue;
			out.push({
				id,
				title,
				type,
				mtime: String(it.lastModifyTime || it.mtime || ""),
			});
		}
		const nxt = Number(data.next || 0);
		if (!nxt || nxt <= start) break;
		start = nxt;
	}
	return out;
}

/** fileIds 只有 ID；先查 metadata 拿 lastModifyTime，失败时退回正文 hash 判断。 */
async function getFileMetadata(ctx: ApiContext, fileId: string): Promise<ListedFile> {
	const fallback: ListedFile = { id: fileId, title: fileId, type: "doc", mtime: "" };
	try {
		const data = await apiGet(ctx, `/drive/v2/files/${encodeURIComponent(fileId)}/metadata`);
		if (!data || typeof data !== "object") return fallback;
		const obj = data as Record<string, unknown>;
		return {
			id: fileId,
			title: String(obj.title || obj.name || fileId),
			type: String(obj.type || obj.fileType || "doc").toLowerCase(),
			mtime: String(obj.lastModifyTime || obj.mtime || ""),
		};
	} catch (err) {
		if (err instanceof TencentDocsApiBudgetError) throw err;
		return fallback;
	}
}

async function exportText(ctx: ApiContext, fileId: string): Promise<string> {
	try {
		const data = await apiGet(ctx, `/document/v3/files/${encodeURIComponent(fileId)}/export`, {
			exportType: "text",
		});
		const parsed = textOf(data);
		if (parsed) return parsed;
	} catch (err) {
		if (err instanceof TencentDocsApiBudgetError) throw err;
		// 退回异步导出
	}
	return asyncExportText(ctx, fileId);
}

function decodeExportBuffer(buffer: Buffer): string {
	let text = buffer.toString("utf8");
	if (text.includes("\u0000")) {
		const utf16 = buffer.toString("utf16le");
		if (utf16.replaceAll("\u0000", "").trim()) text = utf16;
	}
	return text.replaceAll("\u0000", "");
}

function textOf(data: unknown): string {
	if (typeof data === "string") return data.replaceAll("\u0000", "");
	if (data && typeof data === "object") {
		const obj = data as Record<string, unknown>;
		for (const key of ["content", "text", "data", "result"]) {
			if (typeof obj[key] === "string" && String(obj[key]).trim()) return String(obj[key]);
		}
	}
	return "";
}

interface SyncState {
	files: Record<string, string>;
	/** 无 mtime 的条目用导出正文 hash 判断是否变化 */
	hashes?: Record<string, string>;
	/** 上次真正发起列表请求的时间；用于低频轮询。 */
	lastListAt?: string;
	/** 每日 API 请求计数（本地日期）。 */
	apiDate?: string;
	apiCalls?: number;
	/** 腾讯返回 400011 的日期；当天不再请求。 */
	quotaDate?: string;
}

function localDay(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function isQuotaError(error: unknown): boolean {
	return /400011|Requests Use Up/i.test(error instanceof Error ? error.message : String(error));
}

function loadState(dir: string): SyncState {
	const file = join(dir, ".sync_state.json");
	if (!existsSync(file)) return { files: {} };
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { files: {} };
		const obj = raw as Record<string, unknown>;
		const files =
			obj.files && typeof obj.files === "object" && !Array.isArray(obj.files)
				? (obj.files as Record<string, string>)
				: {};
		const hashes =
			obj.hashes && typeof obj.hashes === "object" && !Array.isArray(obj.hashes)
				? (obj.hashes as Record<string, string>)
				: undefined;
		const out: SyncState = { files };
		if (hashes) out.hashes = hashes;
		if (typeof obj.lastListAt === "string") out.lastListAt = obj.lastListAt;
		if (typeof obj.apiDate === "string") out.apiDate = obj.apiDate;
		if (typeof obj.apiCalls === "number") out.apiCalls = obj.apiCalls;
		if (typeof obj.quotaDate === "string") out.quotaDate = obj.quotaDate;
		return out;
	} catch {
		return { files: {} };
	}
}

function saveState(dir: string, state: SyncState): void {
	writeFileSync(join(dir, ".sync_state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export async function syncTencentDocsArchive(
	agentDir: string,
	rawRoot?: string,
	options: TencentDocsSyncOptions = {},
): Promise<TencentDocsSyncResult> {
	const layout = ensureArchiveLayout(agentDir, rawRoot);
	const docsDir = layout.slots["tencent-docs"];
	mkdirSync(docsDir, { recursive: true });
	const auth = resolveAuth(agentDir);
	if (!auth) {
		return {
			archiveRoot: layout.root,
			docsDir,
			written: 0,
			skipped: 0,
			apiCalls: 0,
			budgetExceeded: false,
			note: "腾讯文档未配置。需要 clientId / openId / accessToken（或 TON_TENCENT_DOCS_*）。",
		};
	}

	const state = loadState(docsDir);
	const startedAt = new Date();
	const today = localDay(startedAt);
	const minIntervalMinutes = Math.max(0, Math.floor(options.minIntervalMinutes ?? DEFAULT_MIN_INTERVAL_MINUTES));
	const dailyApiLimit = Math.max(0, Math.floor(options.dailyApiLimit ?? DEFAULT_DAILY_API_LIMIT));
	const force = options.force === true;
	const result = (note: string, apiCalls = 0): TencentDocsSyncResult => ({
		archiveRoot: layout.root,
		docsDir,
		written: 0,
		skipped: 0,
		apiCalls,
		budgetExceeded: false,
		note,
	});
	const bumpApiUsage = (): void => {
		if (state.apiDate !== today) {
			state.apiDate = today;
			state.apiCalls = 0;
		}
		state.apiCalls = (state.apiCalls ?? 0) + client.used;
		state.lastListAt = startedAt.toISOString();
	};
	if (!force && state.quotaDate === today) {
		return result("腾讯文档今日配额已耗尽（400011），明天再同步。");
	}
	const lastListAt = Date.parse(state.lastListAt ?? "");
	if (
		!force &&
		minIntervalMinutes > 0 &&
		Number.isFinite(lastListAt) &&
		startedAt.getTime() - lastListAt < minIntervalMinutes * 60_000
	) {
		return result(`腾讯文档未到同步间隔（最短 ${minIntervalMinutes} 分钟），本轮跳过。`);
	}
	if (!force && dailyApiLimit > 0 && state.apiDate === today && (state.apiCalls ?? 0) >= dailyApiLimit) {
		return result(`腾讯文档今日 API 预算 ${dailyApiLimit} 次已用完，本轮跳过。`);
	}

	const client = createClient(options);
	const ctx: ApiContext = { auth, client };
	const cfg = loadCollectorsConfig(agentDir)["tencent-docs"] || {};
	const folders = cfg.folderIds?.length ? cfg.folderIds : ["/"];
	const listed: ListedFile[] = [];
	let budgetExceeded = false;
	try {
		for (const folder of folders) {
			listed.push(...(await listFolder(ctx, folder)));
		}
		const seen = new Set(listed.map((file) => file.id));
		for (const fileId of cfg.fileIds || []) {
			const id = fileId.trim();
			if (!id || seen.has(id)) continue;
			seen.add(id);
			listed.push(await getFileMetadata(ctx, id));
		}
	} catch (err) {
		if (isQuotaError(err)) {
			state.quotaDate = today;
			bumpApiUsage();
			saveState(docsDir, state);
			return result(`腾讯文档配额已耗尽（400011），明天再同步；本轮 ${client.used} 次请求。`, client.used);
		}
		if (!(err instanceof TencentDocsApiBudgetError)) {
			bumpApiUsage();
			saveState(docsDir, state);
			throw err;
		}
		budgetExceeded = true;
	}

	let written = 0;
	let skipped = 0;
	if (!budgetExceeded) {
		for (const file of listed) {
			if (!file.id) continue;
			if (file.type && !EXPORTABLE_TYPES.has(file.type)) {
				skipped += 1;
				continue;
			}
			if (file.mtime && state.files[file.id] === file.mtime) {
				skipped += 1;
				continue;
			}
			let body = "";
			try {
				body = await exportText(ctx, file.id);
			} catch (err) {
				if (err instanceof TencentDocsApiBudgetError) {
					budgetExceeded = true;
					break;
				}
				skipped += 1;
				continue;
			}
			if (!body.trim()) {
				skipped += 1;
				continue;
			}
			const contentHash = createHash("sha1").update(body.trim()).digest("hex");
			if (!file.mtime && state.hashes?.[file.id] === contentHash) {
				skipped += 1;
				continue;
			}
			const hash = createHash("sha1").update(file.id).digest("hex").slice(0, 10);
			const out = join(docsDir, `${safeName(file.title, "doc")}-${hash}.md`);
			writeFileSync(
				out,
				[
					"---",
					`title: ${JSON.stringify(file.title)}`,
					`tencent_file_id: ${JSON.stringify(file.id)}`,
					`type: ${JSON.stringify(file.type || "doc")}`,
					`mtime: ${JSON.stringify(file.mtime)}`,
					"---",
					"",
					body.trim(),
					"",
				].join("\n"),
				"utf8",
			);
			if (file.mtime) state.files[file.id] = file.mtime;
			state.hashes = state.hashes ?? {};
			state.hashes[file.id] = contentHash;
			written += 1;
		}
	}
	bumpApiUsage();
	saveState(docsDir, state);

	const note = budgetExceeded
		? `腾讯文档 API 预算中止：本次写入 ${written} 篇、跳过 ${skipped} 篇（上限 ${client.limit} 次）`
		: written > 0
			? `腾讯文档已写入 ${written} 篇（跳过 ${skipped}）`
			: `腾讯文档无更新（跳过 ${skipped}）`;

	return {
		archiveRoot: layout.root,
		docsDir,
		written,
		skipped,
		apiCalls: client.used,
		budgetExceeded,
		note,
	};
}
