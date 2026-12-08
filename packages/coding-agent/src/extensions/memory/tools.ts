/**
 * 记忆/任务 agent 工具。默认 active；所有写入走 MemoryService（含 git 同步与 failOpen）。
 */

import { Type } from "typebox";
import { getAgentDir } from "../../config.ts";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { createMemoryService } from "./service.ts";

const kindSchema = Type.Union([
	Type.Literal("commitment"),
	Type.Literal("todo"),
	Type.Literal("decision"),
	Type.Literal("status"),
	Type.Literal("note"),
]);

const statusSchema = Type.Union([
	Type.Literal("open"),
	Type.Literal("doing"),
	Type.Literal("done"),
	Type.Literal("cancelled"),
]);

const prioritySchema = Type.Union([Type.Literal("P0"), Type.Literal("P1"), Type.Literal("P2"), Type.Literal("P3")]);
const directionSchema = Type.Union([Type.Literal("i_owe"), Type.Literal("owes_me")]);

const writeSchema = Type.Object({
	title: Type.String({ description: "Short title" }),
	body: Type.Optional(Type.String({ description: "Markdown body" })),
	kind: Type.Optional(kindSchema),
	due: Type.Optional(Type.String({ description: "YYYY-MM-DD or YYYY-MM-DD HH:MM" })),
	needs_action: Type.Optional(Type.Boolean({ description: "Whether the user must act on this" })),
	peer: Type.Optional(Type.String()),
	session: Type.Optional(Type.String()),
	tags: Type.Optional(Type.Array(Type.String())),
	links: Type.Optional(Type.Array(Type.String())),
	idempotency_key: Type.Optional(Type.String({ description: "Reuse the same key to avoid duplicates" })),
});

const listSchema = Type.Object({
	status: Type.Optional(
		Type.Union([statusSchema, Type.Literal("active"), Type.Literal("all")], { description: "Default all" }),
	),
	kind: Type.Optional(kindSchema),
	limit: Type.Optional(Type.Number({ description: "Default 50" })),
	offset: Type.Optional(Type.Number({ description: "Default 0" })),
	order: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])),
});

const closeSchema = Type.Object({
	id: Type.String(),
	status: Type.Optional(
		Type.Union([Type.Literal("done"), Type.Literal("cancelled")], { description: "Default done" }),
	),
	outcome: Type.Optional(Type.String()),
});

const taskAddSchema = Type.Object({
	title: Type.String(),
	body: Type.Optional(Type.String()),
	due: Type.Optional(Type.String({ description: "YYYY-MM-DD or YYYY-MM-DD HH:MM; date-only means 23:59" })),
	priority: Type.Optional(prioritySchema),
	direction: Type.Optional(directionSchema),
	peer: Type.Optional(Type.String()),
	tags: Type.Optional(Type.Array(Type.String())),
	links: Type.Optional(Type.Array(Type.String())),
	idempotency_key: Type.Optional(Type.String()),
	remind_before_hours: Type.Optional(Type.Number()),
	remind_every_hours: Type.Optional(Type.Number()),
});

const taskListSchema = Type.Object({
	status: Type.Optional(
		Type.Union([statusSchema, Type.Literal("active"), Type.Literal("all")], { description: "Default active" }),
	),
	due_before: Type.Optional(Type.String()),
	due_after: Type.Optional(Type.String()),
	tag: Type.Optional(Type.String()),
	peer: Type.Optional(Type.String()),
	direction: Type.Optional(directionSchema),
	sort: Type.Optional(Type.Union([Type.Literal("due"), Type.Literal("updated"), Type.Literal("priority")])),
	limit: Type.Optional(Type.Number()),
	offset: Type.Optional(Type.Number()),
});

const taskGetSchema = Type.Object({ id: Type.String() });

const taskUpdateSchema = Type.Object({
	id: Type.String(),
	title: Type.Optional(Type.String()),
	due: Type.Optional(Type.String({ description: "Empty string clears" })),
	priority: Type.Optional(Type.Union([prioritySchema, Type.Literal("")], { description: "Empty clears" })),
	direction: Type.Optional(Type.Union([directionSchema, Type.Literal("")])),
	peer: Type.Optional(Type.String()),
	needs_action: Type.Optional(Type.Boolean()),
	tags: Type.Optional(Type.Array(Type.String())),
	links: Type.Optional(Type.Array(Type.String())),
	remind_before_hours: Type.Optional(Type.Number({ description: "0 clears" })),
	remind_every_hours: Type.Optional(Type.Number({ description: "0 clears" })),
	append_note: Type.Optional(Type.String()),
	status: Type.Optional(statusSchema),
});

