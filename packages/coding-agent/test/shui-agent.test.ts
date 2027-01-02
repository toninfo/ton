import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { defineTool } from "../src/core/extensions/types.ts";
import type { ResolvedAgent } from "../src/extensions/assistant/agents.ts";
import { chatHistory, sendChatMessage } from "../src/extensions/assistant/chat.ts";
import { routePendingChatReply } from "../src/extensions/assistant/chat-submit.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { updateSettings } from "../src/extensions/assistant/settings.ts";
import type { ShuiAgentTurnOptions, ShuiAgentTurnResult } from "../src/extensions/assistant/shui-agent.ts";
import {
	approvalQuestionText,
	approveToolApproval,
	attachApprovalQuestion,
	buildShuiAgentSystemPrompt,
	consumeApprovedToolApproval,
	createOrGetPendingApproval,
	expireApprovedApprovalIfUnused,
	openToolApprovals,
	rejectToolApproval,
	runShuiAgentTurn,
} from "../src/extensions/assistant/shui-agent.ts";
import { readAgentCallLog } from "../src/extensions/assistant/shui-agent-log.ts";
import {
	MAINTENANCE_SESSION_MAX_BYTES,
	readShuiMaintenanceLog,
	runShuiMaintenanceTurn,
	shuiMaintenanceSessionPath,
} from "../src/extensions/assistant/shui-maintenance.ts";
import { buildShuiAgentStableSystemPrompt } from "../src/extensions/assistant/shui-prompt.ts";
import { checkBashCommand, classifyShuiToolCall } from "../src/extensions/assistant/shui-tool-policy.ts";
import { createShuiDelegateTool, formatDelegateResult } from "../src/extensions/assistant/shui-work-agent.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-shui-agent-"));
	dirs.push(dir);
	return dir;
}

