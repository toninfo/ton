/**
 * MCP 工具注册表：工具名与 spc 兼容，内部转调 ton 的 kb / memory / assistant 能力。
 * 微信归档工具在阶段 4 之前统一返回 archive_unavailable。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
	answerChatQuestion,
	approvalVerdict,
	chatHistory,
	pendingChatQuestion,
	sendChatMessage,
} from "../assistant/chat.ts";
import { loadAgentsConfig } from "../kb/agents/config.ts";
import { readRecentAgentSessions } from "../kb/agents/recent.ts";
import { listAgentSources } from "../kb/agents/sources.ts";
import { AGENT_SOURCE_IDS } from "../kb/agents/types.ts";
import { loadKbConfig } from "../kb/config.ts";
import { getKbDir } from "../kb/paths.ts";
import { createKbService } from "../kb/service.ts";
import { resolveWechatArchiveRoot, WechatArchiveIndex } from "../kb/wechat/archive-index.ts";
import { loadWechatSelfIds } from "../kb/wechat/self-ids.ts";
import { createMemoryService, dueMs } from "../memory/service.ts";
import { loadPeopleAliases, peopleAliasesHint, resolveColleagueAliases } from "../people-aliases.ts";

export interface McpToolContext {
	agentDir: string;
	cwd: string;
}

export type ToolContent = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

export interface McpTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	handler: (args: Record<string, unknown>, ctx: McpToolContext) => Promise<ToolContent>;
}

const UNLIMITED = 100000;

function text(value: string, isError = false): ToolContent {
	return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

function json(value: unknown): ToolContent {
	return text(JSON.stringify(value, null, 2));
}

function str(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" ? value : undefined;
}

function num(args: Record<string, unknown>, key: string, fallback?: number): number | undefined {
	const value = args[key];
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function strArray(args: Record<string, unknown>, key: string): string[] | undefined {
	const value = args[key];
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

function bool(args: Record<string, unknown>, key: string): boolean | undefined {
	const value = args[key];
	return typeof value === "boolean" ? value : undefined;
}

function objectSchema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
	return { type: "object", properties, ...(required.length ? { required } : {}) };
}

function kb(ctx: McpToolContext) {
	return createKbService(ctx.agentDir, { cwd: ctx.cwd });
}

function memory(ctx: McpToolContext) {
	return createMemoryService(ctx.agentDir);
}

function parseTime(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const ms = new Date(value).getTime();
		return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
	}
	return undefined;
}

interface MailItem {
	id: string;
	title: string;
	author: string;
	ts: string;
	path: string;
	excerpt: string;
}

function emailRoots(agentDir: string): string[] {
	const roots = new Set<string>();
	const config = loadKbConfig(agentDir);
	for (const root of config.roots) {
		if (root.type === "email" || root.id.startsWith("archive-email")) roots.add(root.path);
	}
	const fallback = join(agentDir, "..", "Documents", "ton-archive", "email");
	if (existsSync(fallback)) roots.add(resolve(fallback));
	return [...roots];
}

function walkMarkdown(dir: string, budget: { left: number }, out: string[]): void {
	if (budget.left <= 0) return;
	let entries: string[] = [];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (budget.left <= 0) return;
		const path = join(dir, name);
		try {
			const stat = statSync(path);
			if (stat.isDirectory()) walkMarkdown(path, budget, out);
			else if (name.endsWith(".md") && stat.isFile()) {
				out.push(path);
				budget.left -= 1;
			}
		} catch {
			// 跳过不可读文件
		}
	}
}

function readMail(path: string): MailItem | undefined {
	try {
		const raw = readFileSync(path, "utf8");
		if (!raw.startsWith("---\n")) return undefined;
		const end = raw.indexOf("\n---", 4);
		if (end === -1) return undefined;
		const head = parseYaml(raw.slice(4, end)) as Record<string, unknown> | null;
		if (!head || typeof head !== "object") return undefined;
		const date = typeof head.date === "string" ? head.date : undefined;
		const ts = date ? new Date(date).getTime() : Number.NaN;
		const body = raw.slice(end + 4).replace(/^\n+/, "");
		return {
			id: typeof head.message_id === "string" ? head.message_id : path,
			title: typeof head.subject === "string" ? head.subject : path,
			author: typeof head.from === "string" ? head.from : "",
			ts: Number.isFinite(ts) ? new Date(ts).toISOString() : new Date(0).toISOString(),
			path,
			excerpt: body.replace(/\s+/g, " ").trim().slice(0, 240),
		};
	} catch {
		return undefined;
	}
}

function recentMail(agentDir: string, since: number, limit: number): { items: MailItem[]; fresh: boolean } {
	const files: string[] = [];
	try {
		for (const root of emailRoots(agentDir)) walkMarkdown(root, { left: 5000 }, files);
	} catch {
		return { items: [], fresh: false };
	}
	const items = files
		.map(readMail)
		.filter((item): item is MailItem => Boolean(item))
		.filter((item) => new Date(item.ts).getTime() >= since * 1000)
		.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime())
		.slice(0, limit);
	return { items, fresh: true };
}

function wechatUnavailable(): ToolContent {
	return text("archive_unavailable: 未配置微信归档根（TON_WECHAT_ARCHIVE 或 kb root type=wechat）", true);
}

let lastWechatSync = 0;

/** 打开微信归档索引；未配置根时返回 undefined。非强制调用最多每 60 秒增量同步一次。 */
function wechatIndex<T>(ctx: McpToolContext, force: boolean, run: (index: WechatArchiveIndex) => T): T | undefined {
	const root = resolveWechatArchiveRoot(ctx.agentDir);
	if (!root) return undefined;
	const index = new WechatArchiveIndex(root, join(getKbDir(ctx.agentDir), "wechat-index.sqlite"), {
		selfIds: loadWechatSelfIds(ctx.agentDir),
	});
	try {
		if (force || Date.now() - lastWechatSync > 60_000) {
			index.sync();
			lastWechatSync = Date.now();
		}
		return run(index);
	} finally {
		index.close();
	}
}

