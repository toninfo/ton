/**
 * YAML frontmatter 读写。格式与 spc 的记忆文件兼容：`---` 包裹的 YAML + markdown 正文。
 * 解析容忍 CRLF 与缺失 frontmatter；序列化固定 LF。
 */

import { parse, stringify } from "yaml";

export interface FrontmatterDocument {
	data: Record<string, unknown>;
	body: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseFrontmatter(text: string): FrontmatterDocument {
	const normalized = text.replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) return { data: {}, body: normalized };
	const end = normalized.indexOf("\n---", 4);
	if (end === -1) return { data: {}, body: normalized };
	const head = normalized.slice(4, end);
	const rest = normalized.slice(end + 4);
	const body = rest.startsWith("\n") ? rest.slice(1) : rest;
	let data: unknown = null;
	try {
		data = parse(head);
	} catch {
		data = null;
	}
	return { data: isObject(data) ? data : {}, body: body.replace(/^\n+/, "") };
}

export function serializeFrontmatter(data: Record<string, unknown>, body: string): string {
	const head = stringify(data, { lineWidth: 0 }).trimEnd();
	const text = body.trim();
	return `---\n${head}\n---\n\n${text}${text ? "\n" : ""}`;
}
