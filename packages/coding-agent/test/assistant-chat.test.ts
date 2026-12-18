import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	activeChatTasks,
	CHAT_SYSTEM,
	chatHistory,
	clearChat,
	runChatTask,
	sendChatMessage,
} from "../src/extensions/assistant/chat.ts";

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
		expect(seenSystem).toBe(CHAT_SYSTEM);
		expect(seenUser).toContain("对方刚刚说：\n在吗");
		expect(seenUser).toContain("你的设定");
		expect(seenUser).not.toContain("亮哥");
		const history = chatHistory(agentDir);
		expect(history.messages.map((message) => [message.author, message.text])).toEqual([
			["user", "在吗"],
			["shui", "在呢，怎么了？"],
		]);
		expect(history.tasks).toEqual([]);
		expect(history.pending).toBe(false);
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
});
