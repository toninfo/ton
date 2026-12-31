/** `ton assistant chat`: direct conversation with Shui and background task execution. */

import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	allChatMessages,
	cancelChatTask,
	chatHistory,
	chatTurnActive,
	chatUnread,
	clearChat,
	deleteChatMessage,
	feedbackContextForMessage,
	loadChatMessages,
	markChatRead,
	postChatQuestion,
	postChatTaskResult,
	postShuiNotice,
	readArchivedChatMessages,
	reconcileStaleChatTasks,
	recoverInterruptedChatTurns,
	searchChatMessages,
	sendChatMessage,
} from "../chat.ts";
import {
	CHAT_ATTACHMENT_MAX_BYTES,
	CHAT_ATTACHMENT_MAX_COUNT,
	type ChatAttachment,
	decodeChatAttachmentBase64,
	loadChatAttachment,
	openChatAttachment,
	saveChatAttachment,
} from "../chat-files.ts";
import { readChatProgress, requestChatCancel } from "../chat-progress.ts";
import {
	clearChatQueue,
	editChatQueueItem,
	enqueueChatQueue,
	kickChatQueue,
	loadChatQueue,
	removeChatQueueItem,
} from "../chat-queue.ts";
import { runChatQueue } from "../chat-queue-runner.ts";
import { routePendingChatReply } from "../chat-submit.ts";
import { removeChatTask } from "../chat-tasks.ts";
import { DEFAULT_ASSISTANT_NAME, workAgentName } from "../profile/core.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { enqueueFeedbackReview, retryFailedFeedback } from "../shui-feedback.ts";
import { DEFAULT_TIMEOUT_MINUTES, MAX_TIMEOUT_MINUTES, runDelegatedWorker } from "../shui-work-agent.ts";
import { parse, parseNow, parsePositiveInt, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

export async function runChatCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		limit: "value",
		id: "value",
		item: "value",
		text: "value",
		now: "value",
		before: "value",
		around: "value",
		query: "value",
		quote: "value",
		question: "value",
		name: "value",
		mime: "value",
		file: "value",
		attach: "multi",
		"task-id": "value",
		"reply-id": "value",
		"agent-id": "value",
		cwd: "value",
		"timeout-seconds": "value",
		"log-path": "value",
		"prompt-path": "value",
		"full-auto": "flag",
		approved: "flag",
	});
	const [action = "history"] = parsed.positionals;
	const name = service.settings.assistantName?.trim() || DEFAULT_ASSISTANT_NAME;
	if (action === "queue") {
		const queue = loadChatQueue(service.agentDir);
		out({ schema: 1, queue }, () =>
			queue.length === 0
				? "队列为空"
				: queue.map((item, index) => `${index + 1}. ${item.text || "[附件]"}`).join("\n"),
		);
		return 0;
	}
	if (action === "enqueue") {
		const message = text(parsed, "text")?.trim() ?? "";
		const attachmentIds = [
			...new Set(
				parsed
					.valuesOf("attach")
					.map((id) => id.trim())
					.filter(Boolean),
			),
		];
		if (attachmentIds.length > CHAT_ATTACHMENT_MAX_COUNT) throw new AssistantError("附件太多");
		const attachments: ChatAttachment[] = [];
		for (const id of attachmentIds) {
			const attachment = loadChatAttachment(service.agentDir, id);
			if (!attachment) throw new AssistantError(`找不到附件：${id}`);
			attachments.push(attachment);
		}
		if (!message && attachments.length === 0) throw new Error("--text 不能为空");
		const quoteId = text(parsed, "quote")?.trim();
		let quote: { id?: string; author: "user" | "shui"; text: string } | undefined;
		if (quoteId) {
			const found = allChatMessages(service.agentDir).find((entry) => entry.id === quoteId);
			if (!found) throw new AssistantError(`找不到引用的消息：${quoteId}`);
			const quoteText =
				found.text.trim() ||
				(found.attachments?.length ? `[附件：${found.attachments.map((a) => a.name).join("、")}]` : "");
			if (quoteText) quote = { id: found.id, author: found.author, text: quoteText.slice(0, 800) };
		}
		const questionId = text(parsed, "question")?.trim() || undefined;
		const result = await enqueueChatQueue(service.agentDir, {
			text: message,
			...(attachments.length ? { attachments } : {}),
			...(quote ? { quote } : {}),
			...(questionId ? { questionId } : {}),
			now: parseNow(parsed),
		});
		kickChatQueue(service.agentDir);
		out({ schema: 1, ok: true, ...result }, () => `已加入队列（共 ${result.queue.length} 条）`);
		return 0;
	}
	if (action === "queue-edit") {
		const id = (parsed.positionals[1] ?? text(parsed, "id") ?? "").trim();
		if (!id) throw new AssistantError("Usage: ton assistant chat queue-edit <id> --text <text>");
		const result = await editChatQueueItem(service.agentDir, id, text(parsed, "text") ?? "");
		if (!result.ok) throw new AssistantError("队列中没有这条消息");
		out({ schema: 1, ok: true, queue: result.queue }, () => "已更新排队消息");
		return 0;
	}
	if (action === "queue-remove") {
		const id = (parsed.positionals[1] ?? text(parsed, "id") ?? "").trim();
		if (!id) throw new AssistantError("Usage: ton assistant chat queue-remove <id>");
		const result = await removeChatQueueItem(service.agentDir, id);
		out({ schema: 1, ok: result.removed, ...result }, () => (result.removed ? "已移出队列" : "队列中没有这条消息"));
		return result.removed ? 0 : 1;
	}
	if (action === "queue-clear") {
		const result = await clearChatQueue(service.agentDir);
		out({ schema: 1, ok: true, ...result }, () => `已清空队列（${result.cleared} 条）`);
		return 0;
	}
	if (action === "queue-kick") {
		kickChatQueue(service.agentDir);
		out({ schema: 1, ok: true, queue: loadChatQueue(service.agentDir) }, () => "已启动队列发送");
		return 0;
	}
	if (action === "queue-run") {
		const result = await runChatQueue(service.agentDir, homedir());
		out({ schema: 1, ok: !result.stopped, ...result }, () =>
			result.stopped ? `队列处理停止：${result.stopped}` : `队列处理完成（${result.processed} 条）`,
		);
		return result.stopped ? 1 : 0;
	}
	if (action === "delegate-run") {
		const taskId = text(parsed, "task-id")?.trim();
		if (!taskId) throw new AssistantError("delegate-run requires --task-id");
		const promptPath = text(parsed, "prompt-path")?.trim();
		let prompt = "";
		try {
			prompt = promptPath ? readFileSync(promptPath, "utf8") : readFileSync(0, "utf8");
		} catch (error) {
			prompt = "";
			if (!promptPath)
				throw new AssistantError(`读取委派任务失败：${error instanceof Error ? error.message : String(error)}`);
		}
		if (promptPath) {
			try {
				unlinkSync(promptPath);
			} catch {
				// Prompt cleanup is best effort.
			}
		}
		const timeoutSeconds = Math.min(
			MAX_TIMEOUT_MINUTES * 60,
			parsePositiveInt(parsed, "timeout-seconds", DEFAULT_TIMEOUT_MINUTES * 60),
		);
		const cwd = text(parsed, "cwd")?.trim() || homedir();
		const logPath =
			text(parsed, "log-path")?.trim() || join(service.agentDir, "assistant", "chat-work", `${taskId}.log`);
		let worker: Awaited<ReturnType<typeof runDelegatedWorker>>;
		try {
			worker = await runDelegatedWorker({
				agentDir: service.agentDir,
				agentId: text(parsed, "agent-id")?.trim() || undefined,
				prompt,
				cwd,
				timeoutSeconds,
				logPath,
				fullAuto: parsed.has("full-auto"),
				approved: parsed.has("approved"),
			});
		} catch (error) {
			const workName = workAgentName(service.agentDir);
			worker = {
				ok: false,
				status: "worker error",
				agentId: "work",
				agentLabel: workName,
				text: `${workName}执行失败：${error instanceof Error ? error.message : String(error)}`,
			};
		}
		try {
			await postChatTaskResult(service.agentDir, {
				taskId,
				executor: worker.agentId === "ton" ? "ton" : "work",
				agentLabel: worker.agentLabel,
				text: worker.text,
				ok: worker.ok,
				now: new Date(),
			});
		} finally {
			await removeChatTask(service.agentDir, taskId);
		}
		out({ schema: 1, ok: worker.ok, status: worker.status, task_id: taskId }, () => worker.text.slice(0, 500));
		return worker.ok ? 0 : 1;
	}
	if (action === "cancel") {
		const cancelled = requestChatCancel(service.agentDir);
		out({ schema: 1, ok: true, cancelled }, () => (cancelled ? "正在停止当前回复…" : "当前没有正在进行的回复"));
		return 0;
	}
	if (action === "progress") {
		const progress = readChatProgress(service.agentDir) ?? null;
		out({ schema: 1, progress }, () =>
			progress
				? `${progress.activity || progress.phase}${progress.partialText ? `\n${progress.partialText}` : ""}`
				: "空闲",
		);
		return 0;
	}
	if (action === "history") {
		const limit = parsePositiveInt(parsed, "limit", 100);
		const before = text(parsed, "before")?.trim() || undefined;
		const around = text(parsed, "around")?.trim() || undefined;
		const now = parseNow(parsed);
		await recoverInterruptedChatTurns(service.agentDir);
		await reconcileStaleChatTasks(service.agentDir, now);
		await service.reconcileChatQuestions(now);
		const history = chatHistory(service.agentDir, {
			limit,
			now,
			...(before ? { before } : {}),
			...(around ? { around } : {}),
		});
		out(history, () =>
			history.messages.length === 0
				? "还没有对话"
				: history.messages
						.slice(-20)
						.map((message) => `${message.author === "user" ? "对方" : name}：${message.text}`)
						.join("\n"),
		);
		return 0;
	}
	if (action === "search") {
		const query = text(parsed, "query")?.trim();
		if (!query) throw new Error("Usage: ton assistant chat search --query '<text>'");
		const limit = Math.min(500, parsePositiveInt(parsed, "limit", 50));
		await service.reconcileChatQuestions(parseNow(parsed));
		const result = searchChatMessages(service.agentDir, { query, limit });
		out(result, () =>
			result.messages.length === 0
				? `没有找到包含「${query}」的对话`
				: result.messages
						.map((message) => `${message.at} ${message.author === "user" ? "对方" : name}：${message.text}`)
						.join("\n"),
		);
		return 0;
	}
	if (action === "ask") {
		const ref = parsed.positionals[1] ?? text(parsed, "item")?.trim();
		const question = text(parsed, "text")?.trim();
		if (!ref) throw new Error("Usage: ton assistant chat ask <item-id> --text '<question>'");
		if (!question) throw new Error("--text 不能为空");
		const now = parseNow(parsed);
		const result = service.note(ref, { status: "waiting_user", message: question }, now);
		const settled = await service.autoSettleHandledWechatItems(now, result.item.id);
		const latest = service.store.getItem(result.item.id);
		if (settled > 0 && latest?.state === "done" && latest.close_reason === "handled_elsewhere") {
			out(
				{ schema: 1, ok: true, item_id: result.item.id, handled_elsewhere: true },
				() => `已确认用户已在微信回复，不再发待回复问题（${result.item.title}）`,
			);
			return 0;
		}
		const message = await postChatQuestion(service.agentDir, {
			text: result.message,
			itemId: result.item.id,
			itemTitle: result.item.title,
			now,
		});
		out({ schema: 1, ok: true, item_id: result.item.id, message }, () => `已把问题发到对话（${result.item.title}）`);
		return 0;
	}
	if (action === "notice") {
		const message = text(parsed, "text")?.trim();
		if (!message) throw new Error("--text 不能为空");
		const now = parseNow(parsed);
		const result = await postShuiNotice(service.agentDir, { text: message, now });
		out({ schema: 1, ok: true, message: result }, () => `${name}：${result.text}`);
		return 0;
	}
	if (action === "upload") {
		const name = text(parsed, "name")?.trim();
		if (!name) {
			throw new Error(
				"Usage: ton assistant chat upload --name <file> [--file <path> | base64 on stdin] [--mime <mime>]",
			);
		}
		const filePath = text(parsed, "file")?.trim();
		if (!filePath && process.stdin.isTTY) throw new AssistantError("请通过 --file 或 stdin 提供文件内容");
		let data: Buffer;
		try {
			if (filePath) {
				data = readFileSync(filePath);
				if (data.length > CHAT_ATTACHMENT_MAX_BYTES) throw new Error("文件太大");
			} else {
				let raw = "";
				try {
					raw = readFileSync(0, "utf8");
				} catch {
					raw = "";
				}
				data = decodeChatAttachmentBase64(raw);
			}
		} catch (error) {
			if (error instanceof Error && error.message.includes("太大")) {
				throw new AssistantError(`文件太大（最大 ${Math.floor(CHAT_ATTACHMENT_MAX_BYTES / (1024 * 1024))} MB）`);
			}
			throw new AssistantError(error instanceof Error ? error.message : String(error));
		}
		let attachment: ChatAttachment;
		try {
			attachment = saveChatAttachment(service.agentDir, {
				name,
				mime: text(parsed, "mime")?.trim() || "",
				data,
				deviceId: "desktop",
			});
		} catch (error) {
			throw new AssistantError(error instanceof Error ? error.message : String(error));
		}
		out({ schema: 1, ok: true, attachment }, () => `已上传附件：${attachment.name}（${attachment.size} 字节）`);
		return 0;
	}
	if (action === "send") {
		const message = text(parsed, "text")?.trim() ?? "";
		const attachmentIds = [
			...new Set(
				parsed
					.valuesOf("attach")
					.map((id) => id.trim())
					.filter(Boolean),
			),
		];
		if (attachmentIds.length > CHAT_ATTACHMENT_MAX_COUNT) throw new AssistantError("附件太多");
		const attachments: ChatAttachment[] = [];
		for (const id of attachmentIds) {
			const attachment = loadChatAttachment(service.agentDir, id);
			if (!attachment) throw new AssistantError(`找不到附件：${id}`);
			attachments.push(attachment);
		}
		if (!message && attachments.length === 0) throw new Error("--text 不能为空");
		if (process.env.TON_AUTO_ITEM?.trim()) {
			throw new AssistantError(
				"后台自动任务不能以用户身份发送对话消息；请用 note 回写结果，或用 chat ask 向用户提问",
			);
		}
		const now = parseNow(parsed);
		const quoteId = text(parsed, "quote")?.trim();
		let quote: { id?: string; author: "user" | "shui"; text: string } | undefined;
		if (quoteId) {
			const found = allChatMessages(service.agentDir).find((entry) => entry.id === quoteId);
			if (!found) throw new AssistantError(`找不到引用的消息：${quoteId}`);
			const quoteText =
				found.text.trim() ||
				(found.attachments?.length ? `[附件：${found.attachments.map((a) => a.name).join("、")}]` : "");
			if (quoteText) quote = { id: found.id, author: found.author, text: quoteText.slice(0, 800) };
		}
		const questionId = text(parsed, "question")?.trim() || undefined;
		if (chatTurnActive(service.agentDir)) {
			const queued = await enqueueChatQueue(service.agentDir, {
				text: message,
				...(attachments.length > 0 ? { attachments } : {}),
				...(quote ? { quote } : {}),
				...(questionId ? { questionId } : {}),
				now,
			});
			kickChatQueue(service.agentDir);
			out({ schema: 1, ok: true, queued: true, ...queued }, () => `${name}：已排队，前面的消息处理完后发送`);
			return 0;
		}
		const routed = await routePendingChatReply(service, {
			text: message,
			...(questionId ? { questionId } : {}),
			...(quote ? { quote } : {}),
			...(attachments.length > 0 ? { attachments } : {}),
			now,
		});
		if (routed) {
			out(routed.response, () => (routed.ackText ? `${name}：${routed.ackText}` : "已回复"));
			return 0;
		}
		try {
			const result = await sendChatMessage({
				agentDir: service.agentDir,
				cwd: homedir(),
				text: message,
				...(questionId ? { questionId } : {}),
				...(attachments.length > 0 ? { attachments } : {}),
				...(quote ? { quote } : {}),
				now,
			});
			out({ schema: 1, ...result }, () => `${name}：${result.reply.text}`);
			return 0;
		} catch (error) {
			if (error instanceof Error && error.message.includes("上一条消息还在处理中")) {
				const queued = await enqueueChatQueue(service.agentDir, {
					text: message,
					...(attachments.length > 0 ? { attachments } : {}),
					...(quote ? { quote } : {}),
					...(questionId ? { questionId } : {}),
					now,
				});
				kickChatQueue(service.agentDir);
				out({ schema: 1, ok: true, queued: true, ...queued }, () => `${name}：已排队，前面的消息处理完后发送`);
				return 0;
			}
			throw error;
		}
	}
	if (action === "feedback") {
		const id = (parsed.positionals[1] ?? text(parsed, "id") ?? text(parsed, "reply-id") ?? "").trim();
		if (!id) throw new AssistantError("Usage: ton assistant chat feedback <message-id> [--text <原因>]");
		const message = loadChatMessages(service.agentDir).find((entry) => entry.id === id);
		if (!message) throw new AssistantError("消息不存在");
		const feedback = text(parsed, "text")?.trim();
		if (!feedback) throw new AssistantError("缺少反馈原因：请用 --text 写明哪里不对");
		const entry = await enqueueFeedbackReview(service.agentDir, feedback, message.text, new Date(), message.id, {
			context: feedbackContextForMessage(service.agentDir, message.id),
		});
		out({ schema: 1, ok: Boolean(entry), entry }, () => (entry ? "已记入反馈队列" : "未能写入反馈队列"));
		return entry ? 0 : 1;
	}
	if (action === "feedback-retry") {
		const id = (parsed.positionals[1] ?? text(parsed, "id") ?? text(parsed, "reply-id") ?? "").trim();
		if (!id) throw new AssistantError("Usage: ton assistant chat feedback-retry <message-id>");
		const result = await retryFailedFeedback(service.agentDir, id, new Date());
		out({ schema: 1, ...result }, () => (result.ok ? "已重新提交反馈" : (result.error ?? "重试失败")));
		return result.ok ? 0 : 1;
	}
	if (action === "task-cancel") {
		const id = (parsed.positionals[1] ?? text(parsed, "id") ?? "").trim();
		if (!id) throw new AssistantError("Usage: ton assistant chat task-cancel <task-id>");
		const result = await cancelChatTask(service.agentDir, id);
		out({ schema: 1, ok: result.cancelled, ...result }, () =>
			result.cancelled ? "已停止后台任务" : "任务不存在或已结束",
		);
		return result.cancelled ? 0 : 1;
	}
	if (action === "delete") {
		const id = text(parsed, "id")?.trim();
		if (!id) throw new AssistantError("--id 不能为空");
		const result = await deleteChatMessage(service.agentDir, id);
		out({ schema: 1, ok: result.deleted, id, deleted: result.deleted }, () =>
			result.deleted ? "已删除消息" : "消息不存在",
		);
		return result.deleted ? 0 : 1;
	}
	if (action === "clear") {
		const result = clearChat(service.agentDir);
		out({ schema: 1, ...result }, () => "已清空对话");
		return 0;
	}
	if (action === "read") {
		await service.reconcileChatQuestions(new Date());
		const result = await markChatRead(service.agentDir);
		out(result, () => "已标记为已读");
		return 0;
	}
	if (action === "unread") {
		await service.reconcileChatQuestions(new Date());
		const result = chatUnread(service.agentDir);
		out(result, () => (result.unread ? `${result.count} 条未读消息` : "没有未读消息"));
		return 0;
	}
	if (action === "archived") {
		const limit = Math.min(500, parsePositiveInt(parsed, "limit", 100));
		const messages = readArchivedChatMessages(service.agentDir, limit);
		out({ schema: 1, messages }, () =>
			messages.length === 0
				? "还没有归档消息"
				: messages.map((message) => `${message.at} ${message.author}：${message.text}`).join("\n"),
		);
		return 0;
	}
	if (action === "attachment") {
		const id = text(parsed, "id")?.trim();
		if (!id) throw new AssistantError("--id 不能为空");
		const opened = openChatAttachment(service.agentDir, id);
		if (!opened) throw new AssistantError(`找不到附件：${id}`);
		let data: string | null = null;
		if (opened.attachment.kind === "image") {
			const bytes = readFileSync(opened.filePath);
			data = `data:${opened.attachment.mime};base64,${bytes.toString("base64")}`;
		}
		out({ schema: 1, attachment: opened.attachment, data }, () =>
			data ? `图片附件：${opened.attachment.name}` : `文件附件：${opened.attachment.name}`,
		);
		return 0;
	}
	if (action === "attachment-save") {
		const id = text(parsed, "id")?.trim();
		if (!id) throw new AssistantError("--id 不能为空");
		const opened = openChatAttachment(service.agentDir, id);
		if (!opened) throw new AssistantError(`找不到附件：${id}`);
		const dir = join(homedir(), "Downloads");
		mkdirSync(dir, { recursive: true });
		const name = opened.attachment.name;
		let target = join(dir, name);
		if (existsSync(target)) {
			const dot = name.lastIndexOf(".");
			const base = dot > 0 ? name.slice(0, dot) : name;
			const ext = dot > 0 ? name.slice(dot) : "";
			for (let i = 1; existsSync(target); i += 1) {
				target = join(dir, `${base} (${i})${ext}`);
			}
		}
		copyFileSync(opened.filePath, target);
		out({ schema: 1, ok: true, path: target, attachment: opened.attachment }, () => `已保存到 ${target}`);
		return 0;
	}
	throw new Error(`unknown chat action "${action}"`);
}
