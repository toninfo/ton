/**
 * Notion 采集器：Integration Token → 页面 Markdown → <归档根>/notion。
 * Token：collectors.json notion.token / notion.tokenEnv / TON_NOTION_TOKEN。
 *
 * 调用量控制：列表翻页默认最多 20 页 / 2000 条；单次同步默认最多 500 次
 * HTTP 调用（列表 + markdown 导出）。超限即停止并在 note 中说明。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { request } from "undici";
import { expandTildePath } from "../../../config.ts";
import { loadCollectorsConfig } from "./collectors-config.ts";
import { ensureArchiveLayout } from "./layout.ts";

const API = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
const DEFAULT_MAX_LIST_PAGES = 20;
const DEFAULT_MAX_LIST_ITEMS = 2_000;
const DEFAULT_MAX_API_CALLS = 500;

export interface NotionSyncResult {
	archiveRoot: string;
	notionDir: string;
	written: number;
	skipped: number;
	/** 本次同步实际发出的 Notion HTTP 请求数 */
	apiCalls: number;
	/** 列表翻页达到页数/条目上限，仅收集了部分页面 */
	listCapped: boolean;
	/** 调用预算耗尽，提前停止 */
	budgetExceeded: boolean;
	note: string;
}

export interface NotionHttpInit {
	method: "GET" | "POST";
	headers: Record<string, string>;
	body?: string;
}

export interface NotionHttpResponse {
	statusCode: number;
	body: { text(): Promise<string> };
}

export type NotionHttpRequest = (url: string, init: NotionHttpInit) => Promise<NotionHttpResponse>;

export interface NotionSyncOptions {
	/** 列表最多翻多少页；默认 20（每页 100 条） */
	maxListPages?: number;
	/** 列表最多收集多少条 page 结果；默认 2000 */
	maxListItems?: number;
	/** 单次同步最多发出的 Notion 请求数（列表 + markdown）；默认 500 */
	maxApiCalls?: number;
	/** 测试注入点；默认走 undici */
	request?: NotionHttpRequest;
}

class NotionApiBudgetError extends Error {
	readonly limit: number;

	constructor(limit: number) {
		super(`Notion API 调用达到单次同步上限（${limit} 次）`);
		this.name = "NotionApiBudgetError";
		this.limit = limit;
	}
}

interface NotionClient {
	request: NotionHttpRequest;
	used: number;
	limit: number;
}