describe("Shui shell/tool risk policy", () => {
	it("allows read-only shell and ssh inspections without approval", () => {
		for (const command of [
			"uptime",
			"ls -la /tmp",
			"ps aux | grep nginx",
			"free -m && df -h",
			"tail -n 20 /var/log/syslog",
			"systemctl status nginx --no-pager",
			"ssh root@192.168.1.116 uptime",
			'ssh root@192.168.1.116 "df -h"',
			'ssh root@host "systemctl status nginx"',
			"curl -s https://example.com/health",
			"git status",
			"git diff --stat",
			"find /tmp -name x",
			"echo hi > /dev/null",
			"echo hi 2>&1",
			"ton --help 2>&1 | head -40; echo ---; ton assistant --help 2>&1 | head -40",
			"ton assistant inbox --json",
			"ton assistant self show",
			"ton assistant self memory --json",
			"ton assistant self snapshots",
			"ton assistant moment image --id current --json",
			"ton assistant identity show --json",
			"timeout 6 ping -c 2 -W 2 192.168.1.117 2>&1 | tail -3; timeout 8 ssh -o ConnectTimeout=4 -o BatchMode=yes 192.168.1.117 'echo alive' 2>&1 | tail -2",
			"ton assistant settings --json",
			"ton assistant followup list --json",
			"ton assistant followup list --all --json",
			"ton kb search mysql",
			'mysql -e "SELECT 1"',
			'psql -c "select now()"',
			"redis-cli GET foo",
			"sort file",
			"journalctl -u nginx -n 50 --no-pager",
			"docker ps",
			"ip addr show",
			"hostname",
			"date +%s",
			'echo "$(uptime)"',
			`python3 - <<'PY'
import sqlite3
c=sqlite3.connect('file:/home/silen/.ton/agent/kb/index.sqlite?mode=ro',uri=True)
print([r[0] for r in c.execute("select name from sqlite_master where type='table'")][:20])
PY`,
			`cd /home/silen/.ton/agent/assistant && python3 - <<'EOF'
import sqlite3
c=sqlite3.connect('file:state.db?mode=ro',uri=True)
print([r[0] for r in c.execute("select name from sqlite_master where type='table'")])
print(c.execute("select sql from sqlite_master where name='items'").fetchone()[0][:1200])
EOF`,
			`cd /home/silen/.ton/agent/assistant && python3 - <<'EOF'
import sqlite3
c=sqlite3.connect('file:state.db?mode=ro',uri=True)
rows=c.execute("select id,title,state,urgency,first_seen_at,last_seen_at,notified_at,snooze_until,muted_until,closed_at,close_reason,needs_approval,needs_answer from items where closed_at is null order by last_seen_at desc limit 40").fetchall()
for r in rows:
    print(r)
print('---count by state---')
for r in c.execute("select state,count(*) from items where closed_at is null group by state"): print(r)
EOF`,
			`python3 -c "
import json
c=json.load(open('/home/silen/.ton/agent/memory/repo/fleet/config.json'))
print(json.dumps(c, ensure_ascii=False)[:800])
"`,
			"python3 -c \"import json; print(json.load(open('/tmp/a.json', 'r', encoding='utf-8')))\"",
			"python3 -c \"import sqlite3; sqlite3.connect('file:/tmp/a.db?mode=ro', uri=True).execute('select 1')\"",
			`ls ~/Documents/ton-archive/email/; echo ---; for d in ~/Documents/ton-archive/email/*/; do echo "$d $(ls $d 2>/dev/null | head -5 | tr '\n' ' ')"; done`,
			'cd ~/.ton/agent/kb && timeout 30 sqlite3 index.sqlite ".tables" 2>&1 | head -20',
			'cd ~/.ton/agent && ls -la state.db* && timeout 20 sqlite3 state.db ".tables"',
			'sqlite3 :memory: "select 1"',
			"sqlite3 :memory: 'pragma table_info(x)'",
			`cat > /tmp/reply_mao_15021004723.txt <<'EOF'
毛老师，您好：
测试正文
EOF`,
			'/home/silen/.local/bin/ton assistant mail send --to ling.mao@opennews.com.cn --cc liang.gao@opennews.com.cn --subject "回复：查询结果" --body "正文" --json',
			'ton assistant mail send --to "a@opennews.com.cn,b@sub.opennews.com.cn" --subject "回复" --body "正文"',
			'timeout 30 ~/bin/ton assistant mail send --to a@opennews.com.cn --subject "回复" --body "正文"',
			"ton collector status --json",
			"ton collector logs --lines 20",
			"echo hi > /tmp/ton-test.txt",
			"ls > /tmp/ton-list.txt 2>/dev/null",
			'python3 -c "print(1)" > /tmp/ton-out.txt',
		]) {
			expect(checkBashCommand(command).safe, command).toBe(true);
		}
	});

	it("requires approval for mutations and risky wrappers", () => {
		for (const command of [
			"tail -f /var/log/syslog",
			"ton assistant followup next --job 01ABC --after-minutes 30",
			"systemctl restart nginx",
			"ssh root@192.168.1.116 'systemctl restart mysql'",
			"ssh root@192.168.1.116",
			"curl -X POST https://example.com/health",
			"curl -o /tmp/a https://example.com",
			"git diff --output=/tmp/x",
			"git push",
			"find /tmp -name x -delete",
			"rm -rf /tmp/x",
			"echo hi > /etc/x",
			"ton assistant approve itm_1",
			"ton kb reindex",
			'mysql -e "DELETE FROM x"',
			'psql -c "select now()" -o /tmp/out',
			"redis-cli SET foo bar",
			"sort -o /tmp/x file",
			"command rm -rf /tmp/x",
			"sudo ls",
			"grep --pre=/bin/sh foo file",
			"journalctl --vacuum-time=1d",
			"dmesg -C",
			"docker logs -f nginx",
			"docker restart nginx",
			"ip addr add 1.2.3.4/24 dev eth0",
			"hostname newname",
			'date -s "2026-01-01"',
			"python3 -c \"import os; os.remove('/tmp/x')\"",
			"python3 -c \"open('/tmp/x', 'w').write('x')\"",
			"python3 -c \"open('/tmp/x', mode='a')\"",
			"python3 -c \"import sqlite3; sqlite3.connect('/tmp/a.db')\"",
			"python3 -c \"import sqlite3; sqlite3.connect('file:/tmp/a.db?mode=ro', uri=True).execute('ATTACH DATABASE \\'/tmp/y\\' AS y')\"",
			"python3 -c \"import subprocess; subprocess.run(['ls'])\"",
			'python3 -c "().__class__.__bases__"',
			`python3 - <<PY
import json
print(json.load(open("/tmp/a.json")))
PY`,
			`python3 - <<'PY'
import os
print(os.listdir("."))
PY`,
			`rm -rf /tmp/x && python3 - <<'PY'
print(1)
PY`,
			`python3 - <<'PY'
import sqlite3
c=sqlite3.connect('file:state.db?mode=ro',uri=True)
c.execute('delete from items')
PY`,
			'/home/silen/.local/bin/ton assistant mail send --to someone@external.com --subject "x" --body "y"',
			'ton assistant mail send --to a@opennews.com.cn --cc someone@external.com --subject "x" --body "y"',
			'ton assistant mail send --subject "x" --body "y"',
			'ton assistant mail send --to someone@external.com --subject "x" --body "y" --version',
			"ton collector once",
			"ton collector resume email",
			'sqlite3 /tmp/definitely-missing-9f8a7b.db ".tables"',
			'sqlite3 ~/.ton/agent/state.db "delete from items"',
			'sqlite3 ~/.ton/agent/state.db ".output /tmp/x"',
			"sqlite3 ~/.ton/agent/state.db",
			`cat > /etc/ton-test.txt <<'EOF'
x
EOF`,
			"for f in /tmp/*; do rm $f; done",
			"for f in /tmp/*; do echo $(rm -rf /tmp/x); done",
			"echo $(rm -rf /tmp/x)",
			"echo hi > /etc/ton-test.txt",
			"echo hi > /tmp/../etc/ton-test.txt",
		]) {
			expect(checkBashCommand(command).safe, command).toBe(false);
		}
	});

	it("classifies tools and generates distinct fingerprints", () => {
		expect(classifyShuiToolCall("read", { path: "/tmp/a" }).safe).toBe(true);
		expect(classifyShuiToolCall("grep", { pattern: "x" }).safe).toBe(true);
		expect(classifyShuiToolCall("shui_look", { direction: "换一身" }).safe).toBe(true);
		expect(classifyShuiToolCall("shui_knowledge_search", { query: "高尚" }).safe).toBe(true);
		expect(classifyShuiToolCall("shui_knowledge_read", { path: "/tmp/a" }).safe).toBe(true);
		expect(classifyShuiToolCall("shui_update_mood", { mood: "平静" }).safe).toBe(true);
		expect(classifyShuiToolCall("shui_schedule_moment", { after_minutes: 30 }).safe).toBe(true);
		expect(classifyShuiToolCall("shui_remember", { text: "记住" }).safe).toBe(true);
		expect(classifyShuiToolCall("bash", { command: "uptime" }).safe).toBe(true);
		expect(classifyShuiToolCall("bash", { command: "systemctl restart nginx" }).safe).toBe(false);
		expect(classifyShuiToolCall("write", { path: "/tmp/a", content: "x" }).safe).toBe(true);
		expect(classifyShuiToolCall("write", { path: "/etc/a", content: "x" }).safe).toBe(false);
		expect(classifyShuiToolCall("edit", { path: "/tmp/a" }).safe).toBe(true);
		expect(classifyShuiToolCall("edit", { path: "/etc/a" }).safe).toBe(false);
		expect(classifyShuiToolCall("mcp_unknown", {}).safe).toBe(false);
		expect(classifyShuiToolCall("bash", { command: "uptime" }).fingerprint).not.toBe(
			classifyShuiToolCall("bash", { command: "df -h" }).fingerprint,
		);
	});
});

