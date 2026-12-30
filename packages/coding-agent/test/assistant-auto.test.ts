/**
 * Auto-handled work: dispatch limits, note state transitions, the user-answer loop, workspace
 * locks, suppression learning and the bubble queue. No network and no real coding agent.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { enqueueBubble, getBubbleDir } from "../src/extensions/assistant/bubble-queue.ts";
import { chatHistory, chatUnread, postChatQuestion } from "../src/extensions/assistant/chat.ts";
import { routePendingChatReply } from "../src/extensions/assistant/chat-submit.ts";
import { runAssistantCommand } from "../src/extensions/assistant/cli.ts";
import { acquireWorkspaceLock, inspectWorkspaceLock } from "../src/extensions/assistant/locks.ts";
import { getSettingsPath } from "../src/extensions/assistant/paths.ts";
import { findRepoRoot, normalizeGitHubRepo, resolveWorkspace } from "../src/extensions/assistant/repo-match.ts";
import { AssistantError, AssistantService } from "../src/extensions/assistant/service.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import {
	addSuppression,
	candidateSuppressed,
	listSuppressions,
	ruleFromDismissal,
} from "../src/extensions/assistant/suppress.ts";
import type { Candidate, TickOutput } from "../src/extensions/assistant/types.ts";

const NOW = new Date("2026-12-04T10:00:00+08:00");
const dirs: string[] = [];
const stores: AssistantStore[] = [];
const services: AssistantService[] = [];

afterEach(async () => {
	vi.unstubAllGlobals();
	for (const service of services.splice(0)) await service.close();
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	delete process.env.TON_AUTO_ITEM;
});

function enableReplyJudge(agentDir: string, route: "answer" | "chat" = "answer"): void {
	mkdirSync(join(agentDir, "kb"), { recursive: true });
	writeFileSync(
		join(agentDir, "kb", "judge.json"),
		JSON.stringify({ enabled: true, baseUrl: "http://judge.test/v1", model: "test-judge" }),
	);
	vi.stubGlobal(
		"fetch",
		async () =>
			new Response(
				JSON.stringify({ choices: [{ message: { content: JSON.stringify({ route, reason: "test" }) } }] }),
				{
					status: 200,
					headers: { "content-type": "application/json" },
				},
			),
	);
}

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function agentDirWith(overrides: Record<string, unknown> = {}): string {
	const dir = tempDir("ton-auto-");
	mkdirSync(join(dir, "assistant"), { recursive: true });
	writeFileSync(getSettingsPath(dir), JSON.stringify({ ...defaultSettings(), ...overrides }, null, 2));
	return dir;
}

function candidate(key: string, over: Partial<Candidate> = {}): Candidate {
	return {
		id: `c-${key}`,
		server: "ton-mail",
		stream: "mail",
		itemKey: `github-actions:toninfo/ton:CI:main:${key}`,
		title: `修复 CI：toninfo/ton CI (${key})`,
		context: "构建失败",
		urgencyHint: "P1",
		observedAt: NOW.toISOString(),
		suggested: "none",
		direct: true,
		payload: {
			origin: "github-actions",
			repo: "toninfo/ton",
			workflow: "CI",
			branch: "main",
			sha: key,
			observedAt: NOW.toISOString(),
		},
		...over,
	};
}

function reportedItem(store: AssistantStore, key = "abcdef1") {
	const item = store.insertItem(candidate(key), NOW);
	store.updateItem(item.id, { why: "CI 失败", reported_at: NOW.toISOString(), auto_kind: "agent" });
	store.setState(item.id, { to: "reported", now: NOW, actor: "system", reason: "test" });
	return store.getItem(item.id)!;
}

function tickOutput(store: AssistantStore): TickOutput {
	return {
		schema: 1,
		run_id: store.startRun(new Date(), "test"),
		started_at: NOW.toISOString(),
		finished_at: NOW.toISOString(),
		trigger: "test",
		probes: {},
		model_calls: 0,
		decision: "silent",
		reason: "",
		batch: null,
		degraded: [],
		exit_code: 0,
		pending: 0,
	};
}

function serviceWith(agentDir: string, launched: string[]): AssistantService {
	const service = new AssistantService({
		agentDir,
		cwd: agentDir,
		spawnAuto: (id) => launched.push(id),
	});
	services.push(service);
	return service;
}

describe("auto dispatch", () => {
	it("launches once, retries after a failed note, and stops at the attempt limit", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);

		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toEqual([item.id]);
		expect(store.getItem(item.id)!.state).toBe("working");

		// Still running: no second launch.
		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toHaveLength(1);

		service.note(item.id, { status: "failed", message: "测试失败" }, new Date());
		expect(store.getItem(item.id)!.state).toBe("reported");
		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toHaveLength(2);

		service.note(item.id, { status: "failed", message: "还是失败" }, new Date());
		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toHaveLength(3);

		service.note(item.id, { status: "failed", message: "第三次失败" }, new Date());
		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toHaveLength(3);
	});

	it("does not consume an attempt when the wrapper was queued for a busy workspace", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);

		await service.autoHandle(tickOutput(store), NOW);
		store.event({
			now: new Date(),
			actor: "agent",
			action: "agent_note",
			itemId: item.id,
			detail: { status: "progress", message: "排队中", wrapper: true, queued: true },
		});
		store.setState(item.id, { to: "reported", now: new Date(), actor: "system", reason: "test" });
		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toHaveLength(2);
	});

	it("waits for the user when the agent asked a question, then resumes on answer", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);

		await service.autoHandle(tickOutput(store), NOW);
		service.note(item.id, { status: "waiting_user", message: "要改哪个分支？" }, new Date());
		expect(store.getItem(item.id)!.state).toBe("reported");

		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toHaveLength(1);

		service.answer(item.id, "main", new Date());
		expect(launched).toEqual([item.id, item.id]);
		expect(store.getItem(item.id)!.state).toBe("working");
	});

	it("returns the item result to chat after an answer and syncs inbox answers", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store, "abcdef1");
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);
		const run = async (args: string[]) => {
			const lines: string[] = [];
			const errors: string[] = [];
			const code = await runAssistantCommand(args, {
				cwd: agentDir,
				agentDir,
				service,
				log: (line) => lines.push(line),
				error: (line) => errors.push(line),
			});
			return { code, lines, errors };
		};
		expect((await run(["chat", "ask", item.id, "--text", "要改哪个分支？", "--json"])).code).toBe(0);
		// Answering from the inbox marks the chat question answered and records the reply.
		expect((await run(["answer", item.id, "--text", "用 main", "--json"])).code).toBe(0);
		let history = chatHistory(agentDir);
		expect(history.messages.find((message) => message.kind === "question")?.answered_at).toBeTruthy();
		expect(history.messages.at(-1)).toMatchObject({ author: "user", text: "用 main" });
		expect(history.unread_count).toBe(0);

		expect(
			(
				await run([
					"note",
					item.id,
					"--status",
					"done",
					"--message",
					"已在 main 修复并推送。",
					"--evidence",
					"commit abc1234",
					"--json",
				])
			).code,
		).toBe(0);
		history = chatHistory(agentDir);
		expect(history.messages.at(-1)).toMatchObject({
			author: "shui",
			kind: "item_result",
			ref_item_id: item.id,
			result_status: "done",
		});
		expect(history.messages.at(-1)?.text).toContain("commit abc1234");
		expect(history.unread_count).toBe(1);
	});

	it("settles a chat question when the item is approved, rejected, closed or deleted elsewhere", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);
		const run = async (args: string[]) => {
			const lines: string[] = [];
			const errors: string[] = [];
			const code = await runAssistantCommand(args, {
				cwd: agentDir,
				agentDir,
				service,
				log: (line) => lines.push(line),
				error: (line) => errors.push(line),
			});
			return { code, lines, errors };
		};

		const approved = reportedItem(store, "approve-one");
		expect((await run(["chat", "ask", approved.id, "--text", "要批准重启吗？", "--json"])).code).toBe(0);
		expect(
			(
				await run([
					"note",
					approved.id,
					"--status",
					"waiting_user",
					"--approval",
					"--message",
					"需要重启 116",
					"--json",
				])
			).code,
		).toBe(0);
		expect((await run(["approve", approved.id, "--json"])).code).toBe(0);
		let history = chatHistory(agentDir);
		expect(
			history.messages.find((message) => message.kind === "question" && message.ref_item_id === approved.id),
		).toMatchObject({ resolution: "approved" });
		expect(history.unread_count).toBe(0);
		expect(
			(
				await run([
					"note",
					approved.id,
					"--status",
					"done",
					"--message",
					"已重启",
					"--evidence",
					"systemctl ok",
					"--json",
				])
			).code,
		).toBe(0);
		history = chatHistory(agentDir);
		expect(
			history.messages.filter((message) => message.kind === "item_result" && message.ref_item_id === approved.id),
		).toHaveLength(1);
		expect(history.unread_count).toBe(1);
		expect((await run(["chat", "read", "--json"])).code).toBe(0);
		expect(chatUnread(agentDir).count).toBe(0);

		const rejected = reportedItem(store, "reject-two");
		await run(["chat", "ask", rejected.id, "--text", "要发邮件吗？", "--json"]);
		await run(["note", rejected.id, "--status", "waiting_user", "--approval", "--message", "需要发邮件", "--json"]);
		expect((await run(["reject", rejected.id, "--reason", "先不要发", "--json"])).code).toBe(0);
		history = chatHistory(agentDir);
		expect(
			history.messages.find((message) => message.kind === "question" && message.ref_item_id === rejected.id),
		).toMatchObject({ resolution: "rejected" });
		expect(history.unread_count).toBe(0);

		const closed = reportedItem(store, "closed-three");
		await run(["chat", "ask", closed.id, "--text", "还在等吗？", "--json"]);
		expect((await run(["ack", closed.id, "--state", "done", "--reason", "false_positive", "--json"])).code).toBe(0);
		history = chatHistory(agentDir);
		expect(
			history.messages.find((message) => message.kind === "question" && message.ref_item_id === closed.id),
		).toMatchObject({ resolution: "closed" });
		expect(history.unread_count).toBe(0);

		const removed = reportedItem(store, "deleted-four");
		await run(["chat", "ask", removed.id, "--text", "这个还要看看吗？", "--json"]);
		expect((await run(["delete", "item", removed.id, "--json"])).code).toBe(0);
		history = chatHistory(agentDir);
		expect(
			history.messages.find((message) => message.kind === "question" && message.ref_item_id === removed.id),
		).toMatchObject({ resolution: "deleted" });
		expect(history.unread_count).toBe(0);
	});

	it("reconciles stale chat questions on history read and across reopens", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);
		const run = async (args: string[]) => {
			const lines: string[] = [];
			const code = await runAssistantCommand(args, {
				cwd: agentDir,
				agentDir,
				service,
				log: (line) => lines.push(line),
				error: () => {},
			});
			return { code, lines };
		};

		const closed = reportedItem(store, "stale-one");
		await run(["chat", "ask", closed.id, "--text", "还在等吗？", "--json"]);
		store.setState(closed.id, { to: "done", now: new Date(), actor: "system", reason: "resolved" });
		expect(chatUnread(agentDir).count).toBe(1);
		const read = await run(["chat", "history", "--json"]);
		expect(read.code).toBe(0);
		const history = JSON.parse(read.lines.at(-1) ?? "{}") as {
			messages?: { kind?: string; ref_item_id?: string; resolution?: string }[];
			unread_count?: number;
		};
		expect(history.messages?.find((message) => message.kind === "question")?.resolution).toBe("closed");
		expect(history.unread_count).toBe(0);
		expect(chatUnread(agentDir).count).toBe(0);

		// A question from a previous occurrence must not stay open when the item reopens and asks again.
		const now = new Date();
		const reopened = reportedItem(store, "reopen-two");
		await postChatQuestion(agentDir, {
			text: "旧问题？",
			itemId: reopened.id,
			itemTitle: reopened.title,
			now: new Date(now.getTime() - 60_000),
		});
		store.setState(reopened.id, { to: "done", now, actor: "system", reason: "resolved" });
		store.setState(reopened.id, {
			to: "new",
			now: new Date(now.getTime() + 1_000),
			actor: "system",
			reason: "reopened",
			action: "reopen",
		});
		store.setState(reopened.id, {
			to: "reported",
			now: new Date(now.getTime() + 1_000),
			actor: "system",
			reason: "test",
		});
		service.note(reopened.id, { status: "waiting_user", message: "新问题？" }, new Date(now.getTime() + 2_000));
		await postChatQuestion(agentDir, {
			text: "新问题？",
			itemId: reopened.id,
			itemTitle: reopened.title,
			now: new Date(now.getTime() + 2_000),
		});
		expect(await service.reconcileChatQuestions(new Date(now.getTime() + 3_000))).toBe(1);
		const questions = chatHistory(agentDir).messages.filter(
			(message) => message.kind === "question" && message.ref_item_id === reopened.id,
		);
		expect(questions).toHaveLength(2);
		expect(questions[0]).toMatchObject({ resolution: "closed" });
		expect(questions[1]?.resolved_at).toBeUndefined();
	});

	it("routes ordinary agent questions to chat and resumes the item when answered there", async () => {
		const agentDir = agentDirWith();
		enableReplyJudge(agentDir, "answer");
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);
		const ask = async (args: string[]) => {
			const lines: string[] = [];
			const errors: string[] = [];
			const code = await runAssistantCommand(args, {
				cwd: agentDir,
				agentDir,
				service,
				log: (line) => lines.push(line),
				error: (line) => errors.push(line),
			});
			return { code, lines, errors };
		};
		const asked = await ask(["chat", "ask", item.id, "--text", "要改哪个分支？", "--json"]);
		expect(asked.code).toBe(0);
		expect(store.getItem(item.id)!.needs_answer).toBe(1);
		expect(store.getItem(item.id)!.state).toBe("reported");
		let history = chatHistory(agentDir);
		expect(history.messages.at(-1)).toMatchObject({
			author: "shui",
			kind: "question",
			ref_item_id: item.id,
			ref_title: item.title,
			text: "要改哪个分支？",
		});
		expect(history.unread_count).toBe(1);

		const replied = await ask(["chat", "send", "--text", "main", "--json"]);
		expect(replied.code).toBe(0);
		expect(launched).toEqual([item.id]);
		expect(store.getItem(item.id)!.needs_answer).toBe(0);
		expect(store.getItem(item.id)!.state).toBe("working");
		history = chatHistory(agentDir);
		expect(history.messages.at(-2)).toMatchObject({ author: "user", text: "main" });
		expect(history.messages.at(-1)).toMatchObject({
			author: "shui",
			kind: "question_ack",
			ref_item_id: item.id,
		});
	});

	it("routes a quoted reply through the reply judge and leaves thanks unanswered", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);
		const run = async (args: string[]) => {
			const lines: string[] = [];
			const errors: string[] = [];
			const code = await runAssistantCommand(args, {
				cwd: agentDir,
				agentDir,
				service,
				log: (line) => lines.push(line),
				error: (line) => errors.push(line),
			});
			return { code, lines, errors };
		};
		expect((await run(["chat", "ask", item.id, "--text", "要排除 permanent_bak 吗？", "--json"])).code).toBe(0);
		const question = chatHistory(agentDir).messages.find(
			(message) => message.kind === "question" && message.ref_item_id === item.id,
		);
		expect(question?.id).toBeTruthy();
		const quote = { id: question?.id, author: "shui" as const, text: question?.text ?? "" };
		let judged = false;
		const thanks = await routePendingChatReply(service, {
			text: "好,谢谢你",
			quote,
			now: NOW,
			judge: async () => {
				judged = true;
				return { route: "chat", reason: "只是致谢" };
			},
		});
		expect(judged).toBe(true);
		expect(thanks).toBeUndefined();
		expect(store.getItem(item.id)!.needs_answer).toBe(1);
		expect(
			chatHistory(agentDir).messages.find((message) => message.id === question?.id)?.answered_at,
		).toBeUndefined();

		enableReplyJudge(agentDir, "answer");
		const replied = await run(["chat", "send", "--text", "要，排除掉", "--quote", question?.id ?? "", "--json"]);
		expect(replied.code).toBe(0);
		expect(JSON.parse(replied.lines.at(-1) ?? "{}")).toMatchObject({ ok: true, routed: "item_answer" });
		expect(launched).toEqual([item.id]);
		expect(store.getItem(item.id)!.needs_answer).toBe(0);
		expect(store.getItem(item.id)!.state).toBe("working");
		const history = chatHistory(agentDir);
		expect(history.messages.find((message) => message.id === question?.id)?.answered_at).toBeTruthy();
		expect(history.messages.at(-2)).toMatchObject({ author: "user", text: "要，排除掉" });
	});

	it("blocks auto runs from sending user-authored chat messages or answers", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const service = serviceWith(agentDir, []);
		const run = async (args: string[]) => {
			const lines: string[] = [];
			const errors: string[] = [];
			const code = await runAssistantCommand(args, {
				cwd: agentDir,
				agentDir,
				service,
				log: (line) => lines.push(line),
				error: (line) => errors.push(line),
			});
			return { code, lines, errors };
		};
		process.env.TON_AUTO_ITEM = item.id;
		const sent = await run(["chat", "send", "--text", "冒充用户发消息", "--json"]);
		expect(sent.code).not.toBe(0);
		expect(chatHistory(agentDir).messages).toHaveLength(0);
		const answered = await run(["answer", item.id, "--text", "冒充用户回答", "--json"]);
		expect(answered.code).not.toBe(0);
		expect(store.eventsForItem(item.id).filter((event) => event.action === "answer")).toHaveLength(0);
	});

	it("answers stacked chat questions one by one from newest to oldest", async () => {
		const agentDir = agentDirWith();
		enableReplyJudge(agentDir, "answer");
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const first = reportedItem(store, "abcdef1");
		const second = reportedItem(store, "abcdef2");
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);
		const run = async (args: string[]) => {
			const lines: string[] = [];
			const errors: string[] = [];
			const code = await runAssistantCommand(args, {
				cwd: agentDir,
				agentDir,
				service,
				log: (line) => lines.push(line),
				error: (line) => errors.push(line),
			});
			return { code, lines, errors };
		};
		expect((await run(["chat", "ask", first.id, "--text", "第一个问题？", "--json"])).code).toBe(0);
		expect((await run(["chat", "ask", second.id, "--text", "第二个问题？", "--json"])).code).toBe(0);

		expect((await run(["chat", "send", "--text", "先回答第二个", "--json"])).code).toBe(0);
		expect(launched).toEqual([second.id]);
		expect(store.getItem(second.id)!.needs_answer).toBe(0);
		expect(store.getItem(first.id)!.needs_answer).toBe(1);

		expect((await run(["chat", "send", "--text", "再回答第一个", "--json"])).code).toBe(0);
		expect(launched).toEqual([second.id, first.id]);
		expect(store.getItem(first.id)!.needs_answer).toBe(0);
	});

	it("uploads chat attachments through the CLI and rejects unknown attachment ids", async () => {
		const agentDir = agentDirWith();
		const service = serviceWith(agentDir, []);
		const run = async (args: string[]) => {
			const lines: string[] = [];
			const errors: string[] = [];
			const code = await runAssistantCommand(args, {
				cwd: agentDir,
				agentDir,
				service,
				log: (line) => lines.push(line),
				error: (line) => errors.push(line),
			});
			return { code, lines, errors };
		};
		const source = join(agentDir, "日志.txt");
		writeFileSync(source, "hello attachment");
		const uploaded = await run(["chat", "upload", "--name", "日志.txt", "--file", source, "--json"]);
		expect(uploaded.code).toBe(0);
		const payload = JSON.parse(uploaded.lines.at(-1) ?? "{}") as {
			ok?: boolean;
			attachment?: { id: string; name: string; size: number; kind: string };
		};
		expect(payload.ok).toBe(true);
		expect(payload.attachment).toMatchObject({ name: "日志.txt", size: 16, kind: "file" });
		expect(existsSync(join(agentDir, "assistant", "chat-files", payload.attachment!.id, "file"))).toBe(true);

		const rejected = await run(["chat", "send", "--text", "看看", "--attach", "att-0000000000000000", "--json"]);
		expect(rejected.code).not.toBe(0);
		expect(rejected.errors.join("\n")).toContain("找不到附件");
		expect(chatHistory(agentDir).messages).toHaveLength(0);
	});

	it("starts a fresh occurrence when a closed item reopens", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);

		await service.autoHandle(tickOutput(store), NOW);
		service.note(item.id, { status: "waiting_user", message: "上一轮的问题" }, NOW);
		expect(store.getItem(item.id)!.needs_answer).toBe(1);

		// Closing the old occurrence clears the pending question.
		store.setState(item.id, { to: "done", now: NOW, actor: "system", reason: "resolved" });
		expect(store.getItem(item.id)!.needs_answer).toBe(0);
		expect(store.getItem(item.id)!.needs_approval).toBe(0);

		// The next occurrence ignores the previous waiting note and dispatches again.
		store.setState(item.id, { to: "new", now: NOW, actor: "system", reason: "reopened", action: "reopen" });
		store.setState(item.id, { to: "reported", now: NOW, actor: "system", reason: "test" });
		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toEqual([item.id, item.id]);
		expect(store.getItem(item.id)!.state).toBe("working");
		expect(store.getItem(item.id)!.needs_answer).toBe(0);

		// Attempt limits are per occurrence: exhaust this one, then reopen and run once more.
		service.note(item.id, { status: "failed", message: "第一次失败" }, NOW);
		await service.autoHandle(tickOutput(store), NOW);
		service.note(item.id, { status: "failed", message: "第二次失败" }, NOW);
		await service.autoHandle(tickOutput(store), NOW);
		service.note(item.id, { status: "failed", message: "第三次失败" }, NOW);
		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toHaveLength(4);

		service.note(item.id, { status: "waiting_user", message: "请确认删除", approval: true }, NOW);
		expect(store.getItem(item.id)!.needs_approval).toBe(1);
		store.setState(item.id, { to: "done", now: NOW, actor: "system", reason: "resolved" });
		expect(store.getItem(item.id)!.needs_approval).toBe(0);
		store.setState(item.id, { to: "new", now: NOW, actor: "system", reason: "reopened", action: "reopen" });
		store.setState(item.id, { to: "reported", now: NOW, actor: "system", reason: "test" });
		await service.autoHandle(tickOutput(store), NOW);
		expect(launched).toHaveLength(5);
		expect(store.getItem(item.id)!.needs_approval).toBe(0);
	});

	it("does not let a previous occurrence's live agent block a reopened retry", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const launched: string[] = [];
		const service = serviceWith(agentDir, launched);

		await service.autoHandle(tickOutput(store), NOW);
		service.beat(item.id, NOW);
		store.setState(item.id, { to: "done", now: NOW, actor: "system", reason: "resolved" });
		store.setState(item.id, { to: "new", now: NOW, actor: "system", reason: "reopened", action: "reopen" });
		store.setState(item.id, { to: "reported", now: NOW, actor: "system", reason: "test" });
		const result = (await service.retry(item.id, new Date(NOW.getTime() + 60_000))) as { ok: boolean };
		expect(result.ok).toBe(true);
		expect(launched).toEqual([item.id, item.id]);
	});

	it("does not mark a closed item as waiting for an answer or approval", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const service = serviceWith(agentDir, []);
		store.setState(item.id, { to: "done", now: NOW, actor: "system", reason: "user" });
		service.note(item.id, { status: "waiting_user", message: "迟到的提问", approval: true }, NOW);
		expect(store.getItem(item.id)!.needs_answer).toBe(0);
		expect(store.getItem(item.id)!.needs_approval).toBe(0);
	});

	it("tracks unread pending items and clears them when the inbox is read", async () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const first = reportedItem(store, "unread-a");
		expect(store.visibleCounts()).toMatchObject({ pending: 1, pending_unread: 1 });
		store.markInboxRead(NOW);
		expect(store.visibleCounts()).toMatchObject({ pending: 1, pending_unread: 0 });
		const newer = reportedItem(store, "unread-b");
		store.updateItem(newer.id, { reported_at: new Date(NOW.getTime() + 60_000).toISOString() });
		expect(store.visibleCounts()).toMatchObject({ pending: 2, pending_unread: 1 });

		const service = serviceWith(agentDir, []);
		const run = async (args: string[]) => {
			const lines: string[] = [];
			const code = await runAssistantCommand(args, {
				cwd: agentDir,
				agentDir,
				service,
				log: (line) => lines.push(line),
				error: () => {},
			});
			return { code, json: JSON.parse(lines.at(-1) ?? "{}") as { counts?: Record<string, number> } };
		};
		const before = await run(["inbox", "--json"]);
		expect(before.code).toBe(0);
		expect(before.json.counts?.pending_unread).toBe(1);
		const after = await run(["inbox", "--read", "--json"]);
		expect(after.code).toBe(0);
		expect(after.json.counts).toMatchObject({ pending: 2, pending_unread: 0 });
		expect(first.id).toBeTruthy();
	});

	it("requires evidence before an auto run may claim done", () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		writeFileSync(join(agentDir, "assistant", "placeholder"), "");
		const service = serviceWith(agentDir, []);
		process.env.TON_AUTO_ITEM = item.id;
		expect(() => service.note(item.id, { status: "done", message: "改好了" }, new Date())).toThrow(AssistantError);
		const result = service.note(
			item.id,
			{ status: "done", message: "改好了", evidence: "npm run check; commit abc1234" },
			new Date(),
		);
		expect(result.evidence).toContain("abc1234");
		expect(store.getItem(item.id)!.state).toBe("done");
	});
});

describe("verification note", () => {
	it("keeps the item in the inbox while waiting", () => {
		const agentDir = agentDirWith();
		const store = AssistantStore.open(agentDir);
		stores.push(store);
		const item = reportedItem(store);
		const service = serviceWith(agentDir, []);
		store.setState(item.id, { to: "working", now: NOW, actor: "system", reason: "test" });
		service.note(
			item.id,
			{ status: "verifying", message: "等 CI", evidence: "https://example.test/run" },
			new Date(),
		);
		expect(store.getItem(item.id)!.state).toBe("reported");
	});
});

describe("workspace locks", () => {
	it("serializes a workspace and clears after release", async () => {
		const agentDir = agentDirWith();
		const workspace = tempDir("ton-ws-");
		const first = await acquireWorkspaceLock(agentDir, workspace, "item-1", 50);
		expect(first).toBeDefined();
		expect(inspectWorkspaceLock(agentDir, workspace)?.itemId).toBe("item-1");
		const second = await acquireWorkspaceLock(agentDir, workspace, "item-2", 100);
		expect(second).toBeUndefined();
		first!.release();
		expect(inspectWorkspaceLock(agentDir, workspace)).toBeUndefined();
		const third = await acquireWorkspaceLock(agentDir, workspace, "item-3", 50);
		expect(third).toBeDefined();
		third!.release();
	});
});

describe("repository matching", () => {
	it("normalizes remotes and matches only an exact origin", () => {
		expect(normalizeGitHubRepo("git@github.com:TonInfo/Ton.git")).toBe("toninfo/ton");
		expect(normalizeGitHubRepo("https://github.com/toninfo/ton")).toBe("toninfo/ton");
		const root = tempDir("ton-repos-");
		const repo = join(root, "some-random-name");
		mkdirSync(repo, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: repo });
		execFileSync("git", ["remote", "add", "origin", "git@github.com:toninfo/ton.git"], { cwd: repo });
		const other = join(root, "ton");
		mkdirSync(other, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: other });
		execFileSync("git", ["remote", "add", "origin", "git@github.com:someone/else.git"], { cwd: other });
		expect(findRepoRoot([root], "toninfo/ton")).toBe(repo);
		const resolved = resolveWorkspace(
			{
				repoRoots: [root],
				workspaces: [{ path: repo, remotes: ["toninfo/ton"], keywords: [] }],
			},
			{ repo: "toninfo/ton" },
			"",
		);
		expect(resolved?.path).toBe(repo);
		expect(resolved?.how).toBe("remote");
	});
});

describe("suppression learning", () => {
	it("stores a not-mine repo rule and filters matching candidates", () => {
		const agentDir = agentDirWith();
		const added = addSuppression(agentDir, { source: "ton-mail", repo: "toninfo/ton" });
		expect(added).toBeDefined();
		expect(listSuppressions(agentDir)).toHaveLength(1);
		expect(candidateSuppressed(listSuppressions(agentDir), candidate("abcdef1"))).toBe(true);
		expect(
			candidateSuppressed(
				listSuppressions(agentDir),
				candidate("abcdef1", { payload: { origin: "github-actions", repo: "owner/other" } }),
			),
		).toBe(false);
	});

	it("learns a peer rule from a memory task's nested refs", () => {
		const refs = { peer: "群_1@chatroom__1@chatroom" };
		const rule = ruleFromDismissal("ton-memory", "群消息", { refs });
		expect(rule).toEqual({ source: "ton-memory", peer: refs.peer, note: "不是我的事" });
		const suppressed = candidateSuppressed([{ ...rule!, id: "sup_1", createdAt: NOW.toISOString() }], {
			server: "ton-memory",
			title: "群消息",
			context: "",
			payload: { refs },
		});
		expect(suppressed).toBe(true);
	});
});

describe("bubble queue", () => {
	it("writes one JSON file per queued bubble", () => {
		const agentDir = agentDirWith();
		enqueueBubble(agentDir, { id: "itm_1", title: "开始处理" });
		const files = readdirSync(getBubbleDir(agentDir)).filter((name) => name.endsWith(".json"));
		expect(files).toHaveLength(1);
		expect(existsSync(join(getBubbleDir(agentDir), files[0]))).toBe(true);
	});
});
