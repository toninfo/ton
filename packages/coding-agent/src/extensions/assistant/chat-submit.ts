/** Shared user-reply submission for desktop CLI and LAN web: pending questions/approvals route to inbox items. */

import { homedir } from "node:os";
import {
	allChatMessages,
	answerChatQuestion,
	approvalVerdict,
	type ChatMessage,
	type ChatQuote,
	chatTurnActive,
	loadChatMessages,
	pendingChatQuestion,
	sendChatMessage,
} from "./chat.ts";
import type { ChatAttachment } from "./chat-files.ts";
import { enqueueChatQueue, kickChatQueue } from "./chat-queue.ts";
import { judgePendingReply, type PendingReplyJudgeResult } from "./pending-reply-judge.ts";
import { AssistantError, AssistantService } from "./service.ts";

export interface PendingChatRouteResult {
	response: Record<string, unknown>;
	ackText: string;
}

/**
 * If the latest conversation has an open inbox question, route this reply as its answer (or approval)
 * instead of starting a new chat task. Returns undefined when the message is ordinary chat.
 */
export async function routePendingChatReply(
	service: AssistantService,
	input: {
		text: string;
		questionId?: string;
		quote?: ChatQuote;
		attachments?: ChatAttachment[];
		now: Date;
		judge?: (input: {
			question: string;
			itemTitle?: string;
			text: string;
		}) => Promise<PendingReplyJudgeResult | undefined>;
	},
): Promise<PendingChatRouteResult | undefined> {
	await service.reconcileChatQuestions(input.now);
	if (input.questionId) {
		const candidate = allChatMessages(service.agentDir).find(
			(message) => message.id === input.questionId && message.kind === "question",
		);
		// Shui's own pi tool-approval questions are handled by sendChatMessage, not inbox items.
		if (candidate && !candidate.ref_item_id) return undefined;
	}
	const isPending = (itemId: string): boolean => {
		try {
			const item = service.requireItem(itemId);
			return (
				(item.needs_answer === 1 || item.needs_approval === 1) && item.state !== "done" && item.state !== "deleted"
			);
		} catch {
			return false;
		}
	};
	const quotedQuestion =
		!input.questionId && input.quote?.id
			? allChatMessages(service.agentDir).find(
					(message) =>
						message.id === input.quote?.id &&
						message.kind === "question" &&
						Boolean(message.ref_item_id) &&
						!message.answered_at &&
						!message.resolved_at,
				)
			: undefined;
	if (!input.questionId && !quotedQuestion && (input.quote || (input.attachments?.length ?? 0) > 0)) return undefined;
	let question: ChatMessage | undefined;
	if (input.questionId) {
		const found = allChatMessages(service.agentDir).find(
			(message) => message.id === input.questionId && message.kind === "question",
		);
		if (!found || !found.ref_item_id) throw new AssistantError("找不到要回答的问题");
		if (found.answered_at || found.resolved_at || found.resolution) {
			throw new AssistantError("这条问题已经处理过了");
		}
		if (!isPending(found.ref_item_id)) throw new AssistantError("这条问题已经处理过了");
		question = found;
	} else if (quotedQuestion) {
		if (!quotedQuestion.ref_item_id || !isPending(quotedQuestion.ref_item_id)) return undefined;
		question = quotedQuestion;
	} else {
		question = pendingChatQuestion(service.agentDir, isPending);
	}
	if (!question?.ref_item_id) return undefined;
	const item = service.requireItem(question.ref_item_id);
	if (item.needs_approval === 1) {
		const verdict = approvalVerdict(input.text);
		if (!verdict) return undefined;
		if (verdict === "approve") await service.approve(item.id, input.now, "user", { announceChat: false });
		else await service.reject(item.id, input.text, input.now, "user", { announceChat: false });
		const answered = await answerChatQuestion({
			agentDir: service.agentDir,
			questionMessageId: question.id,
			itemId: question.ref_item_id,
			itemTitle: question.ref_title ?? "",
			text: input.text,
			now: input.now,
			ackText: verdict === "approve" ? "已同意，开始执行。" : "已拒绝。",
		});
		return {
			response: {
				schema: 1,
				ok: true,
				routed: "approval",
				verdict,
				item_id: question.ref_item_id,
				...answered,
			},
			ackText: answered.ack.text,
		};
	}
	if (!input.questionId) {
		const judged = input.judge
			? await input.judge({ question: question.text, itemTitle: item.title, text: input.text })
			: await judgePendingReply(service.agentDir, {
					question: question.text,
					itemTitle: item.title,
					reply: input.text,
				});
		if (!judged || judged.route !== "answer") return undefined;
	}
	service.answer(question.ref_item_id, input.text, input.now);
	const answered = await answerChatQuestion({
		agentDir: service.agentDir,
		questionMessageId: question.id,
		itemId: question.ref_item_id,
		itemTitle: question.ref_title ?? "",
		text: input.text,
		now: input.now,
	});
	return {
		response: { schema: 1, ok: true, routed: "item_answer", item_id: question.ref_item_id, ...answered },
		ackText: answered.ack.text,
	};
}

