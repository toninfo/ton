import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	allChatMessages,
	answerChatQuestion,
	approvalVerdict,
	cancelChatTask,
	chatArchiveDir,
	chatHistory,
	chatStatePath,
	chatUnread,
	chatUnreadPath,
	clearChat,
	deleteChatMessage,
	markChatRead,
	markItemQuestionAnswered,
	pendingChatQuestion,
	postChatQuestion,
	postChatTaskResult,
	postItemResult,
	postShuiNotice,
	readArchivedChatMessages,
	reconcileOpenQuestions,
	reconcileStaleChatTasks,
	recoverInterruptedChatTurns,
	resolveItemQuestions,
	searchChatMessages,
	seedMessagesForAgent,
	sendChatMessage,
} from "../src/extensions/assistant/chat.ts";
import { decodeChatAttachmentBase64, saveChatAttachment } from "../src/extensions/assistant/chat-files.ts";
import { requestChatCancel } from "../src/extensions/assistant/chat-progress.ts";
import {
	clearChatQueue,
	editChatQueueItem,
	enqueueChatQueue,
	loadChatQueue,
	removeChatQueueItem,
	takeNextChatQueueItem,
} from "../src/extensions/assistant/chat-queue.ts";
import { runChatQueue } from "../src/extensions/assistant/chat-queue-runner.ts";
import { submitUserChatMessage } from "../src/extensions/assistant/chat-submit.ts";
import { chatTaskState, registerChatTask } from "../src/extensions/assistant/chat-tasks.ts";
import { acquireNamedLock } from "../src/extensions/assistant/locks.ts";
import type { ShuiAgentTurnOptions } from "../src/extensions/assistant/shui-agent.ts";
import { ShuiAgentCancelledError } from "../src/extensions/assistant/shui-agent-session.ts";
import { loadFeedbackQueue } from "../src/extensions/assistant/shui-feedback.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-chat-"));
	dirs.push(dir);
	return dir;
}

function fakeTurn(reply: string) {
	return async (): Promise<{ reply: string }> => ({ reply });
}

