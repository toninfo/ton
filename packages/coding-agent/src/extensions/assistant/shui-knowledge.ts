/**
 * Shui's read-only access to ton's personal knowledge base (notes, docs, WeChat/mail archives,
 * long-term memory and session summaries). Main chat and maintenance get the same lookup tools;
 * Support MCP does not.
 */

import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { createKbService } from "../kb/service.ts";

export function createShuiKnowledgeTools(agentDir: string, cwd?: string): ToolDefinition[] {
	const service = () => createKbService(agentDir, { cwd });
	const searchTool = defineTool({
		name: "shui_knowledge_search",
		label: "搜索 ton 知识库",
		description:
			"只读搜索 ton 个人知识库：笔记、文档、微信/邮件归档、长期记忆和其它编程 Agent 的会话摘要。遇到人物（如家人、同事）、项目、公司、历史决定或不熟悉的背景时先用它查，再用 shui_knowledge_read 读全文；不要直接说不知道。",
		parameters: Type.Object({
			query: Type.String({ description: "要查的关键词、人物名或问题" }),
			limit: Type.Optional(Type.Number({ description: "最多返回几条（默认 6，最大 20）" })),
		}),
		execute: async (_toolCallId, params) => {
			const query = typeof params.query === "string" ? params.query.trim().slice(0, 300) : "";
			if (!query) {
				return { content: [{ type: "text" as const, text: "query 不能为空。" }], details: {} };
			}
			const limit = Math.max(1, Math.min(20, Math.round(Number(params.limit) || 6)));
			try {
				const hits = await service().search(query, limit);
				if (hits.length === 0) {
					return { content: [{ type: "text" as const, text: `知识库无命中：${query}` }], details: {} };
				}
				const text = hits
					.map(
						(hit, index) =>
							`${index + 1}. [${hit.rootId}] ${hit.title}${hit.source ? ` (${hit.source})` : ""}\n   path: ${hit.path}\n   score: ${hit.score.toFixed(3)}${hit.lineStart ? `\n   lines: ${hit.lineStart}-${hit.lineEnd}` : ""}\n   ${hit.snippet}`,
					)
					.join("\n\n");
				return { content: [{ type: "text" as const, text }], details: {} };
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `知识库搜索失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {},
				};
			}
		},
	});
	const readTool = defineTool({
		name: "shui_knowledge_read",
		label: "读取 ton 知识库文件",
		description: "按 shui_knowledge_search 返回的路径读取 ton 知识库里的文件正文（只读，可指定行偏移）。",
		parameters: Type.Object({
			path: Type.String({ description: "知识库文件路径（通常来自 shui_knowledge_search 的 path）" }),
			offset: Type.Optional(Type.Number({ description: "0-based 行偏移，默认 0" })),
			limit: Type.Optional(Type.Number({ description: "最多读取行数，默认 200" })),
		}),
		execute: async (_toolCallId, params) => {
			const path = typeof params.path === "string" ? params.path.trim() : "";
			if (!path) {
				return { content: [{ type: "text" as const, text: "path 不能为空。" }], details: {} };
			}
			const offset = Math.max(0, Math.round(Number(params.offset) || 0));
			const limit = Math.max(1, Math.min(500, Math.round(Number(params.limit) || 200)));
			try {
				const result = await service().read(path, { offset, limit });
				const header = `# ${result.path} (lines ${offset}+, total ${result.totalLines}${result.truncated ? ", truncated" : ""})\n\n`;
				const content =
					result.content.length > 12000 ? `${result.content.slice(0, 12000)}\n…（已截断）` : result.content;
				return { content: [{ type: "text" as const, text: header + content }], details: {} };
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `知识库读取失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {},
				};
			}
		},
	});
	return [searchTool, readTool];
}
