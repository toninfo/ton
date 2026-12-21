import { closeSync, openSync, readSync, statSync } from "node:fs";

export interface JsonlScanOptions {
	/** 单行上限；超长（多为附件/工具输出）直接跳过，避免把大对象读进内存。 */
	maxLineBytes?: number;
	/** 单次扫描最多读取的字节数；默认不限。 */
	maxBytes?: number;
	chunkBytes?: number;
}

export interface JsonlScanResult {
	/** 完整行结束处的字节偏移；下次从这里继续 */
	nextOffset: number;
	bytesRead: number;
	lines: number;
	skipped: number;
	truncated: boolean;
}

/**
 * 从 startOffset 增量扫描 JSONL，按行回调。
 * 只把完整行（以 \n 结尾）计入 nextOffset；半行留到下次文件增长后处理。
 */
export function scanJsonlFromOffset(
	path: string,
	startOffset: number,
	onLine: (line: string) => void,
	options: JsonlScanOptions = {},
): JsonlScanResult {
	const maxLineBytes = options.maxLineBytes ?? 8 * 1024 * 1024;
	const maxBytes = options.maxBytes;
	const chunkBytes = Math.max(64 * 1024, Math.min(options.chunkBytes ?? 1024 * 1024, 4 * 1024 * 1024));
	const size = statSync(path).size;
	const start = Math.max(0, Math.min(Math.floor(startOffset), size));
	const fd = openSync(path, "r");
	const buffer = Buffer.allocUnsafe(chunkBytes);
	let position = start;
	let bytesRead = 0;
	let completeOffset = start;
	let lines = 0;
	let skipped = 0;
	let truncated = false;

	// 当前未完成行：chunks 按需拼接；overLimit 后丢弃直到换行。
	let pending: Buffer[] = [];
	let pendingBytes = 0;
	let overLimit = false;

	const flushLine = (segment: Buffer): void => {
		const total = pendingBytes + segment.length;
		if (overLimit || total > maxLineBytes) {
			skipped += 1;
			pending = [];
			pendingBytes = 0;
			overLimit = false;
			return;
		}
		const line = pending.length > 0 ? Buffer.concat([...pending, segment], total) : segment;
		pending = [];
		pendingBytes = 0;
		lines += 1;
		if (line.length > 0) onLine(line.toString("utf8"));
	};

	try {
		while (position < size) {
			if (maxBytes !== undefined && bytesRead >= maxBytes) {
				truncated = true;
				break;
			}
			const want = Math.min(buffer.length, size - position);
			const n = readSync(fd, buffer, 0, want, position);
			if (n <= 0) break;
			position += n;
			bytesRead += n;
			const chunk = buffer.subarray(0, n);
			let lineStart = 0;
			for (let i = 0; i < n; i += 1) {
				if (chunk[i] !== 10) continue;
				const segment = chunk.subarray(lineStart, i);
				flushLine(segment);
				completeOffset = position - n + i + 1;
				lineStart = i + 1;
			}
			if (lineStart < n) {
				const rest = chunk.subarray(lineStart);
				if (!overLimit) {
					if (pendingBytes + rest.length > maxLineBytes) {
						overLimit = true;
						pending = [];
						pendingBytes = 0;
					} else {
						// 复制一块，避免持有整块读缓冲
						pending.push(Buffer.from(rest));
						pendingBytes += rest.length;
					}
				}
			}
		}
	} finally {
		closeSync(fd);
	}
	return { nextOffset: completeOffset, bytesRead, lines, skipped, truncated };
}
