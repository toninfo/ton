import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatHistory, chatUnread, postChatQuestion } from "../src/extensions/assistant/chat.ts";
import { runAssistantCommand } from "../src/extensions/assistant/cli.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";

const cleanup: string[] = [];
const services: AssistantService[] = [];

afterEach(async () => {
	delete process.env.TON_WECHAT_ARCHIVE;
	for (const service of services.splice(0)) await service.close();
	for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function localIso(hour: number, minute: number, second: number): string {
	return new Date(2026, 11, 30, hour, minute, second).toISOString();
}

function setup() {
	const archive = mkdtempSync(join(tmpdir(), "ton-wechat-auto-archive-"));
	const session = "wxid_peer__wxid_peer";
	const textDir = join(archive, "dm", session, "text");
	mkdirSync(textDir, { recursive: true });
	writeFileSync(
		join(textDir, "2026-12-30.md"),
		["[15:39:25] wxid_peer: 在吗", "[15:43:59] self_test: 已回复", "[15:44:05] wxid_peer: 好的，谢谢"].join("\n"),
		"utf8",
	);
	const agentDir = mkdtempSync(join(tmpdir(), "ton-wechat-auto-agent-"));
	mkdirSync(join(agentDir, "kb"), { recursive: true });
	writeFileSync(join(agentDir, "kb", "wechat.json"), JSON.stringify({ selfIds: ["self_test"] }), "utf8");
	process.env.TON_WECHAT_ARCHIVE = archive;
	cleanup.push(archive, agentDir);
	return { agentDir, session };
}

function candidate(session: string, overrides: Partial<Candidate> = {}): Candidate {
	return {
		id: "c1",
		server: "ton-wechat",
		stream: "wechat",
		itemKey: `wechat:dm:wxid_peer`,
		title: "回复 唐老师",
		context: "在吗",
		urgencyHint: "P2",
		observedAt: localIso(15, 44, 5),
		suggested: "none",
		payload: {
			observedAt: localIso(15, 44, 5),
			reply: {
				last_incoming_at: localIso(15, 44, 5),
				last_me_at: localIso(15, 43, 59),
			},
			refs: {
				session,
				peer: "wxid_peer",
				kind: "dm",
			},
		},
		...overrides,
	};
}

function serviceWith(agentDir: string): AssistantService {
	const service = new AssistantService({ agentDir, cwd: agentDir, spawnAuto: () => {} });
	services.push(service);
	return service;
}

function addPendingQuestion(service: AssistantService, input: Candidate, askedAt: string, title: string) {
	const store = service.store;
	const item = store.insertItem(input, new Date(askedAt));
	store.updateItem(item.id, {
		why: "需要用户确认",
		reported_at: localIso(15, 43, 8),
		auto_kind: "agent",
		needs_answer: 1,
	});
	store.setState(item.id, { to: "reported", now: new Date(askedAt), actor: "system", reason: "test" });
	store.event({
		now: new Date(localIso(15, 43, 8)),
		actor: "system",
		action: "auto_handle",
		itemId: item.id,
		detail: { kind: "agent", ok: true, observed: localIso(15, 39, 25), result: "launched" },
	});
	return { itemId: item.id, askedAt, title };
}

describe("auto settle handled WeChat questions", () => {
	it("settles a direct WeChat question when the user replied after the triggering message", async () => {
		const { agentDir, session } = setup();
		const service = serviceWith(agentDir);
		const pending = addPendingQuestion(service, candidate(session), localIso(15, 45, 47), "要不要给密码");
		await postChatQuestion(agentDir, {
			text: "给他吗？",
			itemId: pending.itemId,
			itemTitle: pending.title,
			now: new Date(pending.askedAt),
		});

		const updated = await service.reconcileChatQuestions(new Date(localIso(15, 46, 0)));
		expect(updated).toBe(1);
		const item = service.store.getItem(pending.itemId);
		expect(item?.state).toBe("done");
		expect(item?.close_reason).toBe("handled_elsewhere");
		expect(item?.needs_answer).toBe(0);
		expect(service.store.eventsForItem(pending.itemId).some((event) => event.action === "handled_elsewhere")).toBe(
			true,
		);
		const question = chatHistory(agentDir, { now: new Date(localIso(15, 46, 0)) }).messages.find(
			(message) => message.kind === "question" && message.ref_item_id === pending.itemId,
		);
		expect(question?.resolution).toBe("handled");
		expect(chatUnread(agentDir).count).toBe(0);
	});

	it("chat ask skips posting the question when the user already replied in WeChat", async () => {
		const { agentDir, session } = setup();
		const service = serviceWith(agentDir);
		const item = service.store.insertItem(candidate(session), new Date(localIso(15, 43, 8)));
		service.store.updateItem(item.id, {
			why: "需要用户确认",
			reported_at: localIso(15, 43, 8),
			auto_kind: "agent",
		});
		service.store.setState(item.id, {
			to: "reported",
			now: new Date(localIso(15, 43, 8)),
			actor: "system",
			reason: "test",
		});
		service.store.event({
			now: new Date(localIso(15, 43, 8)),
			actor: "system",
			action: "auto_handle",
			itemId: item.id,
			detail: { kind: "agent", ok: true, observed: localIso(15, 39, 25), result: "launched" },
		});
		const lines: string[] = [];
		const errors: string[] = [];
		const code = await runAssistantCommand(["chat", "ask", item.id, "--text", "给他吗？", "--json"], {
			cwd: agentDir,
			agentDir,
			service,
			log: (line) => lines.push(line),
			error: (line) => errors.push(line),
		});
		expect(code).toBe(0);
		expect(errors).toEqual([]);
		expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ ok: true, handled_elsewhere: true });
		expect(service.store.getItem(item.id)?.close_reason).toBe("handled_elsewhere");
		expect(
			chatHistory(agentDir, { now: new Date(localIso(15, 46, 0)) }).messages.filter(
				(message) => message.kind === "question",
			),
		).toHaveLength(0);
	});

	it("does not auto-settle group chats or conversations without a user reply", async () => {
		const { agentDir, session } = setup();
		const service = serviceWith(agentDir);
		const group = addPendingQuestion(
			service,
			candidate(session, {
				itemKey: "wechat:group:room",
				payload: {
					refs: { session, peer: "wxid_peer", kind: "group" },
				},
			}),
			localIso(15, 45, 47),
			"群聊",
		);
		await postChatQuestion(agentDir, {
			text: "群里怎么回？",
			itemId: group.itemId,
			itemTitle: group.title,
			now: new Date(group.askedAt),
		});
		expect(await service.reconcileChatQuestions(new Date(localIso(15, 46, 0)))).toBe(0);
		expect(service.store.getItem(group.itemId)?.needs_answer).toBe(1);
	});
});
