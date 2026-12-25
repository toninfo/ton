import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	activeChatTasks,
	allChatMessages,
	answerChatQuestion,
	approvalVerdict,
	chatArchiveDir,
	chatHistory,
	chatSystemPrompt,
	chatUnread,
	chatUnreadPath,
	clearChat,
	deleteChatMessage,
	markChatRead,
	markItemQuestionAnswered,
	pendingChatQuestion,
	postChatQuestion,
	postItemResult,
	postShuiNotice,
	readArchivedChatMessages,
	reconcileOpenQuestions,
	resolveItemQuestions,
	runChatTask,
	searchChatMessages,
	sendChatMessage,
} from "../src/extensions/assistant/chat.ts";
import {
	chatAttachmentFilePath,
	decodeChatAttachmentBase64,
	saveChatAttachment,
} from "../src/extensions/assistant/chat-files.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-chat-"));
	dirs.push(dir);
	return dir;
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

	it("answers directly with Shui's context and stores both turns", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		let seenSystem = "";
		let seenUser = "";
		const complete = async (system: string, user: string) => {
			seenSystem = system;
			seenUser = user;
			return JSON.stringify({ reply: "在呢，怎么了？", task: "", executor: "ton" });
		};
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "在吗",
			now,
			triageModel: "deepseek-flash",
			complete,
		});
		expect(result.reply.text).toBe("在呢，怎么了？");
		expect(result.task).toBeUndefined();
		expect(seenSystem).toBe(chatSystemPrompt(agentDir));
		expect(seenUser).toContain("对方刚刚说：\n在吗");
		expect(seenUser).toContain("固定起点");
		expect(seenUser).toContain("年龄：18 岁");
		expect(seenUser).not.toContain("亮哥");
		const history = chatHistory(agentDir);
		expect(history.messages.map((message) => [message.author, message.text])).toEqual([
			["user", "在吗"],
			["shui", "在呢，怎么了？"],
		]);
		expect(history.tasks).toEqual([]);
		expect(history.pending).toBe(false);
	});

	it("stores chat attachments and includes their paths in the prompt and task", async () => {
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
		let seenUser = "";
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "看下这些附件",
			attachments: [image, file],
			now,
			triageModel: "deepseek-flash",
			complete: async (_system, user) => {
				seenUser = user;
				return JSON.stringify({ reply: "我交给后台看看", task: "检查附件内容", executor: "ton" });
			},
			spawnTask: () => {},
		});
		expect(seenUser).toContain("截图.png");
		expect(seenUser).toContain("日志.txt");
		expect(seenUser).toContain(chatAttachmentFilePath(agentDir, image.id)!);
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
			triageModel: "deepseek-flash",
			complete: async () => JSON.stringify({ reply: "收到图片", task: "", executor: "ton" }),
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
			triageModel: "deepseek-flash",
			complete: async () => JSON.stringify({ reply: "第一句回复", task: "", executor: "ton" }),
		});
		let seenUser = "";
		const quoted = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "这句是针对第一句的",
			quote: { id: first.reply.id, author: "shui", text: first.reply.text },
			now: new Date(now.getTime() + 1000),
			triageModel: "deepseek-flash",
			complete: async (_system, user) => {
				seenUser = user;
				return JSON.stringify({ reply: "好的", task: "", executor: "ton" });
			},
		});
		expect(seenUser).toContain("对方引用了你之前的一条消息");
		expect(seenUser).toContain("第一句回复");
		expect(chatHistory(agentDir).messages.find((message) => message.id === quoted.user.id)?.quote).toEqual({
			id: first.reply.id,
			author: "shui",
			text: "第一句回复",
		});
		expect(await deleteChatMessage(agentDir, quoted.user.id)).toEqual({ deleted: true });
		expect(await deleteChatMessage(agentDir, quoted.user.id)).toEqual({ deleted: false });
		expect(chatHistory(agentDir).messages.some((message) => message.id === quoted.user.id)).toBe(false);
	});

	it("hands a diagnostic request to Ton Agent and appends its result to the chat", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 18, 10, 0);
		const spawned: string[] = [];
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "你看看 192.168.1.14 什么情况，好像报警了",
			now,
			triageModel: "deepseek-flash",
			complete: async () =>
				JSON.stringify({
					reply: "我去看看 14 怎么回事。",
					task: "只读检查 192.168.1.14 是否有报警：查看最近监控告警和关键服务状态，回报发现。",
					executor: "ton",
				}),
			spawnTask: (id) => spawned.push(id),
		});
		expect(result.task).toMatchObject({ executor: "ton", status: "queued" });
		expect(spawned).toEqual([result.task?.id]);
		let history = chatHistory(agentDir, { now });
		expect(history.tasks).toHaveLength(1);
		expect(history.tasks[0]).toMatchObject({ id: result.task?.id, status: "queued", executor: "ton" });
		expect(history.messages.at(-1)).toMatchObject({
			author: "shui",
			kind: "task_ack",
			task_id: result.task?.id,
		});

		let captured: { prompt: string; command?: unknown; cwd: string; timeoutSeconds: number } | undefined;
		const taskId = result.task?.id ?? "";
		const runResult = await runChatTask({
			agentDir,
			id: taskId,
			now: new Date(2026, 11, 18, 10, 5),
			run: async (task) => {
				captured = task;
				mkdirSync(dirname(task.logPath), { recursive: true });
				writeFileSync(task.logPath, "14 机器 CPU 正常，但磁盘告警：/data 使用率 96%。\n");
				return { ok: true, status: "ok" };
			},
		});
		expect(runResult.ok).toBe(true);
		expect(captured?.command).toBeUndefined();
		expect(captured?.cwd).toBe(agentDir);
		expect(captured?.timeoutSeconds).toBe(1200);
		expect(captured?.prompt).toContain("任务说明：");
		expect(captured?.prompt).toContain("192.168.1.14");
		expect(captured?.prompt).toContain("高风险或不可逆操作");
		expect(runResult.text).toContain("磁盘告警");
		history = chatHistory(agentDir);
		expect(history.tasks).toEqual([]);
		expect(history.messages).toHaveLength(3);
		expect(history.messages.at(-1)).toMatchObject({
			author: "shui",
			kind: "task_result",
			task_id: taskId,
			task_executor: "ton",
			task_agent: "Ton Agent",
		});
		expect(history.messages.at(-1)?.text).toContain("/data 使用率 96%");
	});

	it("runs Work Agent with auto mode and records a failed command back into the chat", async () => {
		const agentDir = setup();
		mkdirSync(join(agentDir, "assistant"), { recursive: true });
		writeFileSync(join(agentDir, "assistant", "settings.json"), JSON.stringify({ codingAgent: "claude" }));
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "帮我把 ton 的 README 改一下",
			now: new Date(2026, 11, 18, 11, 0),
			triageModel: "deepseek-flash",
			complete: async () =>
				JSON.stringify({
					reply: "行，我交给工作 Agent 去改。",
					task: "修改 /home/work/github/ton 的 README.md 中过期链接，运行检查并汇报改动。",
					executor: "work",
				}),
			spawnTask: () => {},
		});
		const taskId = result.task?.id ?? "";
		let captured: { command?: { file: string; args: string[]; promptMode?: string }; prompt: string } | undefined;
		const failed = await runChatTask({
			agentDir,
			id: taskId,
			now: new Date(2026, 11, 18, 11, 10),
			resolveAgent: () => ({
				choice: "claude",
				id: "claude",
				label: "Claude Code",
				auto: false,
				info: { id: "claude", label: "Claude Code", binary: "claude", available: true },
			}),
			run: async (task) => {
				captured = task;
				mkdirSync(dirname(task.logPath), { recursive: true });
				writeFileSync(task.logPath, "改到一半发现测试挂了。\n");
				return { ok: false, status: "exit 1", error: "exit 1" };
			},
		});
		expect(captured?.command?.file).toBe("claude");
		expect(captured?.command?.args).toContain("--permission-mode");
		expect(captured?.command?.args).toContain("auto");
		expect(captured?.command?.args).toContain(captured?.prompt);
		expect(failed.ok).toBe(false);
		expect(failed.agent).toBe("Claude Code");
		expect(failed.text).toContain("改到一半发现测试挂了。");
		expect(failed.text).toContain("后台任务未顺利完成");
		const history = chatHistory(agentDir);
		expect(activeChatTasks(agentDir)).toEqual([]);
		expect(history.messages.at(-1)).toMatchObject({
			kind: "task_result",
			task_executor: "work",
			task_agent: "Claude Code",
		});
	});

	it("reports an unavailable Work Agent as a task result instead of throwing", async () => {
		const agentDir = setup();
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "改下代码",
			now: new Date(2026, 11, 18, 12, 0),
			triageModel: "deepseek-flash",
			complete: async () =>
				JSON.stringify({ reply: "好，我让工作 Agent 去。", task: "改前端样式", executor: "work" }),
			spawnTask: () => {},
		});
		let ran = false;
		const outcome = await runChatTask({
			agentDir,
			id: result.task?.id ?? "",
			resolveAgent: () => ({
				choice: "claude",
				id: "claude",
				label: "Claude Code",
				auto: false,
				info: { id: "claude", label: "Claude Code", binary: "claude", available: false },
			}),
			run: async () => {
				ran = true;
				return { ok: true, status: "ok" };
			},
		});
		expect(ran).toBe(false);
		expect(outcome.ok).toBe(false);
		expect(outcome.text).toContain("Claude Code");
		expect(outcome.text).toContain("不可用");
		const history = chatHistory(agentDir);
		expect(history.messages.at(-1)?.kind).toBe("task_result");
		expect(history.tasks).toEqual([]);
	});

	it("accepts a plain-text reply, rejects empty input and clears history", async () => {
		const agentDir = setup();
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "你好",
			now: new Date(2026, 11, 18, 13, 0),
			triageModel: "deepseek-flash",
			complete: async () => "  嗨，我在。  ",
		});
		expect(result.reply.text).toBe("嗨，我在。");
		expect(result.reply.kind).toBeUndefined();
		await expect(
			sendChatMessage({
				agentDir,
				cwd: agentDir,
				text: "   ",
				now: new Date(),
				triageModel: "deepseek-flash",
				complete: async () => "",
			}),
		).rejects.toThrow("消息不能为空");
		clearChat(agentDir);
		expect(chatHistory(agentDir).messages).toEqual([]);
	});

	it("tracks unread Shui messages and clears them when marked read", async () => {
		const agentDir = setup();
		let reply = 0;
		const complete = async () => {
			reply += 1;
			return JSON.stringify({ reply: `回复 ${reply}`, task: "", executor: "ton" });
		};
		const send = (text: string, now: Date) =>
			sendChatMessage({ agentDir, cwd: agentDir, text, now, triageModel: "deepseek-flash", complete });
		await send("第一条", new Date(2026, 11, 18, 15, 0));
		expect(chatHistory(agentDir).unread_count).toBe(1);
		expect(chatUnread(agentDir)).toMatchObject({ count: 1, unread: true });
		await markChatRead(agentDir);
		expect(chatUnread(agentDir)).toMatchObject({ count: 0, unread: false });
		expect(JSON.parse(readFileSync(chatUnreadPath(agentDir), "utf8")).count).toBe(0);

		const withTask = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "查一下状态",
			now: new Date(2026, 11, 18, 15, 1),
			triageModel: "deepseek-flash",
			complete: async () => JSON.stringify({ reply: "我去查。", task: "只读检查状态", executor: "ton" }),
			spawnTask: () => {},
		});
		await markChatRead(agentDir);
		expect(chatUnread(agentDir).unread).toBe(false);
		await runChatTask({
			agentDir,
			id: withTask.task?.id ?? "",
			now: new Date(2026, 11, 18, 15, 2),
			run: async (task) => {
				mkdirSync(dirname(task.logPath), { recursive: true });
				writeFileSync(task.logPath, "状态正常。\n");
				return { ok: true, status: "ok" };
			},
		});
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
				triageModel: "deepseek-flash",
				complete: async () => JSON.stringify({ reply: `reply ${index}`, task: "", executor: "ton" }),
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

		// The latest page stops at the newest message and reports older history.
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
		// Paging before the oldest loaded id crosses from the active file into the archive.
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
				triageModel: "deepseek-flash",
				complete: async () =>
					JSON.stringify({
						reply: index === 0 ? "旧备份查过了" : `reply ${index}`,
						task: "",
						executor: "ton",
					}),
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

	it("lets Shui change outfit/image through a look request and reports completion", async () => {
		const agentDir = setup();
		const spawned: string[] = [];
		const result = await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "你去换一身衣服吧，青春一些的，尽量别戴眼镜",
			now: new Date(2026, 11, 18, 15, 30),
			triageModel: "deepseek-flash",
			complete: async () =>
				JSON.stringify({
					reply: "好，我去换一身青春点的，眼镜也摘掉。",
					task: "",
					executor: "ton",
					look: "青春一些的衣服，不戴眼镜，发型清爽",
				}),
			spawnTask: (id) => spawned.push(id),
		});
		expect(result.task).toMatchObject({ kind: "look", executor: "ton", status: "queued" });
		expect(spawned).toEqual([result.task?.id]);
		let history = chatHistory(agentDir, { now: new Date(2026, 11, 18, 15, 31) });
		expect(history.tasks[0]).toMatchObject({ kind: "look", status: "queued" });
		let portraitOptions: { direction?: string; fresh?: boolean } | undefined;
		let momentOptions: { look?: string; force?: boolean } | undefined;
		const done = await runChatTask({
			agentDir,
			id: result.task?.id ?? "",
			now: new Date(2026, 11, 18, 15, 35),
			portraitRefresh: async (_agentDir, options) => {
				portraitOptions = options;
				return { ok: true };
			},
			momentRefresh: async (options) => {
				momentOptions = options;
				return { ok: true, state: { outfit: "浅色卫衣，不戴眼镜" } };
			},
		});
		expect(portraitOptions?.direction).toContain("不戴眼镜");
		expect(portraitOptions?.fresh).toBe(true);
		expect(momentOptions?.look).toContain("不戴眼镜");
		expect(momentOptions?.force).toBe(true);
		expect(done.ok).toBe(true);
		expect(done.text).toContain("浅色卫衣");
		history = chatHistory(agentDir, { now: new Date(2026, 11, 18, 15, 36) });
		expect(history.tasks).toEqual([]);
		expect(history.messages.at(-1)).toMatchObject({
			author: "shui",
			kind: "look_result",
			task_id: result.task?.id,
		});
		expect(history.messages.at(-1)?.text).toContain("换好了");
	});

	it("keeps both exchanges when two messages are sent concurrently", async () => {
		const agentDir = setup();
		let replyCount = 0;
		const complete = async () => {
			await new Promise((resolve) => setTimeout(resolve, 15));
			replyCount += 1;
			return JSON.stringify({ reply: `回复 ${replyCount}`, task: "", executor: "ton" });
		};
		await Promise.all([
			sendChatMessage({
				agentDir,
				cwd: agentDir,
				text: "第一句",
				now: new Date(2026, 11, 18, 14, 0),
				triageModel: "deepseek-flash",
				complete,
			}),
			sendChatMessage({
				agentDir,
				cwd: agentDir,
				text: "第二句",
				now: new Date(2026, 11, 18, 14, 0),
				triageModel: "deepseek-flash",
				complete,
			}),
		]);
		const history = chatHistory(agentDir);
		expect(history.messages).toHaveLength(4);
		expect(history.messages.filter((message) => message.author === "user")).toHaveLength(2);
		expect(history.messages.filter((message) => message.author === "shui")).toHaveLength(2);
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
		// Settling an already settled question changes nothing.
		expect((await resolveItemQuestions(agentDir, { itemId: "itm_a", resolution: "closed", now })).updated).toBe(0);

		// An approved question is treated like an answer: its terminal result still comes back.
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

	it("keeps quoted messages and attachment paths on look tasks", async () => {
		const agentDir = setup();
		const attachment = saveChatAttachment(agentDir, {
			name: "参考.png",
			mime: "image/png",
			data: Buffer.from([1, 2, 3]),
		});
		let seenPrompt = "";
		await sendChatMessage({
			agentDir,
			cwd: agentDir,
			text: "换成这个造型",
			attachments: [attachment],
			quote: { author: "shui", text: "上次那套造型" },
			now: new Date("2026-12-20T03:00:00Z"),
			triageModel: "deepseek-flash",
			complete: async (_system, prompt) => {
				seenPrompt = prompt;
				return JSON.stringify({ reply: "好", task: "", executor: "ton", look: "换成参考图里的造型" });
			},
			spawnTask: () => {},
		});
		expect(seenPrompt).toContain("参考.png");
		const task = activeChatTasks(agentDir, new Date("2026-12-20T03:00:01Z"))[0];
		expect(task?.kind).toBe("look");
		expect(task?.prompt).toContain("上次那套造型");
		expect(task?.prompt).toContain("参考.png");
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
