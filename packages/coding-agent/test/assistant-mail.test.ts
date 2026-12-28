import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { autoTaskPrompt } from "../src/extensions/assistant/auto.ts";
import {
	describeMailAccounts,
	normalizeAssistantMailBody,
	sendAssistantMail,
} from "../src/extensions/assistant/mail.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { SYSTEM_PROMPT } from "../src/extensions/assistant/triage.ts";
import type { Candidate, ItemRow } from "../src/extensions/assistant/types.ts";

const NOW = new Date("2026-12-16T10:00:00+08:00");
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface CapturedMail {
	from: string;
	rcpt: string[];
	data: string;
}

async function fakeSmtp(): Promise<{ port: number; mails: CapturedMail[] }> {
	const mails: CapturedMail[] = [];
	const server: Server = createServer((socket: Socket) => {
		let buffer = "";
		let inData = false;
		let data = "";
		let current: CapturedMail = { from: "", rcpt: [], data: "" };
		socket.write("220 test ESMTP\r\n");
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			for (;;) {
				if (inData) {
					const end = buffer.indexOf("\r\n.\r\n");
					if (end < 0) return;
					data += buffer.slice(0, end);
					buffer = buffer.slice(end + 5);
					current.data = data.replace(/\.\./g, ".");
					mails.push(current);
					current = { from: "", rcpt: [], data: "" };
					data = "";
					inData = false;
					socket.write("250 2.0.0 queued\r\n");
					continue;
				}
				const nl = buffer.indexOf("\n");
				if (nl < 0) return;
				const line = buffer.slice(0, nl).replace(/\r$/, "");
				buffer = buffer.slice(nl + 1);
				const upper = line.toUpperCase();
				if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
					socket.write("250-test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n");
				} else if (upper.startsWith("AUTH PLAIN")) {
					socket.write("235 2.7.0 Authentication successful\r\n");
				} else if (upper.startsWith("MAIL FROM:")) {
					current.from = line.slice(10).replace(/[<>]/g, "").trim();
					socket.write("250 2.1.0 OK\r\n");
				} else if (upper.startsWith("RCPT TO:")) {
					current.rcpt.push(line.slice(8).replace(/[<>]/g, "").trim());
					socket.write("250 2.1.5 OK\r\n");
				} else if (upper === "DATA") {
					inData = true;
					socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
				} else if (upper === "QUIT") {
					socket.write("221 2.0.0 Bye\r\n");
					socket.end();
				} else {
					socket.write("250 OK\r\n");
				}
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no address");
	cleanup.push(
		() =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	);
	return { port: address.port, mails };
}

function tempAgentDir(port: number): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-mail-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "assistant"), { recursive: true });
	mkdirSync(join(dir, "kb"), { recursive: true });
	writeFileSync(
		join(dir, "kb", "collectors.json"),
		JSON.stringify({
			email: [
				{
					name: "work",
					host: "imap.example.test",
					port: 993,
					user: "sender@example.test",
					smtpHost: "127.0.0.1",
					smtpPort: port,
					smtpSecure: false,
					fromName: "Shui",
					defaultSend: true,
					tls: true,
				},
			],
		}),
	);
	writeFileSync(
		join(dir, "kb", "collector-secrets.json"),
		JSON.stringify({ email: { passwords: { "sender@example.test": "secret-pass" } } }),
	);
	return dir;
}

function candidate(): Candidate {
	return {
		id: "c1",
		server: "ton-memory",
		stream: "tasks",
		itemKey: "task:1",
		title: "等待上游同事确认接口",
		context: "接口变更尚未回复",
		urgencyHint: "P2",
		observedAt: NOW.toISOString(),
		suggested: "none",
		payload: { title: "等待上游同事确认接口", body: "部署被上游接口变更卡住" },
	};
}