export interface SubmitUserChatMessageOptions {
	agentDir: string;
	text: string;
	questionId?: string;
	attachments?: ChatAttachment[];
	quote?: ChatQuote;
	now: Date;
	cwd?: string;
	sendChat?: typeof sendChatMessage;
	serviceOptions?: { spawnAuto?: (itemId: string) => void };
	/** When false, a busy chat turn is reported as an error instead of being queued. */
	queueWhenBusy?: boolean;
	judge?: (input: {
		question: string;
		itemTitle?: string;
		text: string;
	}) => Promise<PendingReplyJudgeResult | undefined>;
}

/** Route pending answers/approvals, otherwise hand the message to the normal chat LLM/task pipeline. */
export async function submitUserChatMessage(options: SubmitUserChatMessageOptions): Promise<Record<string, unknown>> {
	const sendChat = options.sendChat ?? sendChatMessage;
	const cwd = options.cwd ?? homedir();
	const enqueueIfBusy = async (): Promise<Record<string, unknown>> => {
		const queued = await enqueueChatQueue(options.agentDir, {
			text: options.text,
			...(options.attachments?.length ? { attachments: options.attachments } : {}),
			...(options.quote ? { quote: options.quote } : {}),
			...(options.questionId ? { questionId: options.questionId } : {}),
			now: options.now,
		});
		kickChatQueue(options.agentDir);
		return { schema: 1, ok: true, queued: true, item: queued.item, queue: queued.queue };
	};
	if (options.queueWhenBusy !== false && chatTurnActive(options.agentDir)) return enqueueIfBusy();
	const quotedOpenQuestion = options.quote?.id
		? allChatMessages(options.agentDir).some(
				(message) =>
					message.id === options.quote?.id &&
					message.kind === "question" &&
					Boolean(message.ref_item_id) &&
					!message.answered_at &&
					!message.resolved_at,
			)
		: false;
	const hasOpenQuestion =
		Boolean(options.questionId) ||
		quotedOpenQuestion ||
		(!options.quote &&
			(options.attachments?.length ?? 0) === 0 &&
			loadChatMessages(options.agentDir).some(
				(message) =>
					message.kind === "question" &&
					Boolean(message.ref_item_id) &&
					!message.answered_at &&
					!message.resolved_at,
			));
	if (hasOpenQuestion) {
		const service = new AssistantService({
			agentDir: options.agentDir,
			cwd,
			...(options.serviceOptions ?? {}),
		});
		try {
			const routed = await routePendingChatReply(service, {
				text: options.text,
				...(options.questionId ? { questionId: options.questionId } : {}),
				...(options.quote ? { quote: options.quote } : {}),
				...(options.attachments?.length ? { attachments: options.attachments } : {}),
				...(options.judge ? { judge: options.judge } : {}),
				now: options.now,
			});
			if (routed) return routed.response;
		} finally {
			await service.close();
		}
	}
	try {
		const result = await sendChat({
			agentDir: options.agentDir,
			cwd,
			text: options.text,
			...(options.questionId ? { questionId: options.questionId } : {}),
			...(options.attachments?.length ? { attachments: options.attachments } : {}),
			...(options.quote ? { quote: options.quote } : {}),
			now: options.now,
		});
		return { ...result };
	} catch (error) {
		if (options.queueWhenBusy !== false && error instanceof Error && error.message.includes("上一条消息还在处理中")) {
			return enqueueIfBusy();
		}
		throw error;
	}
}
