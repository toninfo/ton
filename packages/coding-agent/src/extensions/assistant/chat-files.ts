/** Local storage for user-uploaded chat attachments (images and files). */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import { isRecord, str } from "./util.ts";

export const CHAT_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const CHAT_ATTACHMENT_MAX_COUNT = 8;

export type ChatAttachmentKind = "image" | "file";

export interface ChatAttachment {
	id: string;
	name: string;
	mime: string;
	size: number;
	kind: ChatAttachmentKind;
}

interface StoredChatAttachment extends ChatAttachment {
	deviceId: string;
	createdAt: string;
}

const ATTACHMENT_ID_RE = /^att-[a-f0-9]{16}$/;

function uploadsDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-files");
}

function attachmentDir(agentDir: string, id: string): string | undefined {
	return ATTACHMENT_ID_RE.test(id) ? join(uploadsDir(agentDir), id) : undefined;
}

/** Absolute path of the stored bytes; the caller must verify the file exists. */
export function chatAttachmentFilePath(agentDir: string, id: string): string | undefined {
	const dir = attachmentDir(agentDir, id);
	return dir ? join(dir, "file") : undefined;
}

export function sanitizeAttachmentName(raw: string): string {
	const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
	const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
	return [...(clean || "file")].slice(0, 120).join("");
}

function extensionOf(name: string): string {
	const index = name.lastIndexOf(".");
	return index >= 0 ? name.slice(index + 1).toLowerCase() : "";
}

function kindOf(mime: string, name: string): ChatAttachmentKind {
	const lower = mime.toLowerCase();
	if (lower.startsWith("image/") && lower !== "image/svg+xml") return "image";
	if (/^(png|jpe?g|gif|webp|heic|heif|bmp|avif)$/i.test(extensionOf(name))) return "image";
	return "file";
}

function normalizeMime(raw: string, name: string): string {
	const value = raw.trim().toLowerCase().slice(0, 100);
	if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(value)) return value;
	switch (extensionOf(name)) {
		case "png":
			return "image/png";
		case "jpg":
		case "jpeg":
			return "image/jpeg";
		case "gif":
			return "image/gif";
		case "webp":
			return "image/webp";
		case "heic":
			return "image/heic";
		case "pdf":
			return "application/pdf";
		case "txt":
		case "md":
		case "log":
			return "text/plain";
		default:
			return "application/octet-stream";
	}
}

export function parseChatAttachments(raw: unknown): ChatAttachment[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: ChatAttachment[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const id = str(entry.id);
		if (!ATTACHMENT_ID_RE.test(id)) continue;
		const name = sanitizeAttachmentName(str(entry.name));
		const mime = normalizeMime(str(entry.mime), name);
		const sizeRaw = Number(entry.size);
		const size = Number.isFinite(sizeRaw) && sizeRaw >= 0 ? Math.floor(sizeRaw) : 0;
		const kind = kindOf(mime, name);
		out.push({ id, name, mime, size, kind });
		if (out.length >= CHAT_ATTACHMENT_MAX_COUNT) break;
	}
	return out.length > 0 ? out : undefined;
}

/** Decode base64 payloads (plain base64 or a `data:` URL) from the CLI / desktop upload path. */
export function decodeChatAttachmentBase64(raw: string): Buffer {
	const text = raw.trim();
	const payload = text.startsWith("data:") ? text.slice(text.indexOf(",") + 1) : text;
	const clean = payload.replace(/\s+/g, "");
	if (!clean) throw new Error("文件为空");
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw new Error("文件内容格式不正确");
	const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
	const bytes = (clean.length * 3) / 4 - padding;
	if (bytes > CHAT_ATTACHMENT_MAX_BYTES) throw new Error("文件太大");
	return Buffer.from(clean, "base64");
}

export function saveChatAttachment(
	agentDir: string,
	input: { name: string; mime: string; data: Buffer; deviceId?: string },
): ChatAttachment {
	if (input.data.length > CHAT_ATTACHMENT_MAX_BYTES) throw new Error("文件太大");
	const id = `att-${randomBytes(8).toString("hex")}`;
	const name = sanitizeAttachmentName(input.name);
	const mime = normalizeMime(input.mime, name);
	const kind = kindOf(mime, name);
	const dir = attachmentDir(agentDir, id);
	if (!dir) throw new Error("附件 id 无效");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, "file"), input.data, { mode: 0o600 });
	const meta: StoredChatAttachment = {
		id,
		name,
		mime,
		size: input.data.length,
		kind,
		deviceId: input.deviceId ?? "",
		createdAt: new Date().toISOString(),
	};
	atomicWriteFile(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
	return { id, name, mime, size: meta.size, kind };
}

export function loadChatAttachment(
	agentDir: string,
	id: string,
	_options: { deviceId?: string } = {},
): ChatAttachment | undefined {
	const dir = attachmentDir(agentDir, id);
	if (!dir) return undefined;
	const metaPath = join(dir, "meta.json");
	if (!existsSync(metaPath)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
		if (!isRecord(raw)) return undefined;
		// Attachments belong to the owner's conversation, not one device: shared history and
		// re-pairing must keep resolving files uploaded from another paired device.
		const name = sanitizeAttachmentName(str(raw.name));
		const mime = normalizeMime(str(raw.mime), name);
		const sizeRaw = Number(raw.size);
		const size = Number.isFinite(sizeRaw) && sizeRaw >= 0 ? Math.floor(sizeRaw) : 0;
		return { id, name, mime, size, kind: kindOf(mime, name) };
	} catch {
		return undefined;
	}
}

export function openChatAttachment(
	agentDir: string,
	id: string,
	options: { deviceId?: string } = {},
): { attachment: ChatAttachment; filePath: string } | undefined {
	const attachment = loadChatAttachment(agentDir, id, options);
	const filePath = chatAttachmentFilePath(agentDir, id);
	if (!attachment || !filePath || !existsSync(filePath)) return undefined;
	return { attachment, filePath };
}