describe("assistant chat", () => {
	it("appends a Shui-authored away notice without calling the model", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		const message = await postShuiNotice(agentDir, { text: "你离开电脑时有 1 条新提醒", now });
		expect(message).toMatchObject({ author: "shui", text: "你离开电脑时有 1 条新提醒" });
		const history = chatHistory(agentDir, { now });
		expect(history.messages).toHaveLength(1);
		expect(history.messages[0]).toMatchObject({ author: "shui", text: "你离开电脑时有 1 条新提醒" });
	});

	it("stores a stopped turn when the running chat is cancelled", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		const pending = sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "帮我查一下",
			now,
			agentTurn: async (options: ShuiAgentTurnOptions) => {
				await new Promise<void>((resolve) => {
					if (options.signal?.aborted) return resolve();
					options.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				throw new ShuiAgentCancelledError();
			},
		});
		let cancelled = false;
		for (let attempt = 0; attempt < 50 && !cancelled; attempt += 1) {
			cancelled = requestChatCancel(agentDir);
			if (!cancelled) await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(cancelled).toBe(true);
		const result = await pending;
		expect(result.user.text).toBe("帮我查一下");
		expect(result.reply.text).toBe("已停止。");
		const history = chatHistory(agentDir);
		expect(history.messages.map((message) => [message.author, message.text])).toEqual([
			["user", "帮我查一下"],
			["shui", "已停止。"],
		]);
	});

	it("stores, edits, removes and drains the server-side chat queue", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		const first = await enqueueChatQueue(agentDir, { text: "第一条排队", now });
		expect(chatHistory(agentDir).queue.map((item) => item.text)).toEqual(["第一条排队"]);
		await enqueueChatQueue(agentDir, { text: "第二条排队", now });
		const edited = await editChatQueueItem(agentDir, first.item.id, "改过的第一条");
		expect(edited.ok).toBe(true);
		expect(edited.queue.map((item) => item.text)).toEqual(["改过的第一条", "第二条排队"]);
		const removed = await removeChatQueueItem(agentDir, first.item.id);
		expect(removed.removed).toBe(true);
		expect(loadChatQueue(agentDir).map((item) => item.text)).toEqual(["第二条排队"]);
		expect((await takeNextChatQueueItem(agentDir))?.text).toBe("第二条排队");
		expect(loadChatQueue(agentDir)).toEqual([]);
		await enqueueChatQueue(agentDir, { text: "待清空", now });
		expect(await clearChatQueue(agentDir)).toMatchObject({ cleared: 1, queue: [] });
	});

	it("auto-enqueues a message when another chat turn is active", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		const lock = await acquireNamedLock(agentDir, "shui-chat-turn", { kind: "test" }, 0, 60_000);
		expect(lock).toBeDefined();
		const previous = process.env.TON_CHAT_QUEUE_RUNNER;
		process.env.TON_CHAT_QUEUE_RUNNER = "1";
		try {
			let sent = 0;
			const response = await submitUserChatMessage({
				agentDir,
				text: "另一台设备发的",
				now,
				sendChat: async () => {
					sent += 1;
					throw new Error("should not send directly");
				},
			});
			expect(response).toMatchObject({ ok: true, queued: true });
			expect(sent).toBe(0);
			expect(loadChatQueue(agentDir).map((item) => item.text)).toEqual(["另一台设备发的"]);
		} finally {
			if (previous === undefined) delete process.env.TON_CHAT_QUEUE_RUNNER;
			else process.env.TON_CHAT_QUEUE_RUNNER = previous;
			lock?.release();
		}
	});

	it("retries remaining queued turns after a failure, capped", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		for (const text of ["第一条", "第二条"]) await enqueueChatQueue(agentDir, { text, now });
		let calls = 0;
		const sleeps: number[] = [];
		const result = await runChatQueue(agentDir, agentDir, {
			submit: async () => {
				calls += 1;
				return calls === 1 ? { failed: true } : { ok: true };
			},
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(result.processed).toBe(2);
		expect(sleeps).toEqual([60_000]);
		expect(loadChatQueue(agentDir)).toEqual([]);
	});

	it("compresses long task_result messages into model seed context", () => {
		const long = `开头${"中间内容".repeat(500)}结尾`;
		const seed = seedMessagesForAgent([
			{ id: "cm-1", at: "2026-12-18T10:00:00Z", author: "shui", text: long, kind: "task_result" },
			{
				id: "cm-2",
				at: "2026-12-18T10:01:00Z",
				author: "shui",
				text: "[claude-code:unrecognized_model] x",
				kind: "task_result",
			},
		]);
		expect(seed).toHaveLength(1);
		expect(seed[0]?.text).toContain("开头");
		expect(seed[0]?.text).toContain("结尾");
		expect(seed[0]?.text.length).toBeLessThan(long.length);
	});

	it("drains the server queue in order and requeues on failure", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		await enqueueChatQueue(agentDir, { text: "第一条", now });
		await enqueueChatQueue(agentDir, { text: "第二条", now });
		const processed: string[] = [];
		const result = await runChatQueue(agentDir, agentDir, {
			submit: async (item) => {
				processed.push(item.text);
				return { ok: true };
			},
		});
		expect(result).toEqual({ processed: 2 });
		expect(processed).toEqual(["第一条", "第二条"]);
		expect(loadChatQueue(agentDir)).toEqual([]);

		await enqueueChatQueue(agentDir, { text: "会失败", now });
		await enqueueChatQueue(agentDir, { text: "留着", now });
		const failed = await runChatQueue(agentDir, agentDir, {
			submit: async () => {
				throw new Error("模型挂了");
			},
		});
		expect(failed).toMatchObject({ processed: 0, stopped: "模型挂了" });
		expect(loadChatQueue(agentDir).map((item) => item.text)).toEqual(["会失败", "留着"]);
	});

	it("keeps 60-minute delegated tasks alive past the old 45-minute mark and expires them after timeout + margin", () => {
		const started = new Date(2026, 11, 18, 10, 0);
		const task = {
			id: "ct-long",
			at: started.toISOString(),
			kind: "task" as const,
			status: "running" as const,
			executor: "work" as const,
			started_at: started.toISOString(),
			user_text: "长任务",
			timeout_seconds: 3600,
			pid: process.pid,
		};
		expect(chatTaskState(task, started.getTime() + 46 * 60_000)).toBe("alive");
		expect(chatTaskState(task, started.getTime() + 60 * 60_000)).toBe("alive");
		expect(chatTaskState(task, started.getTime() + 62 * 60_000 + 1_000)).toBe("expired");
	});

	it("reconciles dead background tasks and cancels running ones", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		await registerChatTask(agentDir, {
			id: "ct-dead",
			at: "2026-12-01T00:00:00.000Z",
			kind: "task",
			status: "running",
			executor: "work",
			started_at: "2026-12-01T00:00:00.000Z",
			user_text: "掉线的任务",
			agent: "Claude Code",
		});
		expect(await reconcileStaleChatTasks(agentDir, now)).toEqual({ failed: 1 });
		const history = chatHistory(agentDir);
		expect(history.tasks).toEqual([]);
		expect(history.messages.at(-1)).toMatchObject({
			kind: "task_result",
			task_id: "ct-dead",
			text: expect.stringContaining("没有正常回写结果"),
		});

		await registerChatTask(agentDir, {
			id: "ct-cancel",
			at: now.toISOString(),
			kind: "task",
			status: "running",
			executor: "work",
			started_at: now.toISOString(),
			user_text: "要取消的任务",
			agent: "Claude Code",
		});
		const cancelled = await cancelChatTask(agentDir, "ct-cancel", now);
		expect(cancelled.cancelled).toBe(true);
		expect(chatHistory(agentDir).messages.at(-1)).toMatchObject({
			kind: "task_result",
			task_id: "ct-cancel",
			text: expect.stringContaining("已停止后台任务"),
		});
		expect(chatHistory(agentDir).tasks).toEqual([]);
	});

	it("appends a background task result once and marks it unread", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		const posted = await postChatTaskResult(agentDir, {
			taskId: "ct-1",
			executor: "work",
			agentLabel: "Claude Code",
			text: "工作 Agent（Claude Code）已完成：\n查清了",
			ok: true,
			now,
		});
		expect(posted.posted).toBe(true);
		const history = chatHistory(agentDir);
		expect(history.messages).toHaveLength(1);
		expect(history.messages[0]).toMatchObject({
			kind: "task_result",
			task_id: "ct-1",
			task_executor: "work",
			task_agent: "Claude Code",
			text: expect.stringContaining("查清了"),
		});
		expect(history.unread_count).toBe(1);
		const duplicate = await postChatTaskResult(agentDir, {
			taskId: "ct-1",
			executor: "work",
			agentLabel: "Claude Code",
			text: "重复",
			ok: true,
			now,
		});
		expect(duplicate.posted).toBe(false);
		expect(chatHistory(agentDir).messages).toHaveLength(1);
	});

	it("saves the user message while the turn runs and recovers interrupted turns", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		let release: (() => void) | undefined;
		const pending = sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "慢慢查",
			now,
			agentTurn: async () => {
				await new Promise<void>((resolve) => {
					release = () => resolve();
				});
				return { reply: "查好了" };
			},
		});
		for (let attempt = 0; attempt < 50 && !release; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		const live = chatHistory(agentDir).messages;
		expect(live).toHaveLength(1);
		expect(live[0]).toMatchObject({ author: "user", text: "慢慢查", pending: true });
		release?.();
		await pending;
		const done = chatHistory(agentDir).messages;
		expect(done.map((message) => [message.author, message.text, message.pending])).toEqual([
			["user", "慢慢查", undefined],
			["shui", "查好了", undefined],
		]);

		const crashDir = setup();
		mkdirSync(join(crashDir, "assistant"), { recursive: true });
		writeFileSync(
			chatStatePath(crashDir),
			JSON.stringify({
				schema: 1,
				messages: [
					{
						id: "cm-crash",
						at: now.toISOString(),
						author: "user",
						text: "上次中断了",
						pending: true,
					},
				],
			}),
		);
		expect(await recoverInterruptedChatTurns(crashDir)).toEqual({ recovered: 1 });
		const recovered = chatHistory(crashDir).messages;
		expect(recovered).toHaveLength(1);
		expect(recovered[0]).toMatchObject({ interrupted: true });
		expect(recovered[0]?.pending).toBeUndefined();
	});

	it("keeps the user message and replies with the failure reason when the agent turn fails", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 28, 19, 13);
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "为什么还没好",
			now,
			agentTurn: async () => {
				throw new Error("Shui 处理超时（300 秒）");
			},
		});
		expect(result.failed).toBe(true);
		expect(result.user.text).toBe("为什么还没好");
		expect(result.reply.author).toBe("shui");
		expect(result.reply.text).toContain("这次没处理完：Shui 处理超时（300 秒）");
		expect(result.reply.text).toContain("你的消息已经保留");
		const history = chatHistory(agentDir);
		expect(history.messages.map((message) => [message.author, message.text])).toEqual([
			["user", "为什么还没好"],
			["shui", result.reply.text],
		]);
		// Failed turns must not be queued as user-feedback reviews.
		expect(loadFeedbackQueue(agentDir)).toEqual([]);
	});

	it("stores both turns from Shui's agent turn", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		let seenPrompt = "";
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "在吗",
			now,
			agentTurn: async (options: ShuiAgentTurnOptions) => {
				seenPrompt = options.prompt;
				return { reply: "在呢，怎么了？" };
			},
		});
		expect(seenPrompt).toBe("在吗");
		expect(result.reply.text).toBe("在呢，怎么了？");
		const history = chatHistory(agentDir);
		expect(history.messages.map((message) => [message.author, message.text])).toEqual([
			["user", "在吗"],
			["shui", "在呢，怎么了？"],
		]);
		expect(history.tasks).toEqual([]);
		expect(history.pending).toBe(false);
	});

	it("stores chat attachments and includes their paths in the agent prompt", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 25, 10, 0);
		const image = saveChatAttachment(agentDir, {
			name: "截图.png",
			mime: "image/png",
			data: Buffer.from([1, 2, 3]),
			deviceId: "dev-1",
		});
		const file = saveChatAttachment(agentDir, {
			name: "日志.txt",
			mime: "text/plain",
			data: Buffer.from("hello"),
			deviceId: "dev-1",
		});
		let seenPrompt = "";
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "看下这些附件",
			attachments: [image, file],
			now,
			agentTurn: async (options: ShuiAgentTurnOptions) => {
				seenPrompt = options.prompt;
				return { reply: "我看看" };
			},
		});
		expect(seenPrompt).toContain("截图.png");
		expect(seenPrompt).toContain("日志.txt");
		expect(result.user.attachments).toEqual([image, file]);
		expect(chatHistory(agentDir).messages.find((message) => message.id === result.user.id)?.attachments).toEqual([
			image,
			file,
		]);

		const onlyFiles = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "",
			attachments: [image],
			now: new Date(now.getTime() + 1000),
			agentTurn: fakeTurn("收到图片"),
		});
		expect(onlyFiles.user.text).toBe("");
		expect(onlyFiles.user.attachments?.[0]?.id).toBe(image.id);
	});

	it("decodes base64 upload payloads from plain text and data URLs", () => {
		expect(decodeChatAttachmentBase64("aGVsbG8=").toString("utf8")).toBe("hello");
		expect(decodeChatAttachmentBase64("data:image/png;base64,aGVs\nbG8=").toString("utf8")).toBe("hello");
		expect(() => decodeChatAttachmentBase64("   ")).toThrow("文件为空");
		expect(() => decodeChatAttachmentBase64("not base64!")).toThrow("文件内容格式不正确");
	});

	it("stores quoted replies and lets a message be deleted", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 25, 11, 0);
		const first = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "先看第一句",
			now,
			agentTurn: fakeTurn("第一句回复"),
		});
		let seenPrompt = "";
		const quoted = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "这句是针对第一句的",
			quote: { id: first.reply.id, author: "shui", text: first.reply.text },
			now: new Date(now.getTime() + 1000),
			agentTurn: async (options: ShuiAgentTurnOptions) => {
				seenPrompt = options.prompt;
				return { reply: "好的" };
			},
		});
		expect(seenPrompt).toContain("第一句回复");
		expect(chatHistory(agentDir).messages.find((message) => message.id === quoted.user.id)?.quote).toEqual({
			id: first.reply.id,
			author: "shui",
			text: "第一句回复",
		});
		expect(await deleteChatMessage(agentDir, quoted.user.id)).toEqual({ deleted: true });
		expect(await deleteChatMessage(agentDir, quoted.user.id)).toEqual({ deleted: false });
		expect(chatHistory(agentDir).messages.some((message) => message.id === quoted.user.id)).toBe(false);
	});

	it("rejects empty input and clears history", async () => {
		const agentDir = setup();
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "你好",
			now: new Date(2026, 11, 18, 13, 0),
			agentTurn: fakeTurn("嗨，我在。"),
		});
		expect(result.reply.text).toBe("嗨，我在。");
		expect(result.reply.kind).toBeUndefined();
		await expect(
			sendChatMessage({
				agentDir,
				cwd: agentDir,
				text: "   ",
				now: new Date(),
				agentTurn: fakeTurn(""),
			}),
		).rejects.toThrow("消息不能为空");
		clearChat(agentDir);
		expect(chatHistory(agentDir).messages).toEqual([]);
	});

	it("tracks unread Shui messages and clears them when marked read", async () => {
		const agentDir = setup();
		const send = (text: string, now: Date) =>
			sendChatMessage({ agentDir, cwd: agentDir, text, now, agentTurn: fakeTurn("回复") });
		await send("第一条", new Date(2026, 11, 18, 15, 0));
		expect(chatHistory(agentDir).unread_count).toBe(1);
		expect(chatUnread(agentDir)).toMatchObject({ count: 1, unread: true });
		await markChatRead(agentDir);
		expect(chatUnread(agentDir)).toMatchObject({ count: 0, unread: false });
		expect(JSON.parse(readFileSync(chatUnreadPath(agentDir), "utf8")).count).toBe(0);

		await postShuiNotice(agentDir, { text: "系统通知", now: new Date(2026, 11, 18, 15, 2) });
		expect(chatUnread(agentDir)).toMatchObject({ count: 1, unread: true });
		expect(JSON.parse(readFileSync(chatUnreadPath(agentDir), "utf8")).count).toBe(1);
		await markChatRead(agentDir);
		expect(chatUnread(agentDir)).toMatchObject({ count: 0, unread: false });
	});

	it("keeps older pending questions answerable after a newer one is answered", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 16, 0);
		const first = await postChatQuestion(agentDir, {
			text: "第一件事要改哪个分支？",
			itemId: "itm_first",
			itemTitle: "第一件事",
			now,
		});
		const second = await postChatQuestion(agentDir, {
			text: "第二件事要不要重启？",
			itemId: "itm_second",
			itemTitle: "第二件事",
			now,
		});
		const open = new Set(["itm_first", "itm_second"]);
		const isPending = (itemId: string) => open.has(itemId);
		expect(pendingChatQuestion(agentDir, isPending)?.id).toBe(second.id);

		await answerChatQuestion({
			agentDir,
			questionMessageId: second.id,
			itemId: "itm_second",
			itemTitle: "第二件事",
			text: "先不重启",
			now,
		});
		open.delete("itm_second");
		expect(pendingChatQuestion(agentDir, isPending)?.id).toBe(first.id);

		await answerChatQuestion({
			agentDir,
			questionMessageId: first.id,
			itemId: "itm_first",
			itemTitle: "第一件事",
			text: "改 main",
			now,
		});
		open.delete("itm_first");
		expect(pendingChatQuestion(agentDir, isPending)).toBeUndefined();
		const history = chatHistory(agentDir);
		expect(
			history.messages.filter((message) => message.kind === "question").every((message) => message.answered_at),
		).toBe(true);
		expect(history.messages.filter((message) => message.kind === "question_ack")).toHaveLength(2);
	});

	it("auto-archives older messages once the active conversation is full", async () => {
		const agentDir = setup();
		const base = Date.parse("2026-12-18T01:00:00.000Z");
		for (let index = 0; index < 41; index++) {
			await sendChatMessage({
				agentDir,
				cwd: agentDir,
				text: `message ${index}`,
				now: new Date(base + index * 1000),
				agentTurn: fakeTurn(`reply ${index}`),
			});
		}
		const history = chatHistory(agentDir, { limit: 200 });
		expect(history.messages).toHaveLength(82);
		expect(history.messages[0]?.text).toBe("message 0");
		expect(history.messages.at(-1)?.text).toBe("reply 40");
		expect(history.total).toBe(82);
		expect(history.has_more).toBe(false);
		const archived = readArchivedChatMessages(agentDir, 100);
		expect(archived.map((message) => message.text)).toEqual(["message 0", "reply 0"]);
		expect(existsSync(chatArchiveDir(agentDir))).toBe(true);
		expect(allChatMessages(agentDir)).toHaveLength(82);

		const latest = chatHistory(agentDir, { limit: 10 });
		expect(latest.messages.map((message) => message.text)).toEqual([
			"message 36",
			"reply 36",
			"message 37",
			"reply 37",
			"message 38",
			"reply 38",
			"message 39",
			"reply 39",
			"message 40",
			"reply 40",
		]);
		expect(latest.total).toBe(82);
		expect(latest.has_more).toBe(true);
		const older = chatHistory(agentDir, { limit: 5, before: latest.messages[0]?.id });
		expect(older.messages.map((message) => message.text)).toEqual([
			"reply 33",
			"message 34",
			"reply 34",
			"message 35",
			"reply 35",
		]);
		expect(older.has_more).toBe(true);
		const fromStart = chatHistory(agentDir, { limit: 200, before: latest.messages[0]?.id });
		expect(fromStart.messages).toHaveLength(72);
		expect(fromStart.messages[0]?.text).toBe("message 0");
		expect(fromStart.has_more).toBe(false);
		const midpoint = allChatMessages(agentDir).find((message) => message.text === "message 20");
		const around = chatHistory(agentDir, { limit: 10, around: midpoint?.id });
		expect(around.messages).toHaveLength(10);
		expect(around.messages[0]?.text).toBe("reply 17");
		expect(around.messages.at(-1)?.text).toBe("message 22");
		expect(around.messages.some((message) => message.id === midpoint?.id)).toBe(true);
		expect(around.has_more).toBe(true);
		const aroundStart = chatHistory(agentDir, { limit: 10, around: allChatMessages(agentDir)[0]?.id });
		expect(aroundStart.messages[0]?.text).toBe("message 0");
		expect(aroundStart.messages.at(-1)?.text).toBe("reply 4");
		expect(aroundStart.has_more).toBe(false);
	});

	it("searches the whole conversation, including archived messages and item titles", async () => {
		const agentDir = setup();
		const base = Date.parse("2026-12-18T01:00:00.000Z");
		for (let index = 0; index < 41; index++) {
			await sendChatMessage({
				agentDir,
				cwd: agentDir,
				text: index === 0 ? "查一下 MySQL 备份" : `message ${index}`,
				now: new Date(base + index * 1000),
				agentTurn: fakeTurn(index === 0 ? "旧备份查过了" : `reply ${index}`),
			});
		}
		const archivedMatch = searchChatMessages(agentDir, { query: "mysql" });
		expect(archivedMatch.total).toBe(1);
		expect(archivedMatch.messages[0]).toMatchObject({ author: "user", text: "查一下 MySQL 备份" });
		const limited = searchChatMessages(agentDir, { query: "MESSAGE", limit: 3 });
		expect(limited.total).toBe(40);
		expect(limited.messages.map((message) => message.text)).toEqual(["message 38", "message 39", "message 40"]);
		expect(searchChatMessages(agentDir, { query: "   " })).toEqual({ schema: 1, query: "", messages: [], total: 0 });
		await postChatQuestion(agentDir, {
			text: "要现在重启吗？",
			itemId: "itm_title",
			itemTitle: "修复构建",
			now: new Date(base + 60_000),
		});
		const titleMatch = searchChatMessages(agentDir, { query: "修复构建" });
		expect(titleMatch.total).toBe(1);
		expect(titleMatch.messages[0]).toMatchObject({ kind: "question", ref_item_id: "itm_title" });
	});

	it("syncs answers made outside chat and posts the item result once", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 19, 10, 0);
		await postChatQuestion(agentDir, { text: "要改哪个分支？", itemId: "itm_q", itemTitle: "修复构建", now });
		expect(chatUnread(agentDir)).toMatchObject({ count: 1, unread: true });

		const marked = await markItemQuestionAnswered(agentDir, {
			itemId: "itm_q",
			text: "用 main",
			now: new Date(now.getTime() + 60_000),
		});
		expect(marked.updated).toBe(true);
		let history = chatHistory(agentDir);
		expect(history.messages.find((message) => message.kind === "question")?.answered_at).toBeTruthy();
		expect(history.messages.at(-1)).toMatchObject({ author: "user", text: "用 main" });
		expect(history.unread_count).toBe(0);
		expect((await markItemQuestionAnswered(agentDir, { itemId: "itm_q", text: "重复", now })).updated).toBe(false);
		expect(chatHistory(agentDir).messages).toHaveLength(2);

		const posted = await postItemResult(agentDir, {
			itemId: "itm_q",
			status: "done",
			message: "已在 main 修复并推送，测试通过。",
			evidence: "npm run check; abc1234",
			now: new Date(now.getTime() + 120_000),
		});
		expect(posted.posted).toBe(true);
		history = chatHistory(agentDir);
		expect(history.messages.at(-1)).toMatchObject({
			author: "shui",
			kind: "item_result",
			ref_item_id: "itm_q",
			ref_title: "修复构建",
			result_status: "done",
		});
		expect(history.messages.at(-1)?.text).toContain("测试通过");
		expect(history.messages.at(-1)?.text).toContain("abc1234");
		expect(history.unread_count).toBe(1);

		const duplicate = await postItemResult(agentDir, {
			itemId: "itm_q",
			status: "done",
			message: "已在 main 修复并推送，测试通过。",
			evidence: "npm run check; abc1234",
			now: new Date(now.getTime() + 150_000),
		});
		expect(duplicate.posted).toBe(false);
		expect(chatHistory(agentDir).messages).toHaveLength(3);

		const retried = await postItemResult(agentDir, {
			itemId: "itm_q",
			status: "failed",
			message: "又挂了",
			now: new Date(now.getTime() + 180_000),
		});
		expect(retried.posted).toBe(true);
		await markChatRead(agentDir);
		expect(chatUnread(agentDir)).toMatchObject({ count: 0, unread: false });
	});

	it("settles a question when the item is approved, rejected, closed or deleted elsewhere", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 20, 12, 0);
		await postChatQuestion(agentDir, { text: "要批准重启吗？", itemId: "itm_a", itemTitle: "重启服务", now });
		await postChatQuestion(agentDir, { text: "另一个问题？", itemId: "itm_b", itemTitle: "另一件事", now });
		expect(chatUnread(agentDir)).toMatchObject({ count: 2, unread: true });

		const approved = await resolveItemQuestions(agentDir, {
			itemId: "itm_a",
			resolution: "approved",
			now: new Date(now.getTime() + 60_000),
		});
		expect(approved.updated).toBe(1);
		let history = chatHistory(agentDir);
		expect(history.messages.find((message) => message.ref_item_id === "itm_a")).toMatchObject({
			resolution: "approved",
		});
		expect(history.messages.find((message) => message.ref_item_id === "itm_a")?.resolved_at).toBeTruthy();
		expect(history.unread_count).toBe(1);
		expect(pendingChatQuestion(agentDir, (itemId) => itemId === "itm_a" || itemId === "itm_b")?.ref_item_id).toBe(
			"itm_b",
		);
		expect((await resolveItemQuestions(agentDir, { itemId: "itm_a", resolution: "closed", now })).updated).toBe(0);

		const approvedResult = await postItemResult(agentDir, {
			itemId: "itm_a",
			status: "done",
			message: "重启完成。",
			now: new Date(now.getTime() + 120_000),
		});
		expect(approvedResult.posted).toBe(true);

		expect((await resolveItemQuestions(agentDir, { itemId: "itm_b", resolution: "rejected", now })).updated).toBe(1);
		expect(
			(
				await postItemResult(agentDir, {
					itemId: "itm_b",
					status: "blocked",
					message: "没有执行",
					now,
				})
			).posted,
		).toBe(false);
		history = chatHistory(agentDir);
		expect(history.messages.find((message) => message.ref_item_id === "itm_b")).toMatchObject({
			resolution: "rejected",
		});
	});

	it("mirrors an external approval decision into chat with a quote", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 20, 14, 0);
		const question = await postChatQuestion(agentDir, {
			text: "要执行高风险操作吗？",
			itemId: "itm_approve",
			itemTitle: "高风险操作",
			now,
		});
		const resolved = await resolveItemQuestions(agentDir, {
			itemId: "itm_approve",
			resolution: "approved",
			now: new Date(now.getTime() + 60_000),
			reply: { text: "同意，以后这类直接放行" },
		});
		expect(resolved.updated).toBe(1);
		let history = chatHistory(agentDir);
		expect(history.messages.find((message) => message.id === question.id)?.resolution).toBe("approved");
		expect(history.messages.at(-1)).toMatchObject({
			author: "user",
			text: "同意，以后这类直接放行",
			ref_item_id: "itm_approve",
			ref_title: "高风险操作",
		});
		expect(history.messages.at(-1)?.quote).toMatchObject({ id: question.id, author: "shui" });
		// Already settled: a repeated call must not append another decision message.
		await resolveItemQuestions(agentDir, {
			itemId: "itm_approve",
			resolution: "approved",
			now: new Date(now.getTime() + 120_000),
			reply: { text: "同意" },
		});
		history = chatHistory(agentDir);
		expect(history.messages.filter((message) => message.author === "user")).toHaveLength(1);
	});

	it("reconciles only the open questions its resolver reports as stale", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 20, 13, 0);
		await postChatQuestion(agentDir, { text: "第一件事？", itemId: "itm_one", itemTitle: "第一件", now });
		await postChatQuestion(agentDir, { text: "第二件事？", itemId: "itm_two", itemTitle: "第二件", now });
		await postChatQuestion(agentDir, { text: "第三件事？", itemId: "itm_three", itemTitle: "第三件", now });

		const result = await reconcileOpenQuestions(
			agentDir,
			(itemId) => (itemId === "itm_one" ? "approved" : itemId === "itm_two" ? "closed" : undefined),
			new Date(now.getTime() + 60_000),
		);
		expect(result.updated).toBe(2);
		const history = chatHistory(agentDir);
		expect(history.messages.find((message) => message.ref_item_id === "itm_one")?.resolution).toBe("approved");
		expect(history.messages.find((message) => message.ref_item_id === "itm_two")?.resolution).toBe("closed");
		expect(history.messages.find((message) => message.ref_item_id === "itm_three")?.resolved_at).toBeUndefined();
		expect(history.unread_count).toBe(1);
		expect(pendingChatQuestion(agentDir, () => true)?.ref_item_id).toBe("itm_three");
	});

	it("parses approval replies conservatively", () => {
		expect(approvalVerdict("同意")).toBe("approve");
		expect(approvalVerdict("好的")).toBe("approve");
		expect(approvalVerdict("拒绝")).toBe("reject");
		expect(approvalVerdict("不同意")).toBe("reject");
		expect(approvalVerdict("我还没同意，先看看")).toBeNull();
		expect(approvalVerdict("我不太同意")).toBeNull();
		expect(approvalVerdict("先等等再说")).toBeNull();
		expect(approvalVerdict("No problem, go ahead")).toBe("approve");
		expect(approvalVerdict("no")).toBe("reject");
	});

	it("returns an empty page for an unknown before cursor", async () => {
		const agentDir = setup();
		await postShuiNotice(agentDir, { text: "一", now: new Date("2026-12-20T01:00:00Z") });
		await postShuiNotice(agentDir, { text: "二", now: new Date("2026-12-20T01:01:00Z") });
		const page = chatHistory(agentDir, { limit: 10, before: "cm-missing-cursor" });
		expect(page.messages).toEqual([]);
		expect(page.has_more).toBe(false);
		expect(page.total).toBe(2);
	});

	it("deletes and answers messages that already moved to the archive", async () => {
		const agentDir = setup();
		const base = Date.parse("2026-12-20T02:00:00.000Z");
		const question = await postChatQuestion(agentDir, {
			text: "归档后的问题？",
			itemId: "itm_arch",
			itemTitle: "归档测试",
			now: new Date(base),
		});
		const firstNotice = await postShuiNotice(agentDir, { text: "old-notice", now: new Date(base + 1000) });
		for (let index = 0; index < 82; index++) {
			await postShuiNotice(agentDir, { text: `notice ${index}`, now: new Date(base + 2000 + index * 1000) });
		}
		const archived = readArchivedChatMessages(agentDir, 20);
		expect(archived.some((message) => message.id === question.id)).toBe(true);
		expect(archived.some((message) => message.id === firstNotice.id)).toBe(true);

		expect((await deleteChatMessage(agentDir, firstNotice.id)).deleted).toBe(true);
		expect(allChatMessages(agentDir).some((message) => message.id === firstNotice.id)).toBe(false);

		const answered = await answerChatQuestion({
			agentDir,
			questionMessageId: question.id,
			itemId: "itm_arch",
			itemTitle: "归档测试",
			text: "同意",
			now: new Date(base + 200_000),
		});
		expect(answered.ack.kind).toBe("question_ack");
		expect(allChatMessages(agentDir).find((message) => message.id === question.id)?.answered_at).toBeTruthy();
	});

	it("does not post an item result unless a chat question was answered", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 19, 11, 0);
		const noQuestion = await postItemResult(agentDir, { itemId: "itm_none", status: "done", message: "做完了", now });
		expect(noQuestion.posted).toBe(false);
		expect(chatHistory(agentDir).messages).toEqual([]);

		await postChatQuestion(agentDir, { text: "要重启吗？", itemId: "itm_wait", itemTitle: "重启服务", now });
		const unanswered = await postItemResult(agentDir, { itemId: "itm_wait", status: "done", message: "做完了", now });
		expect(unanswered.posted).toBe(false);

		const question = chatHistory(agentDir).messages.find((message) => message.kind === "question");
		await answerChatQuestion({
			agentDir,
			questionMessageId: question?.id ?? "",
			itemId: "itm_wait",
			itemTitle: "重启服务",
			text: "先别重启",
			now,
		});
		const posted = await postItemResult(agentDir, {
			itemId: "itm_wait",
			status: "blocked",
			message: "需要你确认窗口时间",
			now,
		});
		expect(posted.posted).toBe(true);
		expect(chatHistory(agentDir).messages.at(-1)?.result_status).toBe("blocked");
	});
});
