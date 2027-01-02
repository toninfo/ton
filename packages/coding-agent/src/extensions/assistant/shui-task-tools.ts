/** First-class task/commitment tools for Shui chat (wrapping the local memory service). */

import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { createMemoryService } from "../memory/service.ts";

function itemLine(item: {
	id: string;
	status: string;
	title: string;
	due?: string;
	priority?: string;
	direction?: string;
	peer?: string;
	path: string;
	remindBeforeHours?: number;
	remindEveryHours?: number;
}): string {
	const due = item.due ? ` due=${item.due}` : "";
	const pri = item.priority ? ` ${item.priority}` : "";
	const remind = [
		item.remindBeforeHours !== undefined ? `提前 ${item.remindBeforeHours}h` : "",
		item.remindEveryHours !== undefined ? `每 ${item.remindEveryHours}h` : "",
	]
		.filter(Boolean)
		.join("/");
	const remindText = remind ? ` remind=${remind}` : "";
	const direction = item.direction ? ` direction=${item.direction}` : "";
	const peer = item.peer ? ` peer=${item.peer}` : "";
	return `- ${item.id} [${item.status}]${pri}${due}${direction}${peer}${remindText} ${item.title}\n  ${item.path}`;
}

export function createShuiTaskTools(agentDir: string): ToolDefinition[] {
	const service = () => createMemoryService(agentDir);
	const addTool = defineTool({
		name: "shui_task_add",
		label: "登记任务",
		description:
			"把用户交代的承诺/待办登记到 ton 任务库（含 git 同步）；用户说「帮我记一下/别忘了/周五前要…」时使用。若是用户在等别人回复/交付（「等 X 回复/等 X 交…/过几天再问 X」），传 direction=owes_me、peer=对方，有期望时间就传 due（没有则 24 小时后提醒）；到点 ton 会提醒并可用 chase 追催。有截止时间并要提前/重复提醒时可传 remind_before_hours / remind_every_hours。若用户明确让 ton 助理自主完成，加 auto-approved 标签；不可逆动作不要加。",
		parameters: Type.Object({
			title: Type.String({ description: "简短任务标题" }),
			body: Type.Optional(Type.String({ description: "Markdown 说明" })),
			due: Type.Optional(Type.String({ description: "YYYY-MM-DD 或 YYYY-MM-DD HH:MM" })),
			priority: Type.Optional(Type.String({ description: "P0 | P1 | P2 | P3" })),
			direction: Type.Optional(Type.String({ description: "i_owe | owes_me" })),
			peer: Type.Optional(Type.String()),
			tags: Type.Optional(Type.Array(Type.String())),
			idempotency_key: Type.Optional(Type.String()),
			remind_before_hours: Type.Optional(
				Type.Number({ description: "距 due 多少小时开始提醒（如 24）；不填则立即进入提醒" }),
			),
			remind_every_hours: Type.Optional(
				Type.Number({ description: "未处理时重复提醒的间隔小时数（如 12）；不填用默认冷却" }),
			),
		}),
		execute: async (_toolCallId, params) => {
			const priority =
				params.priority === "P0" || params.priority === "P1" || params.priority === "P2" || params.priority === "P3"
					? params.priority
					: undefined;
			const direction =
				params.direction === "i_owe" || params.direction === "owes_me" ? params.direction : undefined;
			try {
				const result = await service().addTask({
					title: typeof params.title === "string" ? params.title : "",
					...(typeof params.body === "string" ? { body: params.body } : {}),
					...(typeof params.due === "string" ? { due: params.due } : {}),
					...(priority ? { priority } : {}),
					...(direction ? { direction } : {}),
					...(typeof params.peer === "string" ? { peer: params.peer } : {}),
					...(Array.isArray(params.tags)
						? { tags: params.tags.filter((t): t is string => typeof t === "string") }
						: {}),
					...(typeof params.idempotency_key === "string" ? { idempotencyKey: params.idempotency_key } : {}),
					...(typeof params.remind_before_hours === "number" && Number.isFinite(params.remind_before_hours)
						? { remindBeforeHours: params.remind_before_hours }
						: {}),
					...(typeof params.remind_every_hours === "number" && Number.isFinite(params.remind_every_hours)
						? { remindEveryHours: params.remind_every_hours }
						: {}),
				});
				return {
					content: [
						{
							type: "text" as const,
							text: `任务已登记${result.deduped ? "（已存在，未重复创建）" : ""}：\n${itemLine(result.item)}`,
						},
					],
					details: {},
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `登记任务失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {},
				};
			}
		},
	});
	const listTool = defineTool({
		name: "shui_task_list",
		label: "查询任务",
		description: "查询 ton 任务库里的承诺/待办，可按状态、截止时间、标签、对象筛选。",
		parameters: Type.Object({
			status: Type.Optional(
				Type.String({ description: "active | open | doing | done | cancelled | all；默认 active" }),
			),
			due_before: Type.Optional(Type.String()),
			due_after: Type.Optional(Type.String()),
			tag: Type.Optional(Type.String()),
			peer: Type.Optional(Type.String()),
			direction: Type.Optional(Type.String({ description: "i_owe | owes_me" })),
			limit: Type.Optional(Type.Number()),
		}),
		execute: async (_toolCallId, params) => {
			const status =
				params.status === "open" ||
				params.status === "doing" ||
				params.status === "done" ||
				params.status === "cancelled" ||
				params.status === "all" ||
				params.status === "active"
					? params.status
					: "active";
			const direction =
				params.direction === "i_owe" || params.direction === "owes_me" ? params.direction : undefined;
			try {
				const items = await service().listTasks({
					status,
					...(typeof params.due_before === "string" ? { dueBefore: params.due_before } : {}),
					...(typeof params.due_after === "string" ? { dueAfter: params.due_after } : {}),
					...(typeof params.tag === "string" ? { tag: params.tag } : {}),
					...(typeof params.peer === "string" ? { peer: params.peer } : {}),
					...(direction ? { direction } : {}),
					limit: Math.max(1, Math.min(100, Math.round(Number(params.limit) || 30))),
				});
				if (items.length === 0) {
					return { content: [{ type: "text" as const, text: "没有匹配的任务。" }], details: {} };
				}
				return {
					content: [{ type: "text" as const, text: items.map((item) => itemLine(item)).join("\n") }],
					details: {},
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text" as const,
							text: `查询任务失败：${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: {},
				};
			}
		},
	});
	return [addTool, listTool];
}
