/**
 * 腾讯文档采集器：OAuth 三元组 → 纯文本导出 → <归档根>/tencent-docs。
 * 凭证：collectors.json tencent-docs.* 或 TON_TENCENT_DOCS_* 环境变量。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { request } from "undici";
import { expandTildePath } from "../../../config.ts";
import { loadCollectorsConfig } from "./collectors-config.ts";
import { ensureArchiveLayout } from "./layout.ts";

const API = "https://docs.qq.com/openapi";

export interface TencentDocsSyncResult {
	archiveRoot: string;
	docsDir: string;
	written: number;
	skipped: number;
	note: string;
}

interface Auth {
	clientId: string;
	openId: string;
	accessToken: string;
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

async function apiGet(auth: Auth, path: string, query?: Record<string, string>): Promise<unknown> {
	const url = new URL(`${API}${path}`);
	if (query) {
		for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
	}
	const res = await request(url, {
		method: "GET",
		headers: {
			"Access-Token": auth.accessToken,
			"Client-Id": auth.clientId,
			"Open-Id": auth.openId,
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

async function apiPost(auth: Auth, path: string, body: unknown): Promise<unknown> {
	const res = await request(`${API}${path}`, {
		method: "POST",
		headers: {
			"Access-Token": auth.accessToken,
			"Client-Id": auth.clientId,
			"Open-Id": auth.openId,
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
async function asyncExportText(auth: Auth, fileId: string): Promise<string> {
	const encoded = encodeURIComponent(fileId);
	const created = (await apiPost(auth, `/drive/v2/files/${encoded}/async-export`, { exportType: "text" })) as {
		operationID?: string;
	};
	const operation = created?.operationID;
	if (!operation) return "";
	for (let attempt = 0; attempt < 40; attempt++) {
		const progress = (await apiGet(auth, `/drive/v2/files/${encoded}/export-progress`, {
			operationID: operation,
		})) as { progress?: number; url?: string };
		const url = typeof progress?.url === "string" ? progress.url : "";
		if ((progress?.progress ?? 0) >= 100 && url) {
			const res = await request(url, { method: "GET" });
			const buffer = Buffer.from(await res.body.arrayBuffer());
			return decodeExportBuffer(buffer);
		}
		if ((progress?.progress ?? 0) < 0) return "";
		await new Promise((resolve) => setTimeout(resolve, 800));
	}
	return "";
}

interface ListedFile {
	id: string;
	title: string;
	type: string;
	mtime: string;
}

async function listFolder(auth: Auth, folderId: string): Promise<ListedFile[]> {
	const out: ListedFile[] = [];
	let start = 0;
	for (let page = 0; page < 40; page++) {
		const fid = (folderId || "").trim();
		const path = !fid || fid === "/" ? "/drive/v2/folders/" : `/drive/v2/folders/${encodeURIComponent(fid)}`;
		const data = (await apiGet(auth, path, {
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

async function exportText(auth: Auth, fileId: string): Promise<string> {
	try {
		const data = await apiGet(auth, `/document/v3/files/${encodeURIComponent(fileId)}/export`, {
			exportType: "text",
		});
		const parsed = textOf(data);
		if (parsed) return parsed;
	} catch {
		// 退回异步导出
	}
	return asyncExportText(auth, fileId);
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
}

function loadState(dir: string): SyncState {
	const file = join(dir, ".sync_state.json");
	if (!existsSync(file)) return { files: {} };
	try {
		return JSON.parse(readFileSync(file, "utf8")) as SyncState;
	} catch {
		return { files: {} };
	}
}

function saveState(dir: string, state: SyncState): void {
	writeFileSync(join(dir, ".sync_state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export async function syncTencentDocsArchive(agentDir: string, rawRoot?: string): Promise<TencentDocsSyncResult> {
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
			note: "腾讯文档未配置。需要 clientId / openId / accessToken（或 TON_TENCENT_DOCS_*）。",
		};
	}

	const cfg = loadCollectorsConfig(agentDir)["tencent-docs"] || {};
	const folders = cfg.folderIds?.length ? cfg.folderIds : ["/"];
	const listed: ListedFile[] = [];
	for (const folder of folders) {
		listed.push(...(await listFolder(auth, folder)));
	}
	for (const fileId of cfg.fileIds || []) {
		listed.push({ id: fileId, title: fileId, type: "doc", mtime: "" });
	}

	const state = loadState(docsDir);
	let written = 0;
	let skipped = 0;
	for (const file of listed) {
		if (!file.id) continue;
		if (file.type && !["doc", "document", "smartsheet", "sheet", ""].includes(file.type)) {
			skipped += 1;
			continue;
		}
		if (file.mtime && state.files[file.id] === file.mtime) {
			skipped += 1;
			continue;
		}
		let body = "";
		try {
			body = await exportText(auth, file.id);
		} catch {
			skipped += 1;
			continue;
		}
		if (!body.trim()) {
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
		state.files[file.id] = file.mtime || new Date().toISOString();
		written += 1;
	}
	saveState(docsDir, state);

	return {
		archiveRoot: layout.root,
		docsDir,
		written,
		skipped,
		note: written > 0 ? `腾讯文档已写入 ${written} 篇（跳过 ${skipped}）` : `腾讯文档无更新（跳过 ${skipped}）`,
	};
}