export function createMcpTools(): McpTool[] {
	const tools: McpTool[] = [];

	// ---- 知识库 ----
	tools.push({
		name: "knowledge_search",
		description: "Literal search over configured knowledge roots.",
		inputSchema: objectSchema({ query: { type: "string" }, limit: { type: "number" } }, ["query"]),
		async handler(args, ctx) {
			const query = str(args, "query") ?? "";
			const hits = await kb(ctx).search(query, num(args, "limit", 20));
			return json(hits);
		},
	});
	tools.push({
		name: "knowledge_read",
		description: "Read a knowledge file by path with line or character window.",
		inputSchema: objectSchema(
			{
				path: { type: "string" },
				line: { type: "number" },
				before: { type: "number" },
				after: { type: "number" },
				offset: { type: "number" },
				limit: { type: "number" },
				char_start: { type: "number" },
				char_end: { type: "number" },
			},
			["path"],
		),
		async handler(args, ctx) {
			const path = str(args, "path") ?? "";
			const charStart = num(args, "char_start", -1) ?? -1;
			if (charStart >= 0) {
				const charEnd = num(args, "char_end", charStart + 4000);
				const result = await kb(ctx).read(path, { charStart, charEnd });
				return text(result.content);
			}
			const line = num(args, "line", 0) ?? 0;
			const before = num(args, "before", 5) ?? 5;
			const after = num(args, "after", 40) ?? 40;
			const offset = line > 0 ? Math.max(0, line - before) : (num(args, "offset", 0) ?? 0);
			const limit = line > 0 ? before + after + 1 : num(args, "limit", 200);
			const result = await kb(ctx).read(path, { offset, limit });
			return text(result.content);
		},
	});
	tools.push({
		name: "knowledge_reindex",
		description: "Reindex knowledge roots (incremental by default).",
		inputSchema: objectSchema({ full: { type: "boolean" }, path: { type: "string" } }),
		async handler(args, ctx) {
			const results = await kb(ctx).reindex(str(args, "path"));
			return json(results);
		},
	});
	tools.push({
		name: "spc_semantic_search",
		description:
			"Hybrid semantic search over the knowledge base, including notes, docs, archives and agent memory/session summaries (Claude Code, Codex, OpenCode).",
		inputSchema: objectSchema({ query: { type: "string" }, limit: { type: "number" } }, ["query"]),
		async handler(args, ctx) {
			const hits = await kb(ctx).search(str(args, "query") ?? "", num(args, "limit", 10));
			return json(hits);
		},
	});
	tools.push({
		name: "spc_vector_stats",
		description: "Knowledge index statistics (mode, docs, vectors, embedding).",
		inputSchema: objectSchema({}),
		async handler(_args, ctx) {
			return json(await kb(ctx).status());
		},
	});
	tools.push({
		name: "spc_status",
		description: "Aggregate status: knowledge index, memory counts, archive availability.",
		inputSchema: objectSchema({}),
		async handler(_args, ctx) {
			const knowledge = await kb(ctx).status();
			const items = await memory(ctx).list({ status: "all", limit: UNLIMITED });
			const counts: Record<string, number> = {};
			for (const item of items) counts[item.status] = (counts[item.status] ?? 0) + 1;
			const stats = wechatIndex(ctx, false, (index) => index.stats());
			const archive = stats
				? { wechat: true, root: resolveWechatArchiveRoot(ctx.agentDir), stats }
				: { wechat: false };
			return json({ schema: 1, knowledge, memory: { counts, root: memory(ctx).root }, archive });
		},
	});

	// ---- Agent 记忆 / 会话摘要 ----
	tools.push({
		name: "agent_sessions_recent",
		description:
			"Recent activity summaries from other coding agents (Claude Code, Codex, OpenCode): what the user worked on, latest conclusions, updated time and summary path. Long-term memories and full session summaries are searchable via knowledge_search.",
		inputSchema: objectSchema({
			agent: { type: "string", enum: [...AGENT_SOURCE_IDS] },
			since: { type: ["string", "number"] },
			limit: { type: "number" },
		}),
		async handler(args, ctx) {
			const agent = str(args, "agent");
			const since = typeof args.since === "string" || typeof args.since === "number" ? args.since : undefined;
			const items = readRecentAgentSessions(ctx.agentDir, {
				agent,
				since,
				limit: num(args, "limit", 10),
			});
			return json({ as_of: new Date().toISOString(), count: items.length, items });
		},
	});
	tools.push({
		name: "agent_memory_status",
		description:
			"Status of agent memory/session ingestion (Claude Code, Codex, OpenCode): enabled flags, detected paths and recent sessions.",
		inputSchema: objectSchema({}),
		async handler(_args, ctx) {
			return json({
				as_of: new Date().toISOString(),
				config: loadAgentsConfig(ctx.agentDir),
				sources: listAgentSources(ctx.agentDir),
				recent: readRecentAgentSessions(ctx.agentDir, { limit: 5 }),
			});
		},
	});

	// ---- 记忆 ----
	tools.push({
		name: "write_memory",
		description: "Write an episodic memory (kind/status/due/needs_action).",
		inputSchema: objectSchema({
			kind: { type: "string" },
			title: { type: "string" },
			body: { type: "string" },
			session: { type: "string" },
			peer: { type: "string" },
			due: { type: "string" },
			needs_action: { type: "boolean" },
		}),
		async handler(args, ctx) {
			const item = await memory(ctx).write({
				title: str(args, "title") ?? "未命名",
				body: str(args, "body"),
				kind: str(args, "kind") as never,
				session: str(args, "session"),
				peer: str(args, "peer"),
				due: str(args, "due"),
				needsAction: bool(args, "needs_action"),
			});
			return json(item);
		},
	});
	tools.push({
		name: "list_memories",
		description: "List memories; status=open|doing|done|cancelled|all.",
		inputSchema: objectSchema({
			status: { type: "string" },
			kind: { type: "string" },
			updated_after: { type: ["string", "number"] },
			limit: { type: "number" },
			offset: { type: "number" },
			order: { type: "string" },
		}),
		async handler(args, ctx) {
			const items = await memory(ctx).list({
				status: (str(args, "status") as never) ?? "open",
				kind: str(args, "kind") as never,
				updatedAfter: parseTime(args.updated_after),
				limit: num(args, "limit", 50),
				offset: num(args, "offset", 0),
				order: str(args, "order") === "asc" ? "asc" : "desc",
			});
			return json({ total: items.length, items });
		},
	});
	tools.push({
		name: "close_memory",
		description: "Close a memory as done or cancelled.",
		inputSchema: objectSchema({ id: { type: "string" }, status: { type: "string" } }, ["id"]),
		async handler(args, ctx) {
			const status = str(args, "status") === "cancelled" ? "cancelled" : "done";
			const item = await memory(ctx).close(str(args, "id") ?? "", status);
			return item ? json(item) : text(`未找到：${str(args, "id")}`, true);
		},
	});

	// ---- 任务 ----
	tools.push({
		name: "task_add",
		description:
			"Create a task/commitment with due/priority/direction/remind. " +
			"When the user explicitly delegates a task to ton 助理 (default display name Shui, configurable; e.g. '对 ton 助理说：你自己完成'), " +
			"add 'auto-approved' to tags. Read-only or reversible work may be auto-approved by ton automatically; " +
			"never add it for irreversible actions (sending messages, deleting remote data, force push, payments, production writes).",
		inputSchema: objectSchema({
			title: { type: "string" },
			body: { type: "string" },
			due: { type: "string" },
			priority: { type: "string" },
			direction: { type: "string" },
			peer: { type: "string" },
			tags: { type: "array", items: { type: "string" } },
			links: { type: "array", items: { type: "string" } },
			idempotency_key: { type: "string" },
			remind_before_hours: { type: "number" },
			remind_every_hours: { type: "number" },
		}),
		async handler(args, ctx) {
			const result = await memory(ctx).addTask({
				title: str(args, "title") ?? "未命名任务",
				body: str(args, "body"),
				due: str(args, "due"),
				priority: str(args, "priority") as never,
				direction: str(args, "direction") as never,
				peer: str(args, "peer"),
				tags: strArray(args, "tags"),
				links: strArray(args, "links"),
				idempotencyKey: str(args, "idempotency_key"),
				remindBeforeHours: num(args, "remind_before_hours"),
				remindEveryHours: num(args, "remind_every_hours"),
			});
			return json(result);
		},
	});
	tools.push({
		name: "task_update",
		description:
			"Partially update a task; empty string clears fields. " +
			"Add/remove the 'auto-approved' tag to grant/revoke autonomous execution when the user explicitly delegates or cancels it.",
		inputSchema: objectSchema(
			{
				id: { type: "string" },
				title: { type: "string" },
				due: { type: "string" },
				priority: { type: "string" },
				direction: { type: "string" },
				peer: { type: "string" },
				tags: { type: "array", items: { type: "string" } },
				links: { type: "array", items: { type: "string" } },
				remind_before_hours: { type: "number" },
				remind_every_hours: { type: "number" },
				append_note: { type: "string" },
				status: { type: "string" },
			},
			["id"],
		),
		async handler(args, ctx) {
			const item = await memory(ctx).updateTask(str(args, "id") ?? "", {
				title: str(args, "title"),
				due: str(args, "due"),
				priority: str(args, "priority") as never,
				direction: str(args, "direction") as never,
				peer: str(args, "peer"),
				tags: strArray(args, "tags"),
				links: strArray(args, "links"),
				remindBeforeHours: num(args, "remind_before_hours"),
				remindEveryHours: num(args, "remind_every_hours"),
				appendNote: str(args, "append_note"),
				status: str(args, "status") as never,
			});
			return item ? json(item) : text(`未找到：${str(args, "id")}`, true);
		},
	});
	tools.push({
		name: "task_done",
		description: "Mark a task done with an optional outcome.",
		inputSchema: objectSchema({ id: { type: "string" }, outcome: { type: "string" } }, ["id"]),
		async handler(args, ctx) {
			const item = await memory(ctx).doneTask(str(args, "id") ?? "", str(args, "outcome"));
			return item ? json(item) : text(`未找到：${str(args, "id")}`, true);
		},
	});
	tools.push({
		name: "task_list",
		description: "List tasks (default active) with due/priority/peer filters.",
		inputSchema: objectSchema({
			status: { type: "string" },
			due_before: { type: "string" },
			due_after: { type: "string" },
			tag: { type: "string" },
			peer: { type: "string" },
			direction: { type: "string" },
			sort: { type: "string" },
			limit: { type: "number" },
			offset: { type: "number" },
		}),
		async handler(args, ctx) {
			const items = await memory(ctx).listTasks({
				status: (str(args, "status") as never) ?? "active",
				dueBefore: str(args, "due_before"),
				dueAfter: str(args, "due_after"),
				tag: str(args, "tag"),
				peer: str(args, "peer"),
				direction: str(args, "direction") as never,
				sort: str(args, "sort") as never,
				limit: num(args, "limit", 50),
				offset: num(args, "offset", 0),
			});
			return json({ total: items.length, items });
		},
	});
	tools.push({
		name: "task_get",
		description: "Read one task by id.",
		inputSchema: objectSchema({ id: { type: "string" } }, ["id"]),
		async handler(args, ctx) {
			const item = await memory(ctx).get(str(args, "id") ?? "");
			return item ? json(item) : text(`未找到：${str(args, "id")}`, true);
		},
	});

	// ---- 邮件 ----
	tools.push({
		name: "sources_recent",
		description: "Recent mail items since a time (ISO or epoch).",
		inputSchema: objectSchema({ since: { type: ["string", "number"] }, limit: { type: "number" } }, ["since"]),
		async handler(args, ctx) {
			const since = parseTime(args.since) ?? 0;
			const result = recentMail(ctx.agentDir, since, num(args, "limit", 50) ?? 50);
			return json({
				as_of: new Date().toISOString(),
				since: new Date(since * 1000).toISOString(),
				sources: { mail: { enabled: true, fresh: result.fresh, count: result.items.length, items: result.items } },
			});
		},
	});

	// ---- 主人和 Shui 的本地对话（stdio owner 通道） ----
	tools.push({
		name: "shui_chat",
		description:
			"Talk to the owner's local Shui assistant in the same conversation as Ton Desk. " +
			"Send one message and get Shui's reply; if she starts a background task, returns its task info. " +
			"Use when the owner asks to ask/tell/check something with Shui.",
		inputSchema: objectSchema({ message: { type: "string" } }, ["message"]),
		async handler(args, ctx) {
			const message = str(args, "message")?.trim();
			if (!message) return text("message 不能为空", true);
			if (process.env.TON_AUTO_ITEM?.trim()) {
				return text("后台自动任务不能以用户身份发送对话消息", true);
			}
			const now = new Date();
			const { AssistantService } = await import("../assistant/service.ts");
			const service = new AssistantService({ agentDir: ctx.agentDir, cwd: ctx.cwd });
			await service.reconcileChatQuestions(now);
			const question = pendingChatQuestion(ctx.agentDir, (itemId) => {
				try {
					const item = service.requireItem(itemId);
					return (
						(item.needs_answer === 1 || item.needs_approval === 1) &&
						item.state !== "done" &&
						item.state !== "deleted"
					);
				} catch {
					return false;
				}
			});
			if (question?.ref_item_id) {
				const item = service.requireItem(question.ref_item_id);
				if (item.needs_approval === 1) {
					const verdict = approvalVerdict(message);
					if (!verdict) return text("请直接回复「同意」或「拒绝」", true);
					if (verdict === "approve") await service.approve(item.id, now, "user");
					else await service.reject(item.id, message, now, "user");
					const answered = await answerChatQuestion({
						agentDir: ctx.agentDir,
						questionMessageId: question.id,
						itemId: question.ref_item_id,
						itemTitle: question.ref_title ?? "",
						text: message,
						now,
						ackText: verdict === "approve" ? "已同意，开始执行。" : "已拒绝。",
					});
					return json({
						schema: 1,
						ok: true,
						routed: "approval",
						verdict,
						item_id: question.ref_item_id,
						...answered,
					});
				}
				service.answer(question.ref_item_id, message, now);
				const answered = await answerChatQuestion({
					agentDir: ctx.agentDir,
					questionMessageId: question.id,
					itemId: question.ref_item_id,
					itemTitle: question.ref_title ?? "",
					text: message,
					now,
				});
				return json({
					schema: 1,
					ok: true,
					routed: "item_answer",
					item_id: question.ref_item_id,
					...answered,
				});
			}
			const result = await sendChatMessage({
				agentDir: ctx.agentDir,
				cwd: ctx.cwd,
				text: message,
				now,
				triageModel: service.settings.triageModel,
			});
			return json({ schema: 1, ...result });
		},
	});
	tools.push({
		name: "shui_history",
		description: "Read recent messages from the owner's local Shui conversation.",
		inputSchema: objectSchema({ limit: { type: "number" } }),
		async handler(args, ctx) {
			const limit = Math.min(200, Math.max(1, Math.floor(num(args, "limit", 20) ?? 20)));
			const history = chatHistory(ctx.agentDir, { limit, now: new Date() });
			return json(history);
		},
	});

	// ---- assistant 契约 ----
	tools.push({
		name: "ton_assistant_items",
		description: "Assistant contract v1 snapshot: wechat/tasks/mail streams.",
		inputSchema: objectSchema({ since: { type: "string" }, limit: { type: "number" } }),
		async handler(args, ctx) {
			const since = parseTime(args.since) ?? Math.floor(Date.now() / 1000) - 72 * 3600;
			const tasks = await memory(ctx).listTasks({ status: "active", limit: 2000 });
			const taskItems = tasks
				.filter((item) => item.needsAction !== false && item.direction !== "owes_me")
				.map((item) => ({
					id: `task:${item.id}`,
					stream: "tasks",
					title: item.title,
					observed_at: Number.isFinite(dueMs(item.due))
						? new Date(dueMs(item.due)).toISOString()
						: new Date(item.updatedAt * 1000).toISOString(),
					due_at: item.due,
					priority: item.priority,
					remind:
						item.remindBeforeHours !== undefined || item.remindEveryHours !== undefined
							? { before_hours: item.remindBeforeHours, every_hours: item.remindEveryHours }
							: undefined,
					refs: { memory_id: item.id, direction: item.direction, peer: item.peer, session: item.session },
					context: item.body.slice(0, 300),
				}));
			const mail = recentMail(ctx.agentDir, since, num(args, "limit", 200) ?? 200);
			const mailItems = mail.items.map((item) => ({
				id: `mail:${item.id}`,
				stream: "mail",
				title: item.title,
				observed_at: item.ts,
				doc: { from: item.author, automated: false },
				repeat_key: `mail:${item.author}:${item.title.slice(0, 40)}`,
				refs: { path: item.path },
			}));
			return json({
				schema: 1,
				as_of: new Date().toISOString(),
				scope: [
					{ stream: "wechat", complete: false, fresh: false, reason: "archive_unavailable" },
					{ stream: "tasks", complete: tasks.length < 2000, fresh: true, reason: null },
					{
						stream: "mail",
						complete: mail.items.length < (num(args, "limit", 200) ?? 200),
						fresh: mail.fresh,
						reason: null,
					},
				],
				items: [...taskItems, ...mailItems],
			});
		},
	});
	tools.push({
		name: "ton_assistant_resolve",
		description: "Resolve an assistant item (tasks done/cancel).",
		inputSchema: objectSchema({ stream: { type: "string" }, id: { type: "string" }, action: { type: "string" } }, [
			"stream",
			"id",
			"action",
		]),
		async handler(args, ctx) {
			const stream = str(args, "stream") ?? "";
			const id = str(args, "id") ?? "";
			const action = str(args, "action") === "cancel" ? "cancel" : "done";
			if (stream !== "tasks" || !id.startsWith("task:")) {
				return json({ schema: 1, ok: false, reason: "unsupported" });
			}
			const taskId = id.slice("task:".length);
			const service = memory(ctx);
			const item = action === "done" ? await service.doneTask(taskId) : await service.close(taskId, "cancelled");
			return json(item ? { schema: 1, ok: true } : { schema: 1, ok: false, reason: "not_found" });
		},
	});

	// ---- 同事别名 ----
	tools.push({
		name: "resolve_colleague",
		description:
			"Resolve a colleague alias (exact match on canonical/preferred/aliases) from the local aliases file.",
		inputSchema: objectSchema({ name: { type: "string" }, names: { type: "array", items: { type: "string" } } }),
		async handler(args, ctx) {
			const queries = [
				...(str(args, "name") ? [str(args, "name") as string] : []),
				...(strArray(args, "names") ?? []),
			];
			const loaded = loadPeopleAliases(ctx.agentDir, ctx.cwd);
			const matches = resolveColleagueAliases(loaded.entries, queries);
			const hint = peopleAliasesHint(loaded);
			return json({
				aliasPath: loaded.path,
				exists: loaded.exists,
				count: loaded.entries.length,
				...(loaded.error ? { error: loaded.error } : {}),
				...(hint ? { hint } : {}),
				matches,
			});
		},
	});

	// ---- 微信（只读索引；归档写手在后续阶段替换） ----
	tools.push({
		name: "wechat_archive_search",
		description: "Search the WeChat archive (FTS with CJK support).",
		inputSchema: objectSchema(
			{
				query: { type: "string" },
				kind: { type: "string" },
				peer: { type: "string" },
				session: { type: "string" },
				day_from: { type: "string" },
				day_to: { type: "string" },
				limit: { type: "number" },
			},
			["query"],
		),
		async handler(args, ctx) {
			const result = wechatIndex(ctx, false, (index) =>
				index.search(str(args, "query") ?? "", {
					kind: str(args, "kind") === "group" ? "group" : str(args, "kind") === "dm" ? "dm" : undefined,
					peer: str(args, "peer"),
					session: str(args, "session"),
					dayFrom: str(args, "day_from"),
					dayTo: str(args, "day_to"),
					limit: num(args, "limit", 20),
				}),
			);
			return result === undefined ? wechatUnavailable() : json(result);
		},
	});
	tools.push({
		name: "wechat_archive_semantic_search",
		description: "Search the WeChat archive (FTS fallback; vectors not enabled).",
		inputSchema: objectSchema({ query: { type: "string" }, limit: { type: "number" } }, ["query"]),
		async handler(args, ctx) {
			const result = wechatIndex(ctx, false, (index) =>
				index.search(str(args, "query") ?? "", { limit: num(args, "limit", 10) }),
			);
			return result === undefined ? wechatUnavailable() : json(result);
		},
	});
	tools.push({
		name: "wechat_archive_read",
		description: "Read a WeChat archive hit with surrounding lines.",
		inputSchema: objectSchema(
			{ path: { type: "string" }, line_no: { type: "number" }, context: { type: "number" } },
			["path", "line_no"],
		),
		async handler(args, ctx) {
			const result = wechatIndex(ctx, false, (index) =>
				index.read(str(args, "path") ?? "", num(args, "line_no", 1) ?? 1, num(args, "context", 4)),
			);
			return result === undefined ? wechatUnavailable() : text(result.content);
		},
	});
	tools.push({
		name: "wechat_archive_sessions",
		description: "List WeChat archive sessions by name substring.",
		inputSchema: objectSchema({ name: { type: "string" } }),
		async handler(args, ctx) {
			const result = wechatIndex(ctx, false, (index) => index.sessions(str(args, "name")));
			return result === undefined ? wechatUnavailable() : json(result);
		},
	});
	tools.push({
		name: "wechat_archive_stats",
		description: "WeChat archive index statistics.",
		inputSchema: objectSchema({}),
		async handler(_args, ctx) {
			const result = wechatIndex(ctx, false, (index) => index.stats());
			return result === undefined ? wechatUnavailable() : json(result);
		},
	});
	tools.push({
		name: "wechat_archive_reindex",
		description: "Incrementally reindex the WeChat archive.",
		inputSchema: objectSchema({ full: { type: "boolean" } }),
		async handler(_args, ctx) {
			const result = wechatIndex(ctx, true, (index) => index.sync());
			return result === undefined ? wechatUnavailable() : json(result);
		},
	});
	tools.push({
		name: "wechat_archive_vector_stats",
		description: "WeChat archive vector statistics (vectors not enabled).",
		inputSchema: objectSchema({}),
		async handler() {
			return json({ enabled: false, chunks: 0, note: "archive vectors not enabled; FTS only" });
		},
	});
	tools.push({
		name: "wechat_archive_vector_reindex",
		description: "Rebuild WeChat archive vectors (not enabled).",
		inputSchema: objectSchema({ full: { type: "boolean" } }),
		async handler() {
			return text("archive vectors 未启用：当前使用 FTS 检索", false);
		},
	});
	tools.push({
		name: "wechat_recent",
		description: "Sessions whose last message is incoming and newer than since.",
		inputSchema: objectSchema({ since: { type: "string" }, kind: { type: "string" }, limit: { type: "number" } }),
		async handler(args, ctx) {
			const since = str(args, "since") ?? new Date(Date.now() - 24 * 3600_000).toISOString();
			const result = wechatIndex(ctx, false, (index) =>
				index.recent(
					since,
					str(args, "kind") === "group" ? "group" : str(args, "kind") === "dm" ? "dm" : undefined,
					num(args, "limit", 50),
				),
			);
			return result === undefined ? wechatUnavailable() : json(result);
		},
	});

	return tools;
}
