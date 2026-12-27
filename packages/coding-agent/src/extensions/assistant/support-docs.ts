/**
 * Read-only lookup for Shui Support MCP: searches only the explicit public docs directory
 * (`assistant/support-public/`). No private files, symlinks, or other runtime state are reachable.
 */

import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { getAssistantDir } from "./paths.ts";

const MAX_FILES = 100;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_SNIPPET = 1200;

export function supportPublicDocsDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "support-public");
}

function collectDocs(root: string, current = root, depth = 0, found: string[] = []): string[] {
	if (depth > 2 || found.length >= MAX_FILES) return found;
	let entries: Dirent[];
	try {
		entries = readdirSync(current, { withFileTypes: true });
	} catch {
		return found;
	}
	for (const entry of entries) {
		if (found.length >= MAX_FILES) break;
		if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
		const path = join(current, entry.name);
		if (entry.isDirectory()) {
			collectDocs(root, path, depth + 1, found);
		} else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
			try {
				if (statSync(path).size <= MAX_FILE_BYTES) found.push(path);
			} catch {
				// Skip unreadable files.
			}
		}
	}
	return found;
}

function queryTerms(query: string): string[] {
	const terms = new Set<string>();
	const trimmed = query.toLowerCase().trim();
	if (trimmed) terms.add(trimmed);
	for (const token of trimmed.split(/[\s,，。；;、/]+/)) {
		if (token.length >= 2) terms.add(token);
	}
	for (const match of trimmed.matchAll(/[一-鿿]{2,}/g)) {
		const run = match[0];
		if (run.length <= 4) terms.add(run);
		for (let index = 0; index + 2 <= run.length; index += 1) terms.add(run.slice(index, index + 2));
	}
	return [...terms];
}

export interface SupportDocHit {
	path: string;
	snippet: string;
}

export function searchSupportDocs(agentDir: string, query: string, limit = 3): SupportDocHit[] {
	const root = supportPublicDocsDir(agentDir);
	if (!existsSync(root)) return [];
	const terms = queryTerms(query);
	if (terms.length === 0) return [];
	const hits: Array<SupportDocHit & { score: number }> = [];
	for (const file of collectDocs(root)) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const lower = text.toLowerCase();
		let score = 0;
		for (const term of terms) if (lower.includes(term)) score += Math.max(1, term.length);
		if (score === 0) continue;
		const lines = text.split(/\r?\n/);
		const matched: string[] = [];
		let length = 0;
		for (let index = 0; index < lines.length && length < MAX_SNIPPET; index += 1) {
			const line = lines[index]?.trim() ?? "";
			if (!line) continue;
			const lineLower = line.toLowerCase();
			if (!terms.some((term) => lineLower.includes(term))) continue;
			const block = [lines[index - 1]?.trim(), line, lines[index + 1]?.trim()].filter(Boolean).join("\n");
			if (length + block.length > MAX_SNIPPET) break;
			matched.push(block);
			length += block.length + 1;
		}
		hits.push({
			path: relative(root, file).replace(/\\/g, "/"),
			snippet: matched.join("\n---\n").slice(0, MAX_SNIPPET),
			score,
		});
	}
	hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
	return hits.slice(0, Math.max(1, Math.min(limit, 5))).map(({ path, snippet }) => ({ path, snippet }));
}

export function supportPublicDocsTool(agentDir: string): ToolDefinition {
	return defineTool({
		name: "shui_support_lookup",
		label: "查询公开资料",
		description:
			"只读搜索公开资料目录（仅 assistant/support-public/ 下的 md/txt），不访问个人数据或私有文件；找不到就直说没有资料。",
		parameters: Type.Object({
			query: Type.String({ description: "要查询的关键词或问题" }),
		}),
		execute: async (_toolCallId, params) => {
			const query = typeof params.query === "string" ? params.query.trim().slice(0, 200) : "";
			if (!query) {
				return { content: [{ type: "text" as const, text: "query 不能为空。" }], details: {} };
			}
			const hits = searchSupportDocs(agentDir, query);
			if (hits.length === 0) {
				return {
					content: [{ type: "text" as const, text: "公开资料里没有找到相关内容。" }],
					details: {},
				};
			}
			const text = hits.map((hit) => `【${hit.path}】\n${hit.snippet}`).join("\n\n");
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	});
}
