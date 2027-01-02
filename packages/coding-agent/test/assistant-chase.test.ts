import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { autoTaskPrompt } from "../src/extensions/assistant/auto.ts";
import {
	CHASE_DEFAULT_WAIT_HOURS,
	chaseEmail,
	chaseWindowOpen,
	collectChaseEntries,
	createShuiChaseListTool,
	readChaseJournal,
} from "../src/extensions/assistant/chase.ts";
import { runAssistantCommand } from "../src/extensions/assistant/cli.ts";
import { getSettingsPath } from "../src/extensions/assistant/paths.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { defaultSettings, loadSettings } from "../src/extensions/assistant/settings.ts";
import { buildShuiAgentSystemPrompt } from "../src/extensions/assistant/shui-prompt.ts";
import { createShuiTaskTools } from "../src/extensions/assistant/shui-task-tools.ts";
import { checkBashCommand, classifyShuiToolCall } from "../src/extensions/assistant/shui-tool-policy.ts";
import { probeMemory } from "../src/extensions/assistant/sources/memory.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import { runTick } from "../src/extensions/assistant/tick.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";
import { MemoryService } from "../src/extensions/memory/service.ts";

beforeAll(() => {
	process.env.TZ = "Asia/Shanghai";
});

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface CapturedMail {
	rcpt: string[];
	data: string;
}