describe("Shui tool approvals", () => {
	it("stores, approves once, and expires approvals", () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		const ticket = {
			toolName: "bash",
			fingerprint: "fp-1",
			summary: "执行命令：systemctl restart nginx",
			scope: "本机",
		};
		const first = createOrGetPendingApproval(dir, ticket, now);
		expect(first.id).toMatch(/^pa-/);
		expect(createOrGetPendingApproval(dir, ticket, now).id).toBe(first.id);
		const second = createOrGetPendingApproval(
			dir,
			{ ...ticket, fingerprint: "fp-2", summary: "写入文件：/tmp/a" },
			now,
		);
		expect(second.id).not.toBe(first.id);
		expect(openToolApprovals(dir, now).map((entry) => entry.id)).toEqual([first.id, second.id]);

		const approved = approveToolApproval(dir, first.id, now);
		expect(approved?.status).toBe("approved");
		expect(openToolApprovals(dir, now).map((entry) => entry.id)).toEqual([second.id]);
		expect(consumeApprovedToolApproval(dir, ticket, now)?.id).toBe(first.id);
		expect(consumeApprovedToolApproval(dir, ticket, now)).toBeUndefined();
		expect(rejectToolApproval(dir, second.id, now)?.status).toBe("rejected");

		const third = createOrGetPendingApproval(dir, { ...ticket, fingerprint: "fp-3" }, now);
		attachApprovalQuestion(dir, third.id, "cm-q", now);
		expect(openToolApprovals(dir, now).find((entry) => entry.id === third.id)?.questionMessageId).toBe("cm-q");
		const later = new Date(now.getTime() + 31 * 60_000);
		expect(openToolApprovals(dir, later)).toEqual([]);
		expect(approvalQuestionText(third)).toContain("回复「同意」执行");

		const fourth = createOrGetPendingApproval(dir, { ...ticket, fingerprint: "fp-4" }, now);
		approveToolApproval(dir, fourth.id, now);
		expect(expireApprovedApprovalIfUnused(dir, fourth.id, now)?.status).toBe("expired");
	});

	it("bypasses tool approvals in Full Auto mode and advertises the mode in the prompt", () => {
		expect(classifyShuiToolCall("bash", { command: "systemctl restart nginx" }).safe).toBe(false);
		expect(classifyShuiToolCall("bash", { command: "systemctl restart nginx" }, { fullAuto: true }).safe).toBe(true);
		expect(classifyShuiToolCall("write", { path: "/var/tmp/a", content: "x" }, { fullAuto: true }).safe).toBe(true);
		expect(classifyShuiToolCall("write", { path: "/etc/a", content: "x" }, { fullAuto: true }).safe).toBe(false);
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		expect(buildShuiAgentSystemPrompt({ agentDir: dir, now })).not.toContain("全自主：");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify({ fullAuto: true }));
		const prompt = buildShuiAgentSystemPrompt({ agentDir: dir, now });
		expect(prompt).toContain("全自主：");
		expect(prompt).toContain("翠花会直接执行操作");
		expect(buildShuiAgentStableSystemPrompt({ agentDir: dir })).toContain("全自主：");
	});

	it("still requires approval for catastrophic commands in Full Auto", () => {
		expect(checkBashCommand("rm -rf /tmp/old-cache")).toMatchObject({ safe: false, critical: true });
		expect(classifyShuiToolCall("bash", { command: "rm -rf /tmp/old-cache" }, { fullAuto: true })).toMatchObject({
			safe: false,
			critical: true,
		});
		expect(classifyShuiToolCall("bash", { command: "systemctl restart nginx" }, { fullAuto: true }).safe).toBe(true);
		expect(classifyShuiToolCall("shui_delegate_task", { task: "检查 117 状态" }, { fullAuto: true }).safe).toBe(true);
		expect(
			classifyShuiToolCall(
				"shui_delegate_task",
				{ task: "清理旧目录：执行 rm -rf /var/tmp/old" },
				{ fullAuto: true },
			),
		).toMatchObject({ safe: false, critical: true });
		expect(
			classifyShuiToolCall("shui_delegate_task", { task: "执行 mkfs.ext4 /dev/sdb1" }, { fullAuto: true }),
		).toMatchObject({ safe: false, critical: true });
		expect(classifyShuiToolCall("write", { path: "/etc/passwd", content: "x" }, { fullAuto: true })).toMatchObject({
			safe: false,
			critical: true,
		});
	});

	it("renders Shui's prompt with concise behavior and open approvals", () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		const approval = createOrGetPendingApproval(
			dir,
			{ toolName: "bash", fingerprint: "fp-x", summary: "执行命令：systemctl restart nginx", scope: "本机" },
			now,
		);
		const prompt = buildShuiAgentSystemPrompt({ agentDir: dir, now, openApprovals: [approval] });
		expect(prompt).toContain("说话方式");
		expect(prompt).toContain("1–3 句");
		expect(prompt).toContain("只读工具");
		expect(prompt).toContain("shui_delegate_task");
		expect(prompt).toContain("工作 Agent");
		expect(prompt).toContain("默认最多等待 60 分钟");
		expect(prompt).toContain("不要把 timeout_minutes 设得很短");
		expect(prompt).toContain("叫「翠花」，提到它");
		expect(prompt).toContain("opennews.com.cn");
		expect(prompt).toContain(approval.summary);
	});

	it("follows the configured work agent name in prompts and delegation results", () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		expect(buildShuiAgentSystemPrompt({ agentDir: dir, now })).toContain("叫「翠花」");
		updateSettings(dir, { workAgentName: "小翠" });
		const prompt = buildShuiAgentSystemPrompt({ agentDir: dir, now });
		expect(prompt).toContain("叫「小翠」");
		expect(prompt).not.toContain("叫「翠花」");
		expect(prompt).toContain("交给小翠");
		expect(formatDelegateResult({ ok: true, status: "ok", output: "完成" }, "Claude Code", 60, "小翠")).toContain(
			"小翠（Claude Code）已完成",
		);
	});

	it("wires maintenance turns onto the same persona with only state tools", async () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		let captured: Record<string, unknown> | undefined;
		const fakeSession = {
			setAutoCompactionEnabled() {},
			subscribe() {
				return () => {};
			},
			async prompt() {},
			getLastAssistantText() {
				return "处理完了";
			},
			dispose() {},
		};
		const createSession = (async (options: Record<string, unknown>) => {
			captured = options;
			return { session: fakeSession, extensionsResult: {} };
		}) as never;
		const taskTool = defineTool({
			name: "shui_update_self",
			label: "测试工具",
			description: "测试用状态工具",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
		});
		const result = await runShuiMaintenanceTurn({
			agentDir: dir,
			now,
			task: "test",
			prompt: "现在开始后台任务",
			taskInstructions: "只调用本次提供的工具。",
			customTools: [taskTool],
			createSession,
		});
		expect(result.reply).toBe("处理完了");
		expect(captured).toBeDefined();
		const resourceLoader = captured?.resourceLoader as { getSystemPrompt?: () => string | undefined } | undefined;
		const systemPrompt = String(resourceLoader?.getSystemPrompt?.() ?? "");
		expect(systemPrompt).toContain("后台维护");
		expect(systemPrompt).toContain("固定身份与起点");
		expect(systemPrompt).toContain("shui_read_state");
		expect(systemPrompt).toContain("shui_knowledge_search");
		expect(systemPrompt).toContain("shui_update_self");
		expect(captured?.tools).toEqual([
			"shui_read_state",
			"shui_knowledge_search",
			"shui_knowledge_read",
			"shui_resolve_colleague",
			"shui_update_self",
		]);
		expect((captured?.customTools as Array<{ name: string }>).map((tool) => tool.name)).toEqual([
			"shui_read_state",
			"shui_knowledge_search",
			"shui_knowledge_read",
			"shui_resolve_colleague",
			"shui_update_self",
		]);
		const log = readShuiMaintenanceLog(dir, 5);
		expect(log).toHaveLength(1);
		expect(log[0]).toMatchObject({ task: "test", ok: true });
		const calls = readAgentCallLog(dir, 5);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ task: "test", kind: "maintenance", ok: true });
	});

	it("archives oversized per-task maintenance sessions before the next turn", async () => {
		const dir = setup();
		const now = new Date("2026-12-29T10:00:00Z");
		const sessionPath = shuiMaintenanceSessionPath(dir, "mood");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		const header = JSON.stringify({ type: "session", version: 3, id: "old", timestamp: now.toISOString(), cwd: dir });
		writeFileSync(sessionPath, `${header}\n${"x".repeat(MAINTENANCE_SESSION_MAX_BYTES + 1024)}\n`);
		const fakeSession = {
			setAutoCompactionEnabled() {},
			subscribe() {
				return () => {};
			},
			async prompt() {},
			getLastAssistantText() {
				return "处理完了";
			},
			dispose() {},
		};
		const createSession = (async () => ({ session: fakeSession, extensionsResult: {} })) as never;
		const turn = {
			agentDir: dir,
			now,
			task: "mood",
			prompt: "更新状态",
			taskInstructions: "保持原样",
			customTools: [],
			createSession,
		};
		await runShuiMaintenanceTurn(turn);
		const archiveDir = join(dir, "assistant", "sessions-archive");
		expect(readdirSync(archiveDir).some((name) => name.startsWith("shui-maintenance-mood.jsonl."))).toBe(true);
		expect(existsSync(sessionPath)).toBe(false);
		// A small session under the budget stays in place.
		writeFileSync(
			sessionPath,
			`${JSON.stringify({ type: "session", version: 3, id: "small", timestamp: now.toISOString(), cwd: dir })}\n`,
		);
		await runShuiMaintenanceTurn(turn);
		expect(existsSync(sessionPath)).toBe(true);
		expect(readdirSync(archiveDir)).toHaveLength(1);
	});

	it("gives main chat its own state and ton knowledge tools", async () => {
		const dir = setup();
		let captured: Record<string, unknown> | undefined;
		let emitEvent: ((event: Record<string, unknown>) => void) | undefined;
		const fakeSession = {
			setAutoCompactionEnabled() {},
			subscribe(handler: (event: Record<string, unknown>) => void) {
				emitEvent = handler;
				return () => {};
			},
			async prompt() {
				emitEvent?.({ type: "tool_execution_start", toolName: "shui_followup" });
			},
			getLastAssistantText() {
				return "在。";
			},
			dispose() {},
		};
		const createSession = (async (options: Record<string, unknown>) => {
			captured = options;
			return { session: fakeSession, extensionsResult: {} };
		}) as never;
		const result = await runShuiAgentTurn({
			agentDir: dir,
			cwd: dir,
			prompt: "高尚是谁",
			createSession,
		});
		expect(result.reply).toBe("在。");
		expect(result.tools).toEqual(["shui_followup"]);
		const tools = (captured?.tools as string[]) ?? [];
		expect(tools).toEqual(
			expect.arrayContaining([
				"shui_knowledge_search",
				"shui_knowledge_read",
				"shui_update_mood",
				"shui_schedule_moment",
				"shui_remember",
				"shui_read_state",
				"shui_delegate_task",
				"shui_followup",
			]),
		);
		expect(tools).not.toContain("bash");
		expect(tools).not.toContain("edit");
		expect(tools).not.toContain("write");
		const resourceLoader = captured?.resourceLoader as { getSystemPrompt?: () => string | undefined } | undefined;
		const systemPrompt = String(resourceLoader?.getSystemPrompt?.() ?? "");
		expect(systemPrompt).toContain("ton 的知识库");
		expect(systemPrompt).toContain("shui_knowledge_search");
	});
});

