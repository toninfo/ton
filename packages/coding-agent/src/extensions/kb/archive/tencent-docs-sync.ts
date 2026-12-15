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
import JSZip from "jszip";
import mammoth from "mammoth";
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
const SHEET_TYPES = new Set(["sheet", "smartsheet"]);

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

/** 部分文档异步导出选 text 实际返回的是 docx（ZIP）字节流。 */
function isZipBuffer(buffer: Buffer): boolean {
	if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) return false;
	return (
		(buffer[2] === 3 || buffer[2] === 5 || buffer[2] === 7) && (buffer[3] === 4 || buffer[3] === 6 || buffer[3] === 8)
	);
}

async function asyncExportBuffer(
	ctx: ApiContext,
	fileId: string,
	exportType: "text" | "xlsx" | "docx",
): Promise<Buffer | undefined> {
	const encoded = encodeURIComponent(fileId);
	const created = (await apiPost(ctx, `/drive/v2/files/${encoded}/async-export`, { exportType })) as {
		operationID?: string;
	};
	const operation = created?.operationID;
	if (!operation) return undefined;
	const deadline = ctx.client.now() + ctx.client.pollTimeoutMs;
	let delay = ctx.client.pollInitialDelayMs;
	for (;;) {
		const progress = (await apiGet(ctx, `/drive/v2/files/${encoded}/export-progress`, {
			operationID: operation,
		})) as { progress?: number; url?: string };
		const url = typeof progress?.url === "string" ? progress.url : "";
		if ((progress?.progress ?? 0) >= 100 && url) {
			const res = await send(ctx.client, url, { method: "GET" });
			return Buffer.from(await res.body.arrayBuffer());
		}
		if ((progress?.progress ?? 0) < 0) return undefined;
		const remaining = deadline - ctx.client.now();
		if (remaining <= 0) return undefined;
		const wait = Math.min(delay, remaining);
		await ctx.client.sleep(wait);
		// 等待被总预算截断，说明预算已用完，不再多发一次进度查询。
		if (wait < delay) return undefined;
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

async function docxBufferToText(buffer: Buffer): Promise<string> {
	try {
		const result = await mammoth.extractRawText({ buffer });
		return (result.value ?? "").replaceAll("\u0000", "").trim();
	} catch {
		return "";
	}
}

async function exportDocxText(ctx: ApiContext, fileId: string): Promise<string> {
	const buffer = await asyncExportBuffer(ctx, fileId, "docx");
	if (!buffer) return "";
	return docxBufferToText(buffer);
}

async function exportText(ctx: ApiContext, fileId: string, fileType: string): Promise<string> {
	if (SHEET_TYPES.has(fileType)) {
		const buffer = await asyncExportBuffer(ctx, fileId, "xlsx");
		if (!buffer) return "";
		const text = await workbookToMarkdown(buffer);
		return text || decodeExportBuffer(buffer);
	}
	let fallback = "";
	try {
		const data = await apiGet(ctx, `/document/v3/files/${encodeURIComponent(fileId)}/export`, {
			exportType: "text",
		});
		const parsed = textOf(data);
		if (parsed && !looksBinaryText(parsed)) return parsed;
		if (parsed) fallback = parsed;
	} catch (err) {
		if (err instanceof TencentDocsApiBudgetError) throw err;
		// 退回异步导出
	}
	const buffer = await asyncExportBuffer(ctx, fileId, "text");
	if (buffer) {
		if (isZipBuffer(buffer)) {
			const docxText = await docxBufferToText(buffer);
			if (docxText) return docxText;
		} else {
			const asyncText = decodeExportBuffer(buffer);
			if (asyncText && !looksBinaryText(asyncText)) return asyncText;
		}
		const docxText = await exportDocxText(ctx, fileId);
		if (docxText) return docxText;
		if (!isZipBuffer(buffer)) {
			const asyncText = decodeExportBuffer(buffer);
			if (asyncText) return asyncText;
		}
	}
	return fallback;
}

function decodeExportBuffer(buffer: Buffer): string {
	let text = buffer.toString("utf8");
	if (text.includes("\u0000")) {
		const utf16 = buffer.toString("utf16le");
		if (utf16.replaceAll("\u0000", "").trim()) text = utf16;
	}
	return text.replaceAll("\u0000", "");
}

function hasLoneSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) i += 1;
			else return true;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return true;
		}
	}
	return false;
}

