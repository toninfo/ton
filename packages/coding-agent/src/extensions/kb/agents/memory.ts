import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { deleteIfExists, isPathInside, writeIfChanged } from "./io.ts";
import { redactSecrets } from "./redact.ts";
import type { AgentSourceId, AgentStateFile } from "./types.ts";

export interface MemorySource {
	/** 磁盘文件来源；与 content 二选一 */
	from?: string;
	/** 直接提供内容（例如从 sqlite 汇总出的记忆） */
	content?: string;
	/** 相对 memory/ 目录的 Markdown 路径 */
	to: string;
	/** 单文件上限，默认 512KB */
	maxBytes?: number;
}

export function safeSegment(value: string, fallback = "item"): string {
	const cleaned = value
		.replace(/[\\/]+/g, "_")
		.replace(/[\x00-\x1f\x7f]/g, "")
		.replace(/^\.+/, "")
		.trim()
		.slice(0, 120);
	return cleaned || fallback;
}

export function pathSlug(path: string): string {
	const readable = path
		.replace(/^\/+/, "")
		.replace(/[\\/:]+/g, "-")
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 50);
	const hash = createHash("sha1").update(path).digest("hex").slice(0, 6);
	return `${readable || "path"}-${hash}`;
}

const SENSITIVE_MEMORY_NAME =
	/(?:credential|credentials|password|passwd|secret|api[_-]?key|private[_-]?key|密码|凭证)/i;

export function isSensitiveMemoryFile(rel: string): boolean {
	return rel.split("/").some((segment) => SENSITIVE_MEMORY_NAME.test(segment));
}

export function memoryArchiveDir(archiveRoot: string, agent: AgentSourceId): string {
	return join(archiveRoot, agent, "memory");
}

export function summaryArchiveDir(archiveRoot: string, agent: AgentSourceId): string {
	return join(archiveRoot, agent, "sessions");
}

/**
 * 把长期记忆文件快照到归档（只复制记忆/指令文件，不复制配置里的凭证）。
 * 返回写入文件数；过期副本按 state.memoryFiles 清单清理。
 */
export function copyMemorySnapshot(
	archiveRoot: string,
	agent: AgentSourceId,
	state: AgentStateFile,
	sources: readonly MemorySource[],
): number {
	const memoryDir = memoryArchiveDir(archiveRoot, agent);
	const current: string[] = [];
	let written = 0;
	for (const source of sources) {
		const maxBytes = source.maxBytes ?? 512 * 1024;
		try {
			let raw: string;
			if (typeof source.content === "string") {
				if (source.content.length > maxBytes) continue;
				raw = source.content;
			} else {
				if (!source.from || !existsSync(source.from)) continue;
				const stat = statSync(source.from);
				if (!stat.isFile() || stat.size > maxBytes) continue;
				raw = readFileSync(source.from, "utf8");
			}
			if (raw.includes("\u0000")) continue;
			const rel = source.to
				.split("/")
				.map((segment) => safeSegment(segment))
				.filter(Boolean)
				.join("/");
			if (!rel || rel.includes("..") || isSensitiveMemoryFile(rel)) continue;
			const target = join(memoryDir, rel);
			if (!isPathInside(memoryDir, resolve(target))) continue;
			if (!current.includes(rel)) current.push(rel);
			if (writeIfChanged(target, redactSecrets(raw))) written += 1;
		} catch {
			// 单个记忆文件不可读不影响整体同步
		}
	}
	for (const rel of state.memoryFiles) {
		if (current.includes(rel)) continue;
		const target = join(memoryDir, rel);
		if (isPathInside(memoryDir, resolve(target))) deleteIfExists(target);
	}
	state.memoryFiles = current;
	return written;
}