function positiveInt(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function safeName(title: string, fallback: string): string {
	const s = (title || fallback)
		.replace(/[\\/:*?"<>|\n\r\t]+/g, "_")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
	return s || fallback;
}

function resolveToken(agentDir: string): string {
	const cfg = loadCollectorsConfig(agentDir).notion || {};
	const envName = cfg.tokenEnv?.trim() || "TON_NOTION_TOKEN";
	const fromEnv = process.env[envName]?.trim();
	if (fromEnv) return fromEnv;
	if (cfg.token?.trim()) return cfg.token.trim();
	if (cfg.tokenFile?.trim()) {
		try {
			return readFileSync(resolve(expandTildePath(cfg.tokenFile.trim())), "utf8").trim();
		} catch {
			return "";
		}
	}
	return "";
}

async function notionRequest(
	client: NotionClient,
	token: string,
	method: "GET" | "POST",
	path: string,
	body?: unknown,
): Promise<unknown> {
	if (client.used >= client.limit) throw new NotionApiBudgetError(client.limit);
	client.used += 1;
	const res = await client.request(`${API}${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			"Notion-Version": NOTION_VERSION,
			"Content-Type": "application/json",
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.body.text();
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`Notion 非 JSON HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
	}
	if (res.statusCode >= 400) {
		const msg =
			typeof json === "object" && json && "message" in json
				? String((json as { message: unknown }).message)
				: text.slice(0, 200);
		throw new Error(`Notion HTTP ${res.statusCode}: ${msg}`);
	}
	return json;
}

function pageTitle(page: Record<string, unknown>): string {
	const props = (page.properties || {}) as Record<string, unknown>;
	for (const value of Object.values(props)) {
		if (!value || typeof value !== "object") continue;
		const v = value as { type?: string; title?: Array<{ plain_text?: string }> };
		if (v.type !== "title") continue;
		const t = (v.title || [])
			.map((p) => p.plain_text || "")
			.join("")
			.trim();
		if (t) return t;
	}
	return String(page.id || "untitled");
}

interface SyncState {
	pages: Record<string, string>;
}

function loadState(dir: string): SyncState {
	const file = join(dir, ".sync_state.json");
	if (!existsSync(file)) return { pages: {} };
	try {
		return JSON.parse(readFileSync(file, "utf8")) as SyncState;
	} catch {
		return { pages: {} };
	}
}

function saveState(dir: string, state: SyncState): void {
	writeFileSync(join(dir, ".sync_state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export async function syncNotionArchive(
	agentDir: string,
	rawRoot?: string,
	options: NotionSyncOptions = {},
): Promise<NotionSyncResult> {
	const layout = ensureArchiveLayout(agentDir, rawRoot);
	const notionDir = layout.slots.notion;
	mkdirSync(notionDir, { recursive: true });
	const token = resolveToken(agentDir);
	const cfg = loadCollectorsConfig(agentDir).notion || {};
	if (!token) {
		return {
			archiveRoot: layout.root,
			notionDir,
			written: 0,
			skipped: 0,
			apiCalls: 0,
			listCapped: false,
			budgetExceeded: false,
			note: "Notion 未配置。设置 TON_NOTION_TOKEN 或 collectors.json notion.token。",
		};
	}

	const maxPages = cfg.maxPages && cfg.maxPages > 0 ? cfg.maxPages : 200;
	const maxListPages = positiveInt(options.maxListPages ?? cfg.maxListPages, DEFAULT_MAX_LIST_PAGES);
	const maxListItems = positiveInt(options.maxListItems ?? cfg.maxListItems, DEFAULT_MAX_LIST_ITEMS);
	const client: NotionClient = {
		request: options.request ?? ((url, init) => request(url, init)),
		used: 0,
		limit: positiveInt(options.maxApiCalls ?? cfg.maxApiCalls, DEFAULT_MAX_API_CALLS),
	};
	const pages: Record<string, unknown>[] = [];
	let cursor: string | undefined;
	let listPages = 0;
	let listCapped = false;
	let budgetExceeded = false;
	while (true) {
		// 页数、条目、输出条数任一达到上限都不再发下一次列表请求。
		if (listPages >= maxListPages || pages.length >= maxListItems || pages.length >= maxPages) {
			listCapped = true;
			break;
		}
		const body: Record<string, unknown> = {
			page_size: 100,
			filter: { property: "object", value: "page" },
		};
		if (cursor) body.start_cursor = cursor;
		let data: { results?: Record<string, unknown>[]; has_more?: boolean; next_cursor?: string };
		try {
			data = (await notionRequest(client, token, "POST", "/search", body)) as typeof data;
		} catch (err) {
			if (!(err instanceof NotionApiBudgetError)) throw err;
			budgetExceeded = true;
			break;
		}
		listPages += 1;
		for (const row of data.results || []) {
			if (row.object !== "page") continue;
			if (pages.length >= maxListItems) {
				listCapped = true;
				break;
			}
			pages.push(row);
		}
		cursor = data.has_more ? data.next_cursor : undefined;
		if (!cursor) break;
	}

	const allow = new Set((cfg.pageIds || []).map((id) => id.replace(/-/g, "")));
	const filtered = allow.size
		? pages.filter((p) => allow.has(String(p.id || "").replace(/-/g, "")))
		: pages.slice(0, maxPages);

	const state = loadState(notionDir);
	let written = 0;
	let skipped = 0;
	for (const page of filtered) {
		const id = String(page.id || "");
		const edited = String(page.last_edited_time || "");
		if (edited && state.pages[id] === edited) {
			skipped += 1;
			continue;
		}
		let markdown = "";
		try {
			const mdBody = (await notionRequest(client, token, "GET", `/pages/${id}/markdown`)) as {
				markdown?: string;
				content?: string;
			};
			markdown = String(mdBody.markdown || mdBody.content || "");
		} catch (err) {
			if (err instanceof NotionApiBudgetError) {
				budgetExceeded = true;
				break;
			}
			markdown = `# ${pageTitle(page)}\n\n(无法导出 markdown，仅标题)\n`;
		}
		const title = pageTitle(page);
		const hash = createHash("sha1").update(id).digest("hex").slice(0, 10);
		const file = join(notionDir, `${safeName(title, "page")}-${hash}.md`);
		const doc = [
			"---",
			`title: ${JSON.stringify(title)}`,
			`notion_id: ${JSON.stringify(id)}`,
			`last_edited_time: ${JSON.stringify(edited)}`,
			"---",
			"",
			markdown.trim() || `(空页面) ${title}`,
			"",
		].join("\n");
		writeFileSync(file, doc, "utf8");
		state.pages[id] = edited || new Date().toISOString();
		written += 1;
	}
	saveState(notionDir, state);

	const noteParts = [
		written > 0 ? `Notion 已写入 ${written} 页（跳过 ${skipped}）` : `Notion 无更新（跳过 ${skipped}）`,
	];
	if (listCapped) noteParts.push(`已达分页上限，仅处理前 ${pages.length} 条`);
	if (budgetExceeded) noteParts.push(`调用预算已用完（${client.used}/${client.limit}），提前停止`);

	return {
		archiveRoot: layout.root,
		notionDir,
		written,
		skipped,
		apiCalls: client.used,
		listCapped,
		budgetExceeded,
		note: noteParts.join("；"),
	};
}