function looksBinaryText(text: string): boolean {
	if (text.includes("\u0000")) return true;
	if (hasLoneSurrogate(text)) return true;
	const replacementCount = text.match(/�/g)?.length ?? 0;
	if (replacementCount > 20) return true;
	let control = 0;
	const sample = text.slice(0, 2000);
	for (const ch of sample) {
		const code = ch.codePointAt(0) ?? 0;
		if (code < 0x20 && ch !== "\n" && ch !== "\r" && ch !== "\t") control += 1;
	}
	return control > 20;
}

/** 旧版同步把二进制当文本写进 .md；这类文件即使 mtime 未变也要重新导出。 */
function outputNeedsRepair(path: string, fileType: string): boolean {
	try {
		const text = readFileSync(path, "utf8");
		const bodyStart = text.indexOf("\n---\n", 4);
		const body = bodyStart >= 0 ? text.slice(bodyStart + 5) : text;
		if (looksBinaryText(body)) return true;
		return SHEET_TYPES.has(fileType) && !/^## /m.test(body);
	} catch {
		return true;
	}
}

interface CellStyleInfo {
	date: boolean;
	time: boolean;
}

function decodeXml(value: string): string {
	return value
		.replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_, num: string) => String.fromCodePoint(Number.parseInt(num, 10)))
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

function xmlAttr(tag: string, name: string): string {
	const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
	return match?.[1] ?? "";
}

function xmlText(block: string): string {
	const parts: string[] = [];
	const re = /<t\b[^>]*\/>|<t\b[^>]*>([\s\S]*?)<\/t>/g;
	for (const match of block.matchAll(re)) {
		parts.push(decodeXml(match[1] ?? ""));
	}
	return parts.join("");
}

function parseSharedStrings(xml: string): string[] {
	const out: string[] = [];
	const re = /<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g;
	for (const match of xml.matchAll(re)) {
		out.push(xmlText(match[1] ?? ""));
	}
	return out;
}

function parseCellStyles(xml: string): CellStyleInfo[] {
	if (!xml) return [];
	const customFormats = new Map<number, string>();
	for (const match of xml.matchAll(/<numFmt\b[^>]*>/g)) {
		const tag = match[0];
		const id = Number.parseInt(xmlAttr(tag, "numFmtId"), 10);
		const code = decodeXml(xmlAttr(tag, "formatCode"));
		if (Number.isFinite(id)) customFormats.set(id, code);
	}
	const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? "";
	const builtinDateIds = new Set([
		14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55,
		56, 57, 58,
	]);
	const out: CellStyleInfo[] = [];
	for (const match of cellXfs.matchAll(/<xf\b[^>]*>/g)) {
		const tag = match[0];
		const id = Number.parseInt(xmlAttr(tag, "numFmtId") || "0", 10);
		const code = customFormats.get(id) ?? "";
		const cleaned = code.replace(/\[[^\]]*\]/g, "").replace(/"[^"]*"/g, "");
		const date = builtinDateIds.has(id) || /[ymd]/i.test(cleaned);
		const time = [18, 19, 20, 21, 22, 45, 46, 47].includes(id) || /[hs]/i.test(cleaned);
		out.push({ date, time });
	}
	return out;
}