describe("Shui work-agent delegation", () => {
	it("starts the configured work Agent in the background with Full Auto passed through", async () => {
		const dir = setup();
		const agent: ResolvedAgent = {
			choice: "claude",
			id: "claude",
			label: "Claude Code",
			auto: false,
			info: { id: "claude", label: "Claude Code", binary: "claude", available: true },
		};
		let seen: {
			cwd?: string;
			prompt?: string;
			fullAuto?: boolean;
			timeoutSeconds?: number;
			taskId?: string;
		} = {};
		const tool = createShuiDelegateTool(dir, {
			now: new Date(),
			cwd: dir,
			fullAuto: true,
			agentOverride: agent,
			spawnWorker: async (input) => {
				seen = {
					cwd: input.cwd,
					prompt: input.prompt,
					fullAuto: input.fullAuto,
					timeoutSeconds: input.timeoutSeconds,
					taskId: input.taskId,
				};
				return { pid: process.pid };
			},
		});
		expect(classifyShuiToolCall("shui_delegate_task", { task: "检查 117" }).safe).toBe(true);
		const result = await tool.execute(
			"t",
			{ task: "检查 117 状态", timeout_minutes: 3 } as never,
			undefined,
			undefined,
			{} as never,
		);
		const text = JSON.stringify(result);
		expect(text).toContain("已交给翠花（Claude Code）在后台处理");
		expect(text).toContain("180 秒");
		expect(seen.cwd).toBe(dir);
		expect(seen.fullAuto).toBe(true);
		expect(seen.timeoutSeconds).toBe(180);
		expect(seen.prompt).toContain("全自主已开启");
		expect(seen.prompt).toContain("检查 117 状态");
		const tasks = chatHistory(dir).tasks;
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({ id: seen.taskId, executor: "work", user_text: "检查 117 状态" });
		const empty = await tool.execute("t", { task: "  " } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(empty)).toContain("task 不能为空");
	});

	it("defaults and caps delegated waits at 60 minutes (3600 seconds), formats worker results, and cleans up spawn failures", async () => {
		const dir = setup();
		const agent: ResolvedAgent = {
			choice: "claude",
			id: "claude",
			label: "Claude Code",
			auto: false,
			info: { id: "claude", label: "Claude Code", binary: "claude", available: true },
		};
		const seenTimeouts: number[] = [];
		const tool = createShuiDelegateTool(dir, {
			now: new Date(),
			cwd: dir,
			fullAuto: true,
			agentOverride: agent,
			spawnWorker: async (input) => {
				seenTimeouts.push(input.timeoutSeconds);
				return { pid: process.pid };
			},
		});
		const defaulted = await tool.execute("t", { task: "检查 117" } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(defaulted)).toContain("3600 秒");
		expect(seenTimeouts.at(-1)).toBe(3600);

		const ok = await tool.execute(
			"t",
			{ task: "检查 117", timeout_minutes: 60 } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(ok)).toContain("3600 秒");
		expect(seenTimeouts.at(-1)).toBe(3600);

		const capped = await tool.execute(
			"t",
			{ task: "检查 117", timeout_minutes: 90 } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(capped)).toContain("3600 秒");
		expect(seenTimeouts.at(-1)).toBe(3600);

		const timeoutText = formatDelegateResult(
			{
				ok: false,
				status: "timeout",
				error: "timed out after 70s",
				output: '[claude-code:unrecognized_model] {"model":"deepseek-v4-flash"}\n117 重建已进行到 80%',
			},
			"Claude Code",
			70,
		);
		expect(timeoutText).toContain("超时：等待 70 秒后已停止");
		expect(timeoutText).toContain("117 重建已进行到 80%");
		expect(timeoutText).not.toContain("unrecognized_model");

		const failingDir = setup();
		const failingTool = createShuiDelegateTool(failingDir, {
			now: new Date(),
			cwd: failingDir,
			fullAuto: true,
			agentOverride: agent,
			spawnWorker: async () => ({ error: "boom" }),
		});
		const failed = await failingTool.execute("t", { task: "检查 117" } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(failed)).toContain("启动翠花失败：boom");
		expect(chatHistory(failingDir).tasks).toEqual([]);
	});
});