const taskDoneSchema = Type.Object({ id: Type.String(), outcome: Type.Optional(Type.String()) });

function memory() {
	return createMemoryService(getAgentDir());
}

function line(item: {
	id: string;
	status: string;
	title: string;
	due?: string;
	priority?: string;
	path: string;
}): string {
	const due = item.due ? ` due=${item.due}` : "";
	const pri = item.priority ? ` ${item.priority}` : "";
	return `- ${item.id} [${item.status}]${pri}${due} ${item.title}\n  ${item.path}`;
}

export function createMemoryWriteToolDefinition(): ToolDefinition<typeof writeSchema> {
	return {
		name: "memory_write",
		label: "Memory write",
		description:
			"Write an episodic memory (commitment/todo/decision/status/note) into the user's memory store. Uses the configured GitHub repo when set, otherwise a local directory.",
		promptSnippet: "Write a memory",
		parameters: writeSchema,
		defaultActive: true,
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("操作已中止");
			const item = await memory().write({
				title: params.title,
				body: params.body,
				kind: params.kind,
				due: params.due,
				needsAction: params.needs_action,
				peer: params.peer,
				session: params.session,
				tags: params.tags,
				links: params.links,
				idempotencyKey: params.idempotency_key,
			});
			return { content: [{ type: "text", text: `记忆已写入：\n${line(item)}` }], details: undefined };
		},
	};
}

export function createMemoryListToolDefinition(): ToolDefinition<typeof listSchema> {
	return {
		name: "memory_list",
		label: "Memory list",
		description: "List memories from the user's memory store (open/doing/done/cancelled/all).",
		promptSnippet: "List memories",
		parameters: listSchema,
		defaultActive: true,
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("操作已中止");
			const items = await memory().list({
				status: params.status,
				kind: params.kind,
				limit: params.limit,
				offset: params.offset,
				order: params.order,
			});
			if (items.length === 0) {
				return { content: [{ type: "text", text: "没有匹配的记忆。" }], details: undefined };
			}
			return {
				content: [{ type: "text", text: items.map((item) => line(item)).join("\n") }],
				details: undefined,
			};
		},
	};
}

export function createMemoryCloseToolDefinition(): ToolDefinition<typeof closeSchema> {
	return {
		name: "memory_close",
		label: "Memory close",
		description: "Close a memory as done or cancelled, optionally recording an outcome.",
		promptSnippet: "Close a memory",
		parameters: closeSchema,
		defaultActive: true,
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("操作已中止");
			const item = await memory().close(params.id, params.status ?? "done", params.outcome);
			if (!item) return { content: [{ type: "text", text: `未找到记忆：${params.id}` }], details: undefined };
			return { content: [{ type: "text", text: `已关闭：\n${line(item)}` }], details: undefined };
		},
	};
}

export function createTaskAddToolDefinition(): ToolDefinition<typeof taskAddSchema> {
	return {
		name: "task_add",
		label: "Task add",
		description:
			"Create a task/commitment with optional due date, priority, direction and reminder policy. Idempotency key dedupes active tasks. " +
			"When the user explicitly delegates a task to ton 助理 (default display name Shui, configurable; e.g. '对 ton 助理说：你自己完成'), add the 'auto-approved' tag. " +
			"Read-only or reversible work may be auto-approved automatically; never for irreversible actions (send messages, delete remote data, force push, payments, production writes).",
		promptSnippet: "Add a task",
		parameters: taskAddSchema,
		defaultActive: true,
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("操作已中止");
			const result = await memory().addTask({
				title: params.title,
				body: params.body,
				due: params.due,
				priority: params.priority,
				direction: params.direction,
				peer: params.peer,
				tags: params.tags,
				links: params.links,
				idempotencyKey: params.idempotency_key,
				remindBeforeHours: params.remind_before_hours,
				remindEveryHours: params.remind_every_hours,
			});
			const note = result.deduped ? "（已存在，未重复创建）" : "";
			return { content: [{ type: "text", text: `任务已登记${note}：\n${line(result.item)}` }], details: undefined };
		},
	};
}