function formatExcelDate(serial: number, withTime: boolean): string {
	if (!Number.isFinite(serial)) return "";
	const date = new Date(Math.round((serial - 25569) * 86_400_000));
	if (Number.isNaN(date.getTime())) return String(serial);
	const pad = (value: number) => String(value).padStart(2, "0");
	const day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
	if (!withTime) return day;
	return `${day} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

function columnIndex(ref: string): number {
	let index = 0;
	for (const ch of ref) index = index * 26 + (ch.charCodeAt(0) - 64);
	return index - 1;
}

function parseWorksheet(xml: string, sharedStrings: string[], styles: CellStyleInfo[]): string[][] {
	const rows: string[][] = [];
	const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
	for (const rowMatch of xml.matchAll(rowRe)) {
		const cells: string[] = [];
		let nextColumn = 0;
		const rowXml = rowMatch[1] ?? "";
		const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
		for (const cellMatch of rowXml.matchAll(cellRe)) {
			const attrs = cellMatch[1] ?? "";
			const body = cellMatch[2] ?? "";
			const ref = xmlAttr(attrs, "r");
			const column = ref ? columnIndex(ref.replace(/\d+$/, "")) : nextColumn;
			nextColumn = column + 1;
			const type = xmlAttr(attrs, "t");
			const styleIndex = Number.parseInt(xmlAttr(attrs, "s") || "-1", 10);
			let value = "";
			if (type === "inlineStr") {
				const inline = /<is\b[^>]*>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? "";
				value = xmlText(inline);
			} else {
				const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "";
				if (type === "s") {
					const index = Number.parseInt(raw.trim(), 10);
					value = Number.isFinite(index) ? (sharedStrings[index] ?? "") : "";
				} else if (type === "b") {
					value = raw.trim() === "1" ? "TRUE" : raw.trim() === "0" ? "FALSE" : "";
				} else if (type === "str" || type === "e") {
					value = decodeXml(raw);
				} else if (raw !== "") {
					const info = styles[styleIndex];
					const numeric = Number(raw);
					value = info?.date && Number.isFinite(numeric) ? formatExcelDate(numeric, info.time) : decodeXml(raw);
				}
			}
			cells[column] = value;
		}
		for (let i = 0; i < cells.length; i += 1) {
			if (cells[i] === undefined) cells[i] = "";
		}
		rows.push(cells);
	}
	return rows;
}

async function readZipText(zip: JSZip, path: string): Promise<string> {
	const entry = zip.file(path);
	return entry ? entry.async("string") : "";
}

async function workbookToMarkdown(buffer: Buffer): Promise<string> {
	let zip: JSZip;
	try {
		zip = await JSZip.loadAsync(buffer);
	} catch {
		return "";
	}
	const workbookXml = await readZipText(zip, "xl/workbook.xml");
	if (!workbookXml) return "";
	const relsXml = await readZipText(zip, "xl/_rels/workbook.xml.rels");
	const rels = new Map<string, string>();
	for (const match of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
		const tag = match[0];
		const id = xmlAttr(tag, "Id");
		const target = xmlAttr(tag, "Target");
		if (id && target) rels.set(id, target);
	}
	const sharedStrings = parseSharedStrings(await readZipText(zip, "xl/sharedStrings.xml"));
	const styles = parseCellStyles(await readZipText(zip, "xl/styles.xml"));
	const sheets: Array<{ name: string; path: string }> = [];
	for (const match of workbookXml.matchAll(/<sheet\b[^>]*>/g)) {
		const tag = match[0];
		const name = decodeXml(xmlAttr(tag, "name")) || `Sheet${sheets.length + 1}`;
		let target = rels.get(xmlAttr(tag, "r:id")) ?? "";
		target = target.replace(/^\/+/, "");
		if (target && !target.startsWith("xl/")) target = `xl/${target}`;
		sheets.push({ name, path: target });
	}
	if (sheets.length === 0) {
		const worksheetPaths = Object.keys(zip.files)
			.filter((path) => /^xl\/worksheets\/sheet\d+\.xml$/.test(path))
			.sort();
		for (const path of worksheetPaths) {
			const name =
				path
					.split("/")
					.pop()
					?.replace(/\.xml$/, "") ?? "Sheet";
			sheets.push({ name, path });
		}
	}
	const sections: string[] = [];
	for (const sheet of sheets) {
		const xml = sheet.path ? await readZipText(zip, sheet.path) : "";
		if (!xml) continue;
		const rows = parseWorksheet(xml, sharedStrings, styles)
			.map((row) => {
				let last = row.length - 1;
				while (last >= 0 && !row[last]?.trim()) last -= 1;
				return last >= 0 ? row.slice(0, last + 1) : [];
			})
			.filter((row) => row.some((cell) => cell.trim()));
		if (rows.length === 0) continue;
		const width = Math.max(...rows.map((row) => row.length));
		const escapeCell = (cell: string) => cell.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
		const line = (row: string[]) =>
			`| ${Array.from({ length: width }, (_, index) => escapeCell(row[index] ?? "")).join(" | ")} |`;
		const lines = [
			`## ${sheet.name}`,
			"",
			line(rows[0] ?? []),
			`| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
			...rows.slice(1).map(line),
		];
		sections.push(lines.join("\n"));
	}
	return sections.join("\n\n");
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
			const hash = createHash("sha1").update(file.id).digest("hex").slice(0, 10);
			const out = join(docsDir, `${safeName(file.title, "doc")}-${hash}.md`);
			if (file.mtime && state.files[file.id] === file.mtime) {
				if (!outputNeedsRepair(out, file.type)) {
					skipped += 1;
					continue;
				}
			}
			let body = "";
			try {
				body = await exportText(ctx, file.id, file.type);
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
