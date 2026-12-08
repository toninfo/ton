/**
 * 文档切块：向量按块存，检索命中带字符/行坐标，可回读原文片段。
 * - 知识/普通文档：约 800 字，80 字重叠，尽量在换行处断开。
 * - 微信日志：约 600 字，按整行切（按行滑窗，不重叠）。
 */

import { createHash } from "node:crypto";

export interface TextChunk {
	seq: number;
	charStart: number;
	charEnd: number;
	lineStart: number;
	lineEnd: number;
	text: string;
}

export interface ChunkOptions {
	/** 目标块大小（字符） */
	targetChars: number;
	/** 相邻块重叠字符；按行切时忽略 */
	overlapChars: number;
	/** true = 只在行边界切，且不重叠（微信日志） */
	byLine?: boolean;
}

export const KNOWLEDGE_CHUNK: ChunkOptions = { targetChars: 800, overlapChars: 80 };
export const WECHAT_CHUNK: ChunkOptions = { targetChars: 600, overlapChars: 0, byLine: true };

export const DEFAULT_CHUNK: ChunkOptions = KNOWLEDGE_CHUNK;

/** 内容寻址：同样文本只 embed 一次。 */
export function chunkIdOf(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/** 行号（1 起）：char 之前有多少个换行。 */
function lineIndex(newlines: number[], char: number): number {
	let lo = 0;
	let hi = newlines.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (newlines[mid]! < char) lo = mid + 1;
		else hi = mid;
	}
	return lo + 1;
}

export function chunkText(body: string, options: ChunkOptions = DEFAULT_CHUNK): TextChunk[] {
	const target = Math.max(1, Math.floor(options.targetChars));
	const overlap = Math.max(0, Math.min(Math.floor(options.overlapChars), Math.floor(target / 2)));
	const newlines: number[] = [];
	for (let i = 0; i < body.length; i++) {
		if (body.charCodeAt(i) === 10) newlines.push(i);
	}

	const chunks: TextChunk[] = [];
	let seq = 0;
	let start = 0;
	while (start < body.length) {
		let end = Math.min(start + target, body.length);
		if (end < body.length) {
			const nl = body.lastIndexOf("\n", end - 1);
			if (nl > start) end = nl + 1;
		}
		const raw = body.slice(start, end);
		const lead = raw.length - raw.trimStart().length;
		const trail = raw.length - raw.trimEnd().length;
		const charStart = start + lead;
		const charEnd = end - trail;
		if (charEnd > charStart) {
			chunks.push({
				seq: seq++,
				charStart,
				charEnd,
				lineStart: lineIndex(newlines, charStart),
				lineEnd: lineIndex(newlines, charEnd - 1),
				text: body.slice(charStart, charEnd),
			});
		}
		if (end >= body.length) break;
		start = options.byLine ? end : Math.max(end - overlap, start + 1);
	}
	return chunks;
}