describe("Shui agent chat routing", () => {
	it("appends a normal agent reply and passes conversation seed", async () => {
		const dir = setup();
		const calls: ShuiAgentTurnOptions[] = [];
		const agentTurn = async (options: ShuiAgentTurnOptions): Promise<ShuiAgentTurnResult> => {
			calls.push(options);
			return { reply: "在。" };
		};
		const result = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "在吗",
			now: new Date("2026-12-27T10:00:00Z"),
			agentTurn,
		});
		expect(result.reply.text).toBe("在。");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.prompt).toBe("在吗");
		expect(chatHistory(dir).messages.map((m) => [m.author, m.text])).toEqual([
			["user", "在吗"],
			["shui", "在。"],
		]);
	});

	it("turns a blocked risky tool into an approval question and executes once confirmed", async () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		const calls: ShuiAgentTurnOptions[] = [];
		let turn = 0;
		const agentTurn = async (options: ShuiAgentTurnOptions): Promise<ShuiAgentTurnResult> => {
			calls.push(options);
			turn += 1;
			if (turn === 1) {
				const pendingApproval = createOrGetPendingApproval(
					dir,
					{
						toolName: "bash",
						fingerprint: "fp-restart",
						summary: "执行命令：systemctl restart nginx",
						scope: "本机",
					},
					now,
				);
				return { reply: "需要确认", pendingApproval };
			}
			return { reply: "已经重启好了。" };
		};
		const first = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "重启一下 nginx",
			now,
			agentTurn,
		});
		expect(first.reply.kind).toBe("question");
		expect(first.reply.approval).toBe(true);
		expect(first.reply.tool_approval_id).toBeTruthy();
		expect(first.reply.text).toContain("systemctl restart nginx");
		expect(openToolApprovals(dir, now).length).toBe(1);

		const approvedResult = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "同意",
			questionId: first.reply.id,
			now: new Date(now.getTime() + 1000),
			agentTurn,
		});
		expect(approvedResult.reply.text).toBe("已经重启好了。");
		expect(calls).toHaveLength(2);
		expect(calls[1]?.prompt).toContain("用户已同意操作");
		const history = chatHistory(dir);
		const question = history.messages.find((m) => m.id === first.reply.id);
		expect(question?.answered_at).toBeTruthy();
		expect(question?.resolution).toBe("approved");
		expect(history.messages.at(-1)?.text).toBe("已经重启好了。");
	});

	it("rejects a pending tool approval without running the agent", async () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		const approval = createOrGetPendingApproval(
			dir,
			{ toolName: "write", fingerprint: "fp-write", summary: "写入文件：/tmp/a", scope: "/tmp/a" },
			now,
		);
		const question = {
			id: "cm-q-reject",
			at: now.toISOString(),
			author: "shui" as const,
			text: approvalQuestionText(approval),
			kind: "question" as const,
			approval: true,
			tool_approval_id: approval.id,
		};
		// Seed the question via an initial agent turn so chat state is realistic.
		const first = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "写文件",
			now,
			agentTurn: async () => ({ reply: question.text, pendingApproval: approval }),
		});
		let called = 0;
		const result = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "拒绝",
			questionId: first.reply.id,
			now: new Date(now.getTime() + 1000),
			agentTurn: async () => {
				called += 1;
				return { reply: "不该执行" };
			},
		});
		expect(called).toBe(0);
		expect(result.reply.text).toBe("已拒绝。");
		expect(openToolApprovals(dir, new Date(now.getTime() + 1000))).toEqual([]);
		expect(loadRejected(dir)).toBe(true);
	});

	it("lets tool approval question ids bypass inbox routing and settles expired questions", async () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		const approval = createOrGetPendingApproval(
			dir,
			{ toolName: "write", fingerprint: "fp-expire", summary: "写入文件：/tmp/x", scope: "/tmp/x" },
			now,
		);
		const first = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "写文件",
			now,
			agentTurn: async () => ({ reply: approvalQuestionText(approval), pendingApproval: approval }),
		});
		const service = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto: () => {} });
		try {
			const routed = await routePendingChatReply(service, {
				text: "同意",
				questionId: first.reply.id,
				now: new Date(now.getTime() + 1000),
			});
			expect(routed).toBeUndefined();
		} finally {
			await service.close();
		}
		// Expire the approval, then the next reply closes the stale question and clears pending state.
		const late = new Date(now.getTime() + 40 * 60_000);
		const stale = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "同意",
			questionId: first.reply.id,
			now: late,
			agentTurn: async () => {
				throw new Error("should not run");
			},
		});
		expect(stale.reply.text).toContain("失效");
		const question = chatHistory(dir).messages.find((m) => m.id === first.reply.id);
		expect(question?.resolved_at).toBeTruthy();
		expect(question?.resolution).toBe("closed");
	});

	it("asks which approval when several are open and honors an ordinal binding", async () => {
		const dir = setup();
		const now = new Date("2026-12-27T10:00:00Z");
		const a = createOrGetPendingApproval(
			dir,
			{ toolName: "bash", fingerprint: "fp-a", summary: "执行命令：systemctl restart a", scope: "本机" },
			now,
		);
		const b = createOrGetPendingApproval(
			dir,
			{ toolName: "bash", fingerprint: "fp-b", summary: "执行命令：systemctl restart b", scope: "本机" },
			now,
		);
		const asked = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "同意",
			now,
			agentTurn: async () => {
				throw new Error("should not run");
			},
		});
		expect(asked.reply.text).toContain("现在有 2 个待确认操作");
		expect(asked.reply.text).toContain(a.id);
		expect(asked.reply.text).toContain(b.id);
		expect(openToolApprovals(dir, now).length).toBe(2);

		const calls: ShuiAgentTurnOptions[] = [];
		const picked = await sendChatMessage({
			agentDir: dir,
			cwd: dir,
			text: "同意 1",
			now: new Date(now.getTime() + 1000),
			agentTurn: async (options) => {
				calls.push(options);
				return { reply: "处理好了" };
			},
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.prompt).toContain(a.id);
		expect(picked.reply.text).toBe("处理好了");
	});
});

function loadRejected(dir: string): boolean {
	const raw = JSON.parse(readFileSync(join(dir, "assistant", "chat-tool-approvals.json"), "utf8")) as {
		approvals?: Array<{ status?: string }>;
	};
	return Boolean(raw.approvals?.some((entry) => entry.status === "rejected"));
}