describe("assistant outbound mail", () => {
	it("lists sendable accounts without exposing secrets", async () => {
		const { port } = await fakeSmtp();
		const dir = tempAgentDir(port);
		const accounts = describeMailAccounts(dir);
		expect(accounts).toHaveLength(1);
		expect(accounts[0]).toMatchObject({
			name: "work",
			user: "sender@example.test",
			smtpHost: "127.0.0.1",
			smtpPort: port,
			smtpSecure: false,
			fromName: "Shui",
			hasPassword: true,
			defaultSend: true,
			usable: true,
		});
		expect(JSON.stringify(accounts)).not.toContain("secret-pass");
	});

	it("sends a UTF-8 mail and blocks duplicate reminders", async () => {
		const { port, mails } = await fakeSmtp();
		const dir = tempAgentDir(port);
		process.env.TON_SMTP_ALLOW_PLAINTEXT = "1";
		cleanup.push(() => {
			delete process.env.TON_SMTP_ALLOW_PLAINTEXT;
		});
		const store = AssistantStore.open(dir);
		cleanup.push(() => store.close());
		const item: ItemRow = store.insertItem(candidate(), NOW);
		store.updateItem(item.id, { why: "等待上游同事", reported_at: NOW.toISOString(), auto_kind: "agent" });

		const first = await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				cc: "lead@example.test",
				subject: "提醒：接口变更确认待回复",
				body: "你好，\n\n想提醒一下接口变更确认还等你回复，方便时看一下，谢谢。\n\n高亮的特助",
				itemId: item.id,
				dedupeKey: "task:1:colleague",
				reason: "内部同事，语气客气，仅提醒",
			},
			NOW,
		);
		expect(first.ok).toBe(true);
		expect(first.duplicate).toBeFalsy();
		expect(first.messageId).toMatch(/^<.+@example\.test>$/);
		expect(mails).toHaveLength(1);
		expect(mails[0]!.from).toBe("sender@example.test");
		expect(mails[0]!.rcpt).toEqual(["colleague@example.test", "lead@example.test", "sender@example.test"]);
		expect(first.cc).toEqual(["lead@example.test", "sender@example.test"]);
		expect(mails[0]!.data).toContain("Message-ID:");
		const decoded = Buffer.from(mails[0]!.data.split("\r\n\r\n")[1]!.replace(/\r\n/g, "").trim(), "base64").toString(
			"utf8",
		);
		expect(decoded).toContain("想提醒一下接口变更确认还等你回复");

		const second = await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				subject: "接口变更确认提醒",
				body: "另一封内容略有不同的提醒",
				itemId: item.id,
			},
			new Date(NOW.getTime() + 15 * 60_000),
		);
		expect(second.ok).toBe(false);
		expect(second.duplicate).toBe(true);
		expect(second.existing?.subject).toBe("提醒：接口变更确认待回复");
		expect(mails).toHaveLength(1);

		const events = store.eventsForItem(item.id).filter((event) => event.action === "mail_sent");
		expect(events).toHaveLength(1);
		expect(store.recentOutboundMail(10)).toHaveLength(1);
	});

	it("auto-CCs the owner and avoids duplicating it when the owner is already a recipient", async () => {
		const { port, mails } = await fakeSmtp();
		const dir = tempAgentDir(port);
		process.env.TON_SMTP_ALLOW_PLAINTEXT = "1";
		cleanup.push(() => {
			delete process.env.TON_SMTP_ALLOW_PLAINTEXT;
		});
		const store = AssistantStore.open(dir);
		cleanup.push(() => store.close());
		const result = await sendAssistantMail(
			dir,
			store,
			{
				to: "sender@example.test",
				subject: "自测邮件",
				body: "仅发给本人，不应重复抄送。",
				reason: "低风险自测",
			},
			NOW,
		);
		expect(result.ok).toBe(true);
		expect(result.to).toEqual(["sender@example.test"]);
		expect(result.cc).toEqual([]);
		expect(mails[0]!.rcpt).toEqual(["sender@example.test"]);
	});

	it("suppresses similar subjects to the same recipient across items but allows a different topic", async () => {
		const { port, mails } = await fakeSmtp();
		const dir = tempAgentDir(port);
		process.env.TON_SMTP_ALLOW_PLAINTEXT = "1";
		cleanup.push(() => {
			delete process.env.TON_SMTP_ALLOW_PLAINTEXT;
		});
		const store = AssistantStore.open(dir);
		cleanup.push(() => store.close());
		await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				subject: "提醒：192.168.1.16 磁盘空间即将耗尽",
				body: "检测到 192.168.1.16 磁盘使用率过高，请关注。",
				reason: "内部资源提醒",
			},
			NOW,
		);
		const duplicate = await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				subject: "192.168.1.16 磁盘余量提醒",
				body: "机器 192.168.1.16 磁盘快满了。",
				reason: "内部资源提醒",
			},
			new Date(NOW.getTime() + 3600_000),
		);
		expect(duplicate.ok).toBe(false);
		expect(duplicate.duplicate).toBe(true);
		expect(mails).toHaveLength(1);

		const different = await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				subject: "部署窗口协调：支付服务灰度",
				body: "想确认周五的部署窗口是否方便。",
				reason: "内部同步",
			},
			new Date(NOW.getTime() + 2 * 3600_000),
		);
		expect(different.ok).toBe(true);
		expect(mails).toHaveLength(2);

		await sendAssistantMail(
			dir,
			store,
			{
				to: "ops@example.test",
				subject: "资源使用情况同步",
				body: "注意 10.20.30.40 这台机器内存偏高。",
				reason: "内部提醒",
			},
			new Date(NOW.getTime() + 3 * 3600_000),
		);
		const sameHost = await sendAssistantMail(
			dir,
			store,
			{
				to: "ops@example.test",
				subject: "机器内存告警",
				body: "10.20.30.40 内存快用完了，请留意。",
				reason: "内部提醒",
			},
			new Date(NOW.getTime() + 4 * 3600_000),
		);
		expect(sameHost.ok).toBe(false);
		expect(sameHost.duplicate).toBe(true);
	});

	it("allows normal email replies without breaking duplicate reminders", async () => {
		const { port, mails } = await fakeSmtp();
		const dir = tempAgentDir(port);
		process.env.TON_SMTP_ALLOW_PLAINTEXT = "1";
		cleanup.push(() => {
			delete process.env.TON_SMTP_ALLOW_PLAINTEXT;
		});
		const store = AssistantStore.open(dir);
		cleanup.push(() => store.close());
		const sent = await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				subject: "提醒：接口确认待回复",
				body: "你好，接口确认还等你回复，方便时看一下。",
				reason: "内部提醒",
			},
			NOW,
		);
		expect(sent.ok).toBe(true);

		const reply = await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				subject: "Re: 提醒：接口确认待回复",
				body: "补充一下具体数据：共 309 条，分布在 5 家企业。",
				reply: true,
				inReplyTo: "<orig-123@example.test>",
				reason: "正常邮件回复",
			},
			new Date(NOW.getTime() + 3600_000),
		);
		expect(reply.ok).toBe(true);
		expect(reply.reply).toBe(true);
		expect(reply.inReplyTo).toBe("<orig-123@example.test>");
		expect(mails).toHaveLength(2);
		expect(mails[1]!.data).toContain("In-Reply-To: <orig-123@example.test>");
		expect(mails[1]!.data).toContain("References: <orig-123@example.test>");

		const sameReply = await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				subject: "Re: 提醒：接口确认待回复",
				body: "同一封回复重新发送",
				reply: true,
				inReplyTo: "<orig-123@example.test>",
			},
			new Date(NOW.getTime() + 2 * 3600_000),
		);
		expect(sameReply.ok).toBe(false);
		expect(sameReply.duplicate).toBe(true);
		expect(mails).toHaveLength(2);

		const prefixedReply = await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				subject: "回复：接口确认待回复",
				body: "另一封正常回复。",
				reason: "正常邮件回复",
			},
			new Date(NOW.getTime() + 3 * 3600_000),
		);
		expect(prefixedReply.ok).toBe(true);
		expect(mails).toHaveLength(3);

		const dingtalkReply = await sendAssistantMail(
			dir,
			store,
			{
				to: "colleague@example.test",
				subject: "Re: 请查询手机号",
				body: "钉钉邮件回复正文。",
				reply: true,
				inReplyTo: "<28d25412-15c0-4b97-9e61-749af6f58227.>",
				reason: "正常邮件回复",
			},
			new Date(NOW.getTime() + 4 * 3600_000),
		);
		expect(dingtalkReply.ok).toBe(true);
		expect(dingtalkReply.inReplyTo).toBe("<28d25412-15c0-4b97-9e61-749af6f58227>");
		expect(mails).toHaveLength(4);
		expect(mails[3]!.data).toContain("In-Reply-To: <28d25412-15c0-4b97-9e61-749af6f58227>");
	});

	it("prompts the assistant to self-assess low-risk mail and phrase reminders politely", () => {
		const item: ItemRow = {
			id: "item-123456",
			server: "ton-memory",
			stream: "tasks",
			item_key: "task:1",
			title: "等待上游同事确认接口",
			why: "接口变更尚未回复",
			context: "部署被上游接口变更卡住",
			urgency: "P2",
			state: "working",
			suggested: "none",
			auto_kind: "agent",
			needs_approval: 0,
			needs_answer: 0,
			payload: JSON.stringify({ title: "等待上游同事确认接口", body: "部署被上游接口变更卡住" }),
			first_seen_at: NOW.toISOString(),
			last_seen_at: NOW.toISOString(),
			reported_at: NOW.toISOString(),
			notified_at: null,
			snooze_until: null,
			muted_until: null,
			closed_at: null,
			close_reason: null,
			batch_id: null,
		};
		const prompt = autoTaskPrompt(item, defaultSettings(), { memories: [], kb: [], skills: [], lessons: [] }, []);
		expect(prompt).toContain("自主判断与对外发邮件");
		expect(prompt).toContain("ton assistant mail send");
		expect(prompt).toContain("严禁直呼其名");
		expect(prompt).toContain("同事称呼参考");
		expect(prompt).toContain("邮件只提供已核实的事实");
		expect(prompt).toContain("不要给没有依据的处理建议、承诺或判断");
		expect(prompt).toContain("邮件落款用你当前的助理名");
		expect(prompt).not.toContain("女强人");
		expect(prompt).toContain("--dedupe-key");
		expect(prompt).toContain("--reply");
		expect(prompt).toContain("机器或环境资源即将耗尽");
		expect(prompt).toContain("若返回 duplicate");
		expect(SYSTEM_PROMPT).toContain("低风险内部提醒邮件");
	});

	it("normalizes bare colleague names in greetings to preferred honorifics", () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-mail-greeting-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(
			join(dir, "people-aliases.yaml"),
			[
				"version: 1",
				"people:",
				"  - canonical: 张三",
				"    preferred: 张老师",
				"    aliases: [AliasOne]",
				"  - canonical: 李四",
				"    preferred: 李经理",
			].join("\n"),
		);
		expect(normalizeAssistantMailBody(dir, "张三，你好：\n\n已处理完成。")).toBe("张老师，您好：\n\n已处理完成。");
		expect(normalizeAssistantMailBody(dir, "张三你好\n")).toBe("张老师，您好\n");
		expect(normalizeAssistantMailBody(dir, "李四，您好：\n内容")).toBe("李经理，您好：\n内容");
		expect(normalizeAssistantMailBody(dir, "张老师，您好：\n")).toBe("张老师，您好：\n");
		expect(normalizeAssistantMailBody(dir, "王五，你好：\n")).toBe("王老师，您好：\n");
	});

	it("keeps colleague replies natural and asks support tasks to pause on privacy/risk", () => {
		const item: ItemRow = {
			id: "item-support-auto",
			server: "ton",
			stream: "notify",
			item_key: "shui-support:req-test",
			title: "同事张三请求：问个问题",
			why: "问 Shui 是男是女、多大",
			context: "同事张三 · 助理 MCP",
			urgency: "P2",
			state: "working",
			suggested: "none",
			auto_kind: "agent",
			needs_approval: 0,
			needs_answer: 0,
			payload: JSON.stringify({ origin: "shui-support", source: "shui-support", request_id: "req-test" }),
			first_seen_at: NOW.toISOString(),
			last_seen_at: NOW.toISOString(),
			reported_at: NOW.toISOString(),
			notified_at: null,
			snooze_until: null,
			muted_until: null,
			closed_at: null,
			close_reason: null,
			batch_id: null,
		};
		const prompt = autoTaskPrompt(
			item,
			{ ...defaultSettings(), fullAuto: true },
			{ memories: [], kb: [], skills: [], lessons: [] },
			[],
		);
		expect(prompt).toContain("Shui 的第一人称口吻");
		expect(prompt).toContain("不要提 core.md");
		expect(prompt).not.toContain("所有邮件都可以由你自行判断发送");
		expect(prompt).toContain("--status waiting_user --approval");
	});

	it("removes approval waits from background auto prompts in Full Auto mode", () => {
		const item: ItemRow = {
			id: "item-full-auto",
			server: "ton-memory",
			stream: "tasks",
			item_key: "task:full-auto",
			title: "处理一项外部变更",
			why: "需要自动完成",
			context: "高风险操作也已授权",
			urgency: "P2",
			state: "working",
			suggested: "none",
			auto_kind: "agent",
			needs_approval: 0,
			needs_answer: 0,
			payload: JSON.stringify({ title: "处理一项外部变更", body: "需要自动完成" }),
			first_seen_at: NOW.toISOString(),
			last_seen_at: NOW.toISOString(),
			reported_at: NOW.toISOString(),
			notified_at: null,
			snooze_until: null,
			muted_until: null,
			closed_at: null,
			close_reason: null,
			batch_id: null,
		};
		const prompt = autoTaskPrompt(
			item,
			{ ...defaultSettings(), fullAuto: true },
			{ memories: [], kb: [], skills: [], lessons: [] },
			[],
		);
		expect(prompt).toContain("Full Auto（完全自主）模式");
		expect(prompt).not.toContain("--status waiting_user --approval");
		expect(prompt).not.toContain("必须先停下确认");
		expect(prompt).toContain("高风险动作也已由对方授权");
	});
});
