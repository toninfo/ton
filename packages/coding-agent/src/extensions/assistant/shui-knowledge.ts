/**
 * Shui's read-only access to ton's personal knowledge base (notes, docs, WeChat/mail archives,
 * long-term memory and session summaries). Main chat and maintenance get the same lookup tools;
 * Support MCP does not.
 */

import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { createKbService } from "../kb/service.ts";
import type { KbRoot, KbSearchHit } from "../kb/types.ts";
import { loadPeopleAliases, peopleAliasesHint, resolveColleagueAliases } from "../people-aliases.ts";

type KnowledgeSource = "all" | "knowledge" | "wechat" | "mail" | "memory";

function rootSource(root: KbRoot | undefined): Exclude<KnowledgeSource, "all"> {
	if (!root) return "knowledge";
	const text = `${root.id} ${root.path}`.toLowerCase();
	if (root.type === "wechat" || text.includes("wechat")) return "wechat";
	if (root.type === "email" || text.includes("email") || text.includes("mail")) return "mail";
	if (text.includes("agents") || text.includes("memory")) return "memory";
	return "knowledge";
}

function filterHitsBySource(hits: KbSearchHit[], roots: KbRoot[], source: KnowledgeSource): KbSearchHit[] {
	if (source === "all") return hits;
	const wanted = new Set(roots.filter((root) => rootSource(root) === source).map((root) => root.id));
	return hits.filter((hit) => wanted.has(hit.rootId));
}

export function createShuiKnowledgeTools(agentDir: string, cwd?: string): ToolDefinition[] {
	const service = () => createKbService(agentDir, { cwd });
	const searchTool = defineTool({
		name: "shui_knowledge_search",
		label: "搜索 ton 知识库",
		description:
			"只读搜索 ton 个人知识库：笔记、文档、微信/邮件归档、长期记忆和其它编程 Agent 的会话摘要。遇到人物（如家人、同事）、项目、公司、历史决定或不熟悉的背景时先用它查，再用 shui_knowledge_read 读全文；不要直接说不知道。可按 source 缩小到 knowledge/wechat/mail/memory。",
		parameters: Type.Object({
			query: Type.String({ description: "要查的关键词、人物名或问题" }),
			limit: Type.Optional(Type.Number({ description: "最多返回几条（默认 6，最大 20）" })),
			source: Type.Optional(Type.String({ description: "all | knowledge | wechat | mail | memory；默认 all" })),
		}),
		execute: async (_toolCallId, params) => {
			const query = typeof params.query === "string" ? params.query.trim().slice(0, 300) : "";
			if (!query) {
				return { content: [{ type: "text" as const, text: "query 不能为空。" }], details: {} };
			}
			const limit = Math.max(1, Math.min(20, Math.round(Number(params.limit) || 6)));
			const sourceRaw = typeof params.source === "string" ? params.source.trim().toLowerCase() : "all";
			const source: KnowledgeSource =
				sourceRaw === "knowledge" || sourceRaw === "wechat" || sourceRaw === "mail" || sourceRaw === "memory"
					? sourceRaw
					: "all";
			try {
				const kb = service();
				const roots = kb.listRoots();
				const raw = await kb.search(query, source === "all" ? limit : Math.min(50, limit * 4));
				const hits = filterHitsBySource(raw, roots, source).slice(0, limit);
				if (hits.length === 0) {
					return {
						content: [
							{
								type: "text" as const,
								text: `知识库无命中${source === "all" ? "" : `（来源 ${source}）`}：${query}`,
							},
						],
						details: {},
					};
				}
				const text = hits
					.map(
						(hit, index) =>
							`${index + 1}. [${hit.rootId}] ${hit.title}${hit.source ? ` (${hit.source})` : ""}\n   path: ${hit.path}\n   score: ${hit.score.toFixed(3)}${hit.lineStart ? `\n   lines: ${hit.lineStart}-${hit.lineEnd}` : ""}\n   ${hit.snippet.slice(0, 700)}`,
					)
					.join("\n\n")
					.slice(0, 6000);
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
					result.content.length > 8000 ? `${result.content.slice(0, 8000)}\n…（已截断）` : result.content;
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
	const colleagueTool = defineTool({
		name: "shui_resolve_colleague",
		label: "查同事称呼",
		description:
			"按本地同事别名表精确解析惯用叫法/英文名/昵称，返回正式称呼；有歧义时列出全部候选。查人、发消息、记录待办前不确定称呼时使用。",
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "单个名字或叫法" })),
			names: Type.Optional(Type.Array(Type.String({ description: "多个名字或叫法" }))),
		}),
		execute: async (_toolCallId, params) => {
			const queries = [
				...(typeof params.name === "string" && params.name.trim() ? [params.name.trim()] : []),
				...(Array.isArray(params.names)
					? params.names.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
					: []),
			];
			if (queries.length === 0) {
				return { content: [{ type: "text" as const, text: "请提供 name 或 names。" }], details: {} };
			}
			const loaded = loadPeopleAliases(agentDir, cwd ?? agentDir);
			const matches = resolveColleagueAliases(loaded.entries, queries);
			const hint = peopleAliasesHint(loaded);
			const text = [
				...(hint ? [hint] : []),
				...matches.map((match) => {
					if (match.matches.length === 0) return `- ${match.query}：未找到`;
					const details = match.details
						.map(
							(detail) =>
								`${detail.canonical}（称呼 ${detail.preferred}${detail.team ? `，${detail.team}` : ""}${detail.note ? `，${detail.note}` : ""}）`,
						)
						.join("；");
					return `- ${match.query}：${details}${match.ambiguous ? "（有重名，需确认）" : ""}`;
				}),
			].join("\n");
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	});
	return [searchTool, readTool, colleagueTool];
}