export function createTaskListToolDefinition(): ToolDefinition<typeof taskListSchema> {
	return {
		name: "task_list",
		label: "Task list",
		description: "List tasks (default active = open + doing) with due/priority/peer/tag filters.",
		promptSnippet: "List tasks",
		parameters: taskListSchema,
		defaultActive: true,
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("操作已中止");
			const items = await memory().listTasks({
				status: params.status,
				dueBefore: params.due_before,
				dueAfter: params.due_after,
				tag: params.tag,
				peer: params.peer,
				direction: params.direction,
				sort: params.sort,
				limit: params.limit,
				offset: params.offset,
			});
			if (items.length === 0) return { content: [{ type: "text", text: "没有匹配的任务。" }], details: undefined };
			return {
				content: [{ type: "text", text: items.map((item) => line(item)).join("\n") }],
				details: undefined,
			};
		},
	};
}

export function createTaskGetToolDefinition(): ToolDefinition<typeof taskGetSchema> {
	return {
		name: "task_get",
		label: "Task get",
		description: "Read one task/memory by id, including body, due, remind policy and outcome.",
		promptSnippet: "Get a task",
		parameters: taskGetSchema,
		defaultActive: true,
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("操作已中止");
			const item = await memory().get(params.id);
			if (!item) return { content: [{ type: "text", text: `未找到：${params.id}` }], details: undefined };
			const text = [
				`id: ${item.id}`,
				`status: ${item.status}`,
				`kind: ${item.kind}`,
				`title: ${item.title}`,
				item.due ? `due: ${item.due}` : "",
				item.priority ? `priority: ${item.priority}` : "",
				item.direction ? `direction: ${item.direction}` : "",
				item.remindBeforeHours !== undefined ? `remind_before_hours: ${item.remindBeforeHours}` : "",
				item.remindEveryHours !== undefined ? `remind_every_hours: ${item.remindEveryHours}` : "",
				item.outcome ? `outcome: ${item.outcome}` : "",
				`path: ${item.path}`,
				"",
				item.body,
			]
				.filter((line) => line !== "")
				.join("\n");
			return { content: [{ type: "text", text }], details: undefined };
		},
	};
}

export function createTaskUpdateToolDefinition(): ToolDefinition<typeof taskUpdateSchema> {
	return {
		name: "task_update",
		label: "Task update",
		description:
			"Partially update a task. Empty string clears due/priority/direction; 0 clears remind hours; [] clears tags/links.",
		promptSnippet: "Update a task",
		parameters: taskUpdateSchema,
		defaultActive: true,
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("操作已中止");
			const item = await memory().updateTask(params.id, {
				title: params.title,
				due: params.due,
				priority: params.priority,
				direction: params.direction,
				peer: params.peer,
				needsAction: params.needs_action,
				tags: params.tags,
				links: params.links,
				remindBeforeHours: params.remind_before_hours,
				remindEveryHours: params.remind_every_hours,
				appendNote: params.append_note,
				status: params.status,
			});
			if (!item) return { content: [{ type: "text", text: `未找到任务：${params.id}` }], details: undefined };
			return { content: [{ type: "text", text: `已更新：\n${line(item)}` }], details: undefined };
		},
	};
}

export function createTaskDoneToolDefinition(): ToolDefinition<typeof taskDoneSchema> {
	return {
		name: "task_done",
		label: "Task done",
		description: "Mark a task done with an optional outcome; reminders stop afterwards.",
		promptSnippet: "Complete a task",
		parameters: taskDoneSchema,
		defaultActive: true,
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("操作已中止");
			const item = await memory().doneTask(params.id, params.outcome);
			if (!item) return { content: [{ type: "text", text: `未找到任务：${params.id}` }], details: undefined };
			return { content: [{ type: "text", text: `任务已完成：\n${line(item)}` }], details: undefined };
		},
	};
}

export function createMemoryToolDefinitions(): ToolDefinition[] {
	return [
		createMemoryWriteToolDefinition(),
		createMemoryListToolDefinition(),
		createMemoryCloseToolDefinition(),
		createTaskAddToolDefinition(),
		createTaskListToolDefinition(),
		createTaskGetToolDefinition(),
		createTaskUpdateToolDefinition(),
		createTaskDoneToolDefinition(),
	];
}