async function fakeSmtp(): Promise<{ port: number; mails: CapturedMail[] }> {
	process.env.TON_SMTP_ALLOW_PLAINTEXT = "1";
	cleanup.push(() => {
		delete process.env.TON_SMTP_ALLOW_PLAINTEXT;
	});
	const mails: CapturedMail[] = [];
	const server: Server = createServer((socket: Socket) => {
		let buffer = "";
		let inData = false;
		let data = "";
		let current: CapturedMail = { rcpt: [], data: "" };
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
					current = { rcpt: [], data: "" };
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

function setupAgent(options: { smtpPort?: number } = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-chase-"));
	mkdirSync(join(dir, "assistant"), { recursive: true });
	const settings = {
		...defaultSettings(),
		quietHours: { start: "00:00", end: "00:00" },
		minGapMinutes: 0,
		cooldownHours: 24,
		fullAuto: true,
	};
	writeFileSync(getSettingsPath(dir), JSON.stringify(settings, null, 2));
	if (options.smtpPort !== undefined) {
		mkdirSync(join(dir, "kb"), { recursive: true });
		writeFileSync(
			join(dir, "kb", "collectors.json"),
			JSON.stringify({
				email: [
					{
						name: "work",
						host: "imap.example.test",
						port: 993,
						user: "owner@opennews.com.cn",
						smtpHost: "127.0.0.1",
						smtpPort: options.smtpPort,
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
			JSON.stringify({ email: { passwords: { "owner@opennews.com.cn": "secret-pass" } } }),
		);
	}
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function memoryAt(agentDir: string, at: Date): MemoryService {
	return new MemoryService({ agentDir, now: () => Math.floor(at.getTime() / 1000) });
}

function writeWechatArchive(
	lines: Array<{ day: string; time: string; who: string; text: string; session: string }>,
): string {
	const root = mkdtempSync(join(tmpdir(), "ton-chase-wechat-"));
	cleanup.push(() => rmSync(root, { recursive: true, force: true }));
	for (const line of lines) {
		const dir = join(root, "dm", line.session, "text");
		mkdirSync(dir, { recursive: true });
		const path = join(dir, `${line.day}.md`);
		const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
		const row = `[${line.time}] ${line.who}: ${line.text}\n`;
		writeFileSync(path, existing ? `${existing.trimEnd()}\n${row}` : row, "utf8");
	}
	return root;
}

function pointArchive(agentDir: string, root: string, names: Record<string, string>): void {
	mkdirSync(join(agentDir, "kb"), { recursive: true });
	writeFileSync(
		join(agentDir, "kb", "config.json"),
		JSON.stringify({ roots: [{ id: "archive-wechat", path: root, type: "wechat" }] }),
	);
	writeFileSync(join(agentDir, "kb", "wechat-names.json"), JSON.stringify({ names }));
	writeFileSync(join(agentDir, "kb", "wechat.json"), JSON.stringify({ selfIds: ["silengao"] }));
}

function cliRunner(dir: string) {
	const lines: string[] = [];
	const errors: string[] = [];
	const options = {
		cwd: dir,
		agentDir: dir,
		log: (line: string) => lines.push(line),
		error: (line: string) => errors.push(line),
	};
	return {
		lines,
		errors,
		run: async (args: string[]) => {
			const code = await runAssistantCommand(args, options);
			let json: Record<string, unknown> | undefined;
			try {
				json = JSON.parse(lines.at(-1) ?? "") as Record<string, unknown>;
			} catch {
				json = undefined;
			}
			return { code, json, lines: [...lines], errors: [...errors] };
		},
	};
}

describe("assistant chase (替你追单)", () => {
	it("opens the chase window at due minus remind_before_hours or after the default wait", async () => {
		const dir = setupAgent();
		const created = new Date(2026, 11, 1, 10, 0, 0);
		const service = memoryAt(dir, created);
		await service.prepare();
		const plain = await service.addTask({ title: "等排期", direction: "owes_me", peer: "唐涛" });
		const early = await service.addTask({
			title: "早提醒",
			direction: "owes_me",
			peer: "郭亮",
			remindBeforeHours: 2,
		});
		const dated = await service.addTask({
			title: "等合同",
			direction: "owes_me",
			peer: "张工",
			due: "2026-12-05 10:00",
		});
		const beforeDue = await service.addTask({
			title: "提前提醒",
			direction: "owes_me",
			peer: "张工",
			due: "2026-12-05 10:00",
			remindBeforeHours: 24,
		});
		const iOwe = await service.addTask({ title: "我欠的", direction: "i_owe", due: "2026-12-05 10:00" });

		expect(chaseWindowOpen(plain.item, created.getTime() + (CHASE_DEFAULT_WAIT_HOURS - 1) * 3600_000)).toBe(false);
		expect(chaseWindowOpen(plain.item, created.getTime() + CHASE_DEFAULT_WAIT_HOURS * 3600_000)).toBe(true);
		expect(chaseWindowOpen(early.item, created.getTime() + 2 * 3600_000)).toBe(true);
		expect(chaseWindowOpen(dated.item, new Date(2026, 11, 5, 9, 59, 0).getTime())).toBe(false);
		expect(chaseWindowOpen(dated.item, new Date(2026, 11, 5, 10, 0, 0).getTime())).toBe(true);
		expect(chaseWindowOpen(beforeDue.item, new Date(2026, 11, 4, 9, 59, 0).getTime())).toBe(false);
		expect(chaseWindowOpen(beforeDue.item, new Date(2026, 11, 4, 10, 0, 0).getTime())).toBe(true);
		expect(chaseWindowOpen(iOwe.item, new Date(2027, 0, 1, 0, 0, 0).getTime())).toBe(false);
		expect(chaseEmail({ ...dated.item, peer: "guibiao.tang@opennews.com.cn" })).toBe("guibiao.tang@opennews.com.cn");
	});

	it("checks the WeChat archive for a DM reply and surfaces the reminder only after the wait window", async () => {
		const dir = setupAgent();
		const created = new Date(2026, 11, 2, 12, 0, 0);
		const service = memoryAt(dir, created);
		await service.prepare();
		await service.addTask({ title: "等唐涛确认接口改造排期", direction: "owes_me", peer: "唐涛" });
		await service.addTask({ title: "等李四发周报", direction: "owes_me", peer: "李四" });
		const archive = writeWechatArchive([
			{ session: "wxid_tang__wxid_tang", day: "2026-12-02", time: "09:00:00", who: "wxid_tang", text: "先看一下" },
			{
				session: "wxid_tang__wxid_tang",
				day: "2026-12-02",
				time: "09:30:00",
				who: "silengao",
				text: "麻烦确认排期",
			},
			{
				session: "wxid_tang__wxid_tang",
				day: "2026-12-02",
				time: "15:30:00",
				who: "wxid_tang",
				text: "排期定在下周三",
			},
			{ session: "wxid_li__wxid_li", day: "2026-12-02", time: "10:00:00", who: "wxid_li", text: "上周的记录" },
			{ session: "wxid_li__wxid_li", day: "2026-12-02", time: "13:00:00", who: "silengao", text: "周报发我一份" },
			{ session: "wxid_li__wxid_li", day: "2026-12-02", time: "14:00:00", who: "图片OCR", text: "图片里的字" },
		]);
		pointArchive(dir, archive, { wxid_tang: "唐涛", wxid_li: "李四" });

		const tooEarly = await probeMemory(dir, new Date(2026, 11, 2, 20, 0, 0));
		expect(tooEarly.candidates).toHaveLength(0);

		const snapshot = await probeMemory(dir, new Date(2026, 11, 3, 12, 0, 0));
		expect(snapshot.ok).toBe(true);
		const byTitle = new Map(snapshot.candidates.map((candidate) => [candidate.title, candidate]));
		const tang = byTitle.get("等唐涛确认接口改造排期");
		expect(tang?.direct).toBe(true);
		expect(tang?.payload.direction).toBe("owes_me");
		expect(tang?.payload.chase_reply).toBe("replied");
		expect(String(tang?.payload.why)).toContain("对方可能已回复");
		expect(String(tang?.payload.why)).toContain("排期定在下周三");
		const li = byTitle.get("等李四发周报");
		expect(li?.payload.chase_reply).toBe("waiting");
		expect(String(li?.payload.why)).toContain("等 李四 的回复：已等 24 小时，对方还没回");
	});

	it("collects chases with drafts, honorifics and a read-only Shui tool", async () => {
		const dir = setupAgent();
		const created = new Date(2026, 11, 2, 12, 0, 0);
		const service = memoryAt(dir, created);
		await service.prepare();
		const { item: guo } = await service.addTask({
			title: "确认 1071 架构口径",
			direction: "owes_me",
			peer: "郭亮",
			due: "2026-12-05 10:00",
		});
		const { item: mailTask } = await service.addTask({
			title: "确认堡垒机权限",
			direction: "owes_me",
			peer: "guibiao.tang@opennews.com.cn",
		});
		writeFileSync(
			join(dir, "people-aliases.yaml"),
			["people:", '  - canonical: "郭亮"', '    preferred: "郭老师"', '    aliases: ["DKwok"]', ""].join("\n"),
		);
		const now = new Date(2026, 11, 3, 12, 0, 0);
		const entries = await collectChaseEntries(dir, now);
		expect(entries).toHaveLength(2);
		const guoEntry = entries.find((entry) => entry.id === guo.id);
		expect(guoEntry?.waiting_text).toBe("24 小时");
		expect(guoEntry?.overdue).toBe(false);
		expect(guoEntry?.channel).toBe("manual");
		expect(guoEntry?.reply.state).toBe("unknown");
		expect(guoEntry?.draft).toContain("郭老师");
		expect(guoEntry?.draft).toContain("确认 1071 架构口径");
		expect(guoEntry?.draft).toContain("约定 2026-12-05 10:00");
		const mailEntry = entries.find((entry) => entry.id === mailTask.id);
		expect(mailEntry?.channel).toBe("email");
		expect(mailEntry?.email).toBe("guibiao.tang@opennews.com.cn");
		expect(mailEntry?.draft).toContain("您好：");

		expect(classifyShuiToolCall("shui_chase_list", {}).safe).toBe(true);
		expect(checkBashCommand("ton assistant chase list --json").safe).toBe(true);
		expect(checkBashCommand("ton assistant chase draft abc --json").safe).toBe(true);
		expect(checkBashCommand("ton assistant chase send abc --to a@opennews.com.cn").safe).toBe(false);

		const tool = createShuiChaseListTool(dir, { now });
		const result = await tool.execute("t", {} as never, undefined, undefined, {} as never);
		const text = JSON.stringify(result);
		expect(text).toContain("待回执（2）");
		expect(text).toContain("郭老师");
		expect(text).toContain("确认 1071 架构口径");
		expect(text).toContain("无法自动核对回复");
	});

	it("wires direction=owes_me into the Shui task tools, prompt and auto handler", async () => {
		const dir = setupAgent();
		const now = new Date(2026, 11, 2, 12, 0, 0);
		const memory = memoryAt(dir, now);
		await memory.prepare();
		await memory.addTask({ title: "等张工回合同", direction: "owes_me", peer: "张工" });
		const [addTool, listTool] = createShuiTaskTools(dir);
		const added = await addTool.execute(
			"t",
			{ title: "等李四发周报", direction: "owes_me", peer: "李四" } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(added)).toContain("direction=owes_me");
		expect(JSON.stringify(added)).toContain("peer=李四");
		expect(addTool.description).toContain("direction=owes_me");
		const listed = await listTool.execute("t", { direction: "owes_me" } as never, undefined, undefined, {} as never);
		const listedText = JSON.stringify(listed);
		expect(listedText).toContain("等张工回合同");
		expect(listedText).toContain("等李四发周报");

		const prompt = buildShuiAgentSystemPrompt({ agentDir: dir, now });
		expect(prompt).toContain("shui_chase_list");
		expect(prompt).toContain("direction=owes_me");

		const store = AssistantStore.open(dir);
		try {
			const item = store.insertItem(
				{
					id: "c1",
					server: "ton-memory",
					stream: "tasks",
					itemKey: "task:abc123",
					title: "等唐涛回排期",
					context: "唐涛",
					urgencyHint: "P2",
					observedAt: now.toISOString(),
					suggested: "none",
					direct: true,
					payload: {
						why: "等 唐涛 的回复：已等 24 小时，对方还没回",
						direction: "owes_me",
						peer: "唐涛",
						refs: { memory_id: "abc123" },
					},
				} satisfies Candidate,
				now,
			);
			const auto = autoTaskPrompt(
				item,
				loadSettings(dir).settings,
				{ memories: [], kb: [], skills: [], lessons: [] },
				[],
			);
			expect(auto).toContain("待回执/追单");
			expect(auto).toContain("ton assistant chase list --json");
			expect(auto).toContain("ton assistant chase send abc123 --to <邮箱>");
			expect(auto).toContain("任务 id：abc123");
		} finally {
			store.close();
		}
	});

	it("lists, drafts and sends an internal chase mail once with cooldown and safety guards", async () => {
		const smtp = await fakeSmtp();
		const dir = setupAgent({ smtpPort: smtp.port });
		const created = new Date(2026, 11, 2, 12, 0, 0);
		const memory = memoryAt(dir, created);
		await memory.prepare();
		const { item: mailTask } = await memory.addTask({
			title: "确认堡垒机权限",
			direction: "owes_me",
			peer: "guibiao.tang@opennews.com.cn",
			due: "2026-12-04 10:00",
		});
		const { item: chatTask } = await memory.addTask({
			title: "等唐涛回排期",
			direction: "owes_me",
			peer: "唐涛",
		});
		const nowIso = new Date(2026, 11, 3, 12, 0, 0).toISOString();
		const cli = cliRunner(dir);

		const listed = await cli.run(["chase", "list", "--now", nowIso, "--json"]);
		expect(listed.code).toBe(0);
		const chases = listed.json?.chases as Array<{ id: string; channel: string; email?: string }>;
		expect(chases).toHaveLength(2);
		expect(chases.find((entry) => entry.id === mailTask.id)?.email).toBe("guibiao.tang@opennews.com.cn");

		const draft = await cli.run(["chase", "draft", mailTask.id, "--now", nowIso, "--json"]);
		expect(draft.code).toBe(0);
		expect(String(draft.json?.draft)).toContain("您好：");
		expect(String(draft.json?.draft)).toContain("确认堡垒机权限");
		expect(String(draft.json?.hint)).toContain(`ton assistant chase send ${mailTask.id}`);
		const humanDraft = await cli.run(["chase", "draft", mailTask.id, "--now", nowIso]);
		expect(humanDraft.lines.join("\n")).toContain("确认堡垒机权限");

		const sent = await cli.run(["chase", "send", mailTask.id, "--now", nowIso, "--json"]);
		expect(sent.code).toBe(0);
		expect(sent.json).toMatchObject({ ok: true, channel: "email", to: "guibiao.tang@opennews.com.cn" });
		expect(String(sent.json?.subject)).toBe("跟进：确认堡垒机权限");
		expect(smtp.mails).toHaveLength(1);
		expect(smtp.mails[0]?.rcpt).toContain("guibiao.tang@opennews.com.cn");
		const rawData = smtp.mails[0]?.data ?? "";
		const bodyBase64 = rawData.split("\r\n\r\n")[1]?.replace(/\r\n/g, "").trim() ?? "";
		const decoded = Buffer.from(bodyBase64, "base64").toString("utf8");
		expect(decoded).toContain("确认堡垒机权限");
		expect(decoded).toContain("您好");
		expect((await memory.get(mailTask.id))?.body).toContain("已催办");
		const journal = readChaseJournal(dir);
		expect(journal.filter((entry) => entry.task_id === mailTask.id && entry.ok)).toHaveLength(1);

		const store = AssistantStore.open(dir);
		try {
			expect(store.recentOutboundMail(5).some((row) => row.dedupe_key.includes(mailTask.id))).toBe(true);
		} finally {
			store.close();
		}

		// Same task within 24 h is refused; neither the SMTP server nor the journal gains a success.
		const again = await cli.run(["chase", "send", mailTask.id, "--now", nowIso, "--json"]);
		expect(again.code).toBe(1);
		expect(again.json?.reason).toBe("cooldown");
		expect(smtp.mails).toHaveLength(1);

		const external = await cli.run([
			"chase",
			"send",
			mailTask.id,
			"--to",
			"someone@example.com",
			"--now",
			"2026-12-06T04:00:00.000Z",
			"--json",
		]);
		expect(external.code).toBe(1);
		expect(external.json?.reason).toBe("external-recipient");
		expect(smtp.mails).toHaveLength(1);

		const noEmail = await cli.run(["chase", "send", chatTask.id, "--now", nowIso, "--json"]);
		expect(noEmail.code).toBe(1);
		expect(noEmail.json?.reason).toBe("no-email");
		expect(String(noEmail.json?.draft)).toContain("等唐涛回排期");
		expect(smtp.mails).toHaveLength(1);

		const missing = await cli.run(["chase", "send", "nope", "--now", nowIso, "--json"]);
		expect(missing.code).toBe(1);
		expect(missing.json?.reason).toBe("not-found");
	});

	it("refuses to chase when the WeChat archive already shows a reply", async () => {
		const smtp = await fakeSmtp();
		const dir = setupAgent({ smtpPort: smtp.port });
		const created = new Date(2026, 11, 2, 12, 0, 0);
		const memory = memoryAt(dir, created);
		await memory.prepare();
		const { item } = await memory.addTask({
			title: "等唐涛回排期",
			direction: "owes_me",
			peer: "唐涛",
			due: "2026-12-05 10:00",
		});
		const archive = writeWechatArchive([
			{ session: "wxid_tang__wxid_tang", day: "2026-12-02", time: "15:30:00", who: "wxid_tang", text: "下周三完成" },
		]);
		pointArchive(dir, archive, { wxid_tang: "唐涛" });
		const cli = cliRunner(dir);
		const result = await cli.run([
			"chase",
			"send",
			item.id,
			"--to",
			"tao.tang@opennews.com.cn",
			"--now",
			new Date(2026, 11, 3, 12, 0, 0).toISOString(),
			"--json",
		]);
		expect(result.code).toBe(1);
		expect(result.json?.reason).toBe("already-replied");
		expect(smtp.mails).toHaveLength(0);
	});

	it("delivers an owes_me reminder through tick and closes the task when acked as done", async () => {
		const dir = setupAgent();
		const created = new Date(2026, 11, 1, 8, 0, 0);
		const service = memoryAt(dir, created);
		await service.prepare();
		const { item: task } = await service.addTask({
			title: "等唐涛回排期",
			direction: "owes_me",
			peer: "唐涛",
		});
		const now = new Date(2026, 11, 2, 9, 0, 0);
		const store = AssistantStore.open(dir);
		let viewId = "";
		try {
			const output = await runTick({
				agentDir: dir,
				store,
				settings: loadSettings(dir).settings,
				now,
				trigger: "test",
				fleetManaged: true,
				probe: async () => [await probeMemory(dir, now)],
				mockTriage: "accept_all",
			});
			expect(output.exit_code).toBe(0);
			expect(output.batch?.items).toHaveLength(1);
			const view = output.batch?.items[0];
			viewId = view?.id ?? "";
			expect(view?.title).toBe("等唐涛回排期");
			expect(view?.why).toContain("等 唐涛 的回复/交付：已等 25 小时");
			const row = store.findByKey("ton-memory", "tasks", `task:${task.id}`);
			expect(row?.state).toBe("reported");
		} finally {
			store.close();
		}
		const ackService = new AssistantService({ agentDir: dir, cwd: dir });
		try {
			const acked = await ackService.ack(viewId, { state: "done", actor: "user", now });
			expect(acked.changed).toBe(true);
		} finally {
			await ackService.close();
		}
		const after = await memoryAt(dir, now).get(task.id);
		expect(after?.status).toBe("done");
	});
});
