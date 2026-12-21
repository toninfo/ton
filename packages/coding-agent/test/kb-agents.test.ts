import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { formatAutoContext, gatherAutoContext } from "../src/extensions/assistant/auto-context.ts";
import { buildChatPrompt } from "../src/extensions/assistant/chat.ts";
import { loadAgentsConfig, patchAgentsConfig } from "../src/extensions/kb/agents/config.ts";
import { formatRecentAgentContext, readRecentAgentSessions } from "../src/extensions/kb/agents/recent.ts";
import { redactSecrets } from "../src/extensions/kb/agents/redact.ts";
import { listAgentSources } from "../src/extensions/kb/agents/sources.ts";
import { syncAgentSource } from "../src/extensions/kb/agents/sync.ts";
import { AGENT_KB_ROOT_ID } from "../src/extensions/kb/agents/types.ts";
import { runCollector } from "../src/extensions/kb/archive/sync.ts";
import { loadKbConfig } from "../src/extensions/kb/config.ts";
import { createKbService } from "../src/extensions/kb/service.ts";
import { createMcpTools } from "../src/extensions/mcp-server/tools.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function jsonlLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

function makeClaudeFixture() {
	const agentDir = temp("ton-agent-claude-");
	const archiveRoot = temp("ton-agent-archive-");
	const home = temp("ton-claude-home-");
	const projectDir = temp("ton-claude-project-");
	writeFileSync(join(projectDir, "CLAUDE.md"), "# 项目规则\n部署前先跑测试。\n", "utf8");
	const projectEncoded = join(home, "projects", "-home-work");
	const memoryDir = join(projectEncoded, "memory");
	mkdirSync(memoryDir, { recursive: true });
	writeFileSync(join(home, "CLAUDE.md"), "# 全局规则\ntoken = sk-abcdefghijklmnopqrstuvwxyz123456\n", "utf8");
	writeFileSync(join(memoryDir, "deploy.md"), "# 部署记忆\n记得备份 .env。\n", "utf8");
	writeFileSync(join(memoryDir, "user_credentials.md"), "# 凭证\npassword=super-secret-value\n", "utf8");
	const lines = [
		{ type: "custom-title", customTitle: "修复部署", sessionId: "abc-123" },
		{
			type: "user",
			isMeta: true,
			timestamp: "2026-12-21T01:00:00.000Z",
			cwd: projectDir,
			message: { role: "user", content: "<command-name>/clear</command-name>" },
		},
		{
			type: "user",
			timestamp: "2026-12-21T01:01:00.000Z",
			cwd: projectDir,
			gitBranch: "main",
			message: {
				role: "user",
				content: "把首页动画改好，顺便清理 token sk-abcdefghijklmnopqrstuvwxyz123456",
			},
		},
		{
			type: "assistant",
			timestamp: "2026-12-21T01:02:00.000Z",
			cwd: projectDir,
			message: {
				role: "assistant",
				model: "deepseek-v4-flash",
				content: [
					{ type: "text", text: "已改好首页动画并提交。" },
					{ type: "tool_use", name: "Edit", input: { file_path: "/tmp/proj/Home.vue" } },
				],
			},
		},
		{
			type: "user",
			timestamp: "2026-12-21T01:03:00.000Z",
			cwd: projectDir,
			message: { role: "user", content: [{ type: "tool_result", content: "ok" }] },
		},
		{
			type: "user",
			isSidechain: true,
			timestamp: "2026-12-21T01:04:00.000Z",
			message: { role: "user", content: "子代理内部提示，不应汇总" },
		},
	];
	const file = join(projectEncoded, "abc-123.jsonl");
	writeFileSync(file, lines.map(jsonlLine).join(""), "utf8");
	patchAgentsConfig(agentDir, {
		enabled: { "claude-code": true },
		sources: { "claude-code": { home, maxSessions: 10 } },
	});
	return { agentDir, archiveRoot, home, projectDir, file };
}

function makeCodexFixture() {
	const agentDir = temp("ton-agent-codex-");
	const archiveRoot = temp("ton-agent-archive-");
	const home = temp("ton-codex-home-");
	const projectDir = temp("ton-codex-project-");
	writeFileSync(join(projectDir, "AGENTS.md"), "# 项目 Agent 规则\n先读代码再改。\n", "utf8");
	writeFileSync(join(home, "AGENTS.md"), "# Codex 全局规则\n不要碰生产库。\n", "utf8");
	const sessionId = "01a27dff-ab1c-7b92-bdeb-24aed64d07c9";
	writeFileSync(
		join(home, "session_index.jsonl"),
		jsonlLine({ id: sessionId, thread_name: "检查自启服务", updated_at: "2026-12-21T02:02:00.000Z" }),
		"utf8",
	);
	const dir = join(home, "sessions", "2026", "12", "21");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `rollout-2026-12-21T02-00-00-${sessionId}.jsonl`);
	const lines = [
		{
			type: "session_meta",
			timestamp: "2026-12-21T02:00:00.000Z",
			payload: { id: sessionId, session_id: sessionId, cwd: projectDir, timestamp: "2026-12-21T02:00:00.000Z" },
		},
		{
			type: "turn_context",
			timestamp: "2026-12-21T02:00:01.000Z",
			payload: { cwd: projectDir, model: "deepseek-v4-flash" },
		},
		{
			type: "response_item",
			timestamp: "2026-12-21T02:00:02.000Z",
			payload: {
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "# AGENTS.md instructions\n<INSTRUCTIONS>内置指令</INSTRUCTIONS>" }],
			},
		},
		{
			type: "response_item",
			timestamp: "2026-12-21T02:00:03.000Z",
			payload: { type: "message", role: "user", content: [{ type: "input_text", text: "检查 systemd 自启服务" }] },
		},
		{
			type: "response_item",
			timestamp: "2026-12-21T02:00:05.000Z",
			payload: {
				type: "function_call",
				name: "apply_patch",
				arguments: "*** Begin Patch\n*** Update File: /tmp/server.ts\n",
			},
		},
		{
			type: "response_item",
			timestamp: "2026-12-21T02:00:09.000Z",
			payload: {
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "检查完毕，三个服务已 enable。" }],
			},
		},
	];
	writeFileSync(file, lines.map(jsonlLine).join(""), "utf8");
	patchAgentsConfig(agentDir, {
		enabled: { codex: true },
		sources: { codex: { home, maxSessions: 10 } },
	});
	return { agentDir, archiveRoot, home, projectDir, file, sessionId };
}

function makeOpencodeFixture() {
	const agentDir = temp("ton-agent-opencode-");
	const archiveRoot = temp("ton-agent-archive-");
	const dataDir = temp("ton-opencode-data-");
	const configDir = temp("ton-opencode-config-");
	const projectDir = temp("ton-opencode-project-");
	writeFileSync(join(configDir, "AGENTS.md"), "# OpenCode 规则\n回复用中文。\n", "utf8");
	writeFileSync(join(configDir, "role.md"), "# 角色\n你是 Aies。\n", "utf8");
	writeFileSync(join(projectDir, "AGENTS.md"), "# 项目规则\n先看 README。\n", "utf8");
	const dbPath = join(dataDir, "opencode.db");
	const db = new DatabaseSync(dbPath);
	db.exec(`
		CREATE TABLE session (
			id TEXT PRIMARY KEY,
			parent_id TEXT,
			title TEXT,
			directory TEXT,
			model TEXT,
			time_created INTEGER,
			time_updated INTEGER
		);
		CREATE TABLE message (
			id TEXT PRIMARY KEY,
			session_id TEXT,
			time_created INTEGER,
			data TEXT
		);
		CREATE TABLE part (
			id TEXT PRIMARY KEY,
			message_id TEXT,
			session_id TEXT,
			time_created INTEGER,
			data TEXT
		);
	`);
	const created = new Date("2026-12-21T03:00:00.000Z").getTime();
	db.prepare(
		"INSERT INTO session(id, parent_id, title, directory, model, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)",
	).run(
		"ses_test1",
		null,
		"数据库索引优化",
		projectDir,
		JSON.stringify({ providerID: "deepseek", id: "v4" }),
		created,
		created + 60000,
	);
	const messages = [
		["msg_u", "user", created, { role: "user", time: { created } }, "给慢查询加索引"],
		[
			"msg_a",
			"assistant",
			created + 2000,
			{ role: "assistant", time: { created: created + 2000 } },
			"已加上索引，查询从 2s 降到 80ms。",
		],
	] as const;
	for (const [id, , time, data, text] of messages) {
		db.prepare("INSERT INTO message(id, session_id, time_created, data) VALUES (?, ?, ?, ?)").run(
			id,
			"ses_test1",
			time,
			JSON.stringify(data),
		);
		db.prepare("INSERT INTO part(id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)").run(
			`part_${id}`,
			id,
			"ses_test1",
			time,
			JSON.stringify({ type: "text", text }),
		);
	}
	db.prepare("INSERT INTO part(id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)").run(
		"part_reason",
		"msg_a",
		"ses_test1",
		created + 1500,
		JSON.stringify({ type: "reasoning", text: "内部推理，不应写入摘要" }),
	);
	db.close();
	patchAgentsConfig(agentDir, {
		enabled: { opencode: true },
		sources: { opencode: { home: dataDir, configDir, maxSessions: 10 } },
	});
	return { agentDir, archiveRoot, dataDir, configDir, projectDir, dbPath };
}

describe("agent knowledge sources", () => {
	it("redacts common secret shapes from excerpts", () => {
		const text = redactSecrets(
			"key=sk-abcdefghijklmnopqrstuvwxyz123456 password: hunter2 token Bearer abcdefghijklmnop",
		);
		expect(text).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
		expect(text).not.toContain("hunter2");
		expect(text).not.toContain("abcdefghijklmnop");
		expect(text).toContain("[REDACTED]");
	});

	it("syncs Claude Code memories and session summaries incrementally", async () => {
		const { agentDir, archiveRoot, projectDir, file } = makeClaudeFixture();
		const first = syncAgentSource(agentDir, "claude-code", archiveRoot);
		expect(first.ok).toBe(true);
		expect(first.sessions).toBe(1);
		expect(first.memories).toBeGreaterThanOrEqual(3);

		const summaryPath = join(archiveRoot, "agents", "claude-code", "sessions", "abc-123.md");
		const summary = readFileSync(summaryPath, "utf8");
		expect(summary).toContain("修复部署");
		expect(summary).toContain("把首页动画改好");
		expect(summary).toContain("已改好首页动画并提交。");
		expect(summary).toContain("/tmp/proj/Home.vue");
		expect(summary).not.toContain("子代理内部提示");
		expect(summary).not.toContain("<command-name>");
		expect(summary).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
		expect(summary).toContain("[REDACTED]");

		const globalMemory = readFileSync(join(archiveRoot, "agents", "claude-code", "memory", "CLAUDE.md"), "utf8");
		expect(globalMemory).toContain("全局规则");
		expect(globalMemory).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
		expect(
			existsSync(join(archiveRoot, "agents", "claude-code", "memory", "projects", "-home-work", "deploy.md")),
		).toBe(true);
		expect(
			existsSync(
				join(archiveRoot, "agents", "claude-code", "memory", "projects", "-home-work", "user_credentials.md"),
			),
		).toBe(false);
		const projectMemory = readdirProjectFiles(archiveRoot, "claude-code");
		// 项目 CLAUDE.md 以路径 slug 存放，内容应被复制
		expect(projectMemory.some((path) => path.endsWith("/CLAUDE.md"))).toBe(true);
		expect(
			projectMemory
				.map((path) => readFileSync(join(archiveRoot, "agents", "claude-code", "memory", path), "utf8"))
				.join("\n"),
		).toContain("部署前先跑测试");

		const recent = readRecentAgentSessions(agentDir, { agent: "claude-code" });
		expect(recent).toHaveLength(1);
		expect(recent[0]).toMatchObject({ agent: "claude-code", title: "修复部署" });
		expect(recent[0]?.path).toBe(summaryPath);
		expect(recent[0]?.excerpt).toContain("首页动画");
		expect(formatRecentAgentContext(agentDir, { sinceDays: 0 })).toContain("Claude Code");
		expect(formatRecentAgentContext(agentDir, { sinceDays: 0 })).toContain("修复部署");

		expect(loadKbConfig(agentDir).roots.some((root) => root.id === AGENT_KB_ROOT_ID)).toBe(true);
		expect(listAgentSources(agentDir).find((source) => source.id === "claude-code")).toMatchObject({
			enabled: true,
			status: "ready",
		});

		// 追加新轮次后只增量读取新增内容，摘要更新且不重复旧消息
		writeFileSync(
			file,
			[
				jsonlLine({
					type: "user",
					timestamp: "2026-12-21T01:05:00.000Z",
					cwd: projectDir,
					message: { role: "user", content: "再补一个单元测试" },
				}),
				jsonlLine({
					type: "assistant",
					timestamp: "2026-12-21T01:06:00.000Z",
					cwd: projectDir,
					message: { role: "assistant", content: [{ type: "text", text: "单元测试补完了。" }] },
				}),
			].join(""),
			{ flag: "a" },
		);
		const second = syncAgentSource(agentDir, "claude-code", archiveRoot);
		expect(second.ok).toBe(true);
		expect(second.written).toBeGreaterThanOrEqual(1);
		const updated = readFileSync(summaryPath, "utf8");
		expect(updated).toContain("再补一个单元测试");
		expect(updated).toContain("单元测试补完了。");
		expect(updated.match(/把首页动画改好/g)?.length).toBe(1);
		expect(updated.match(/再补一个单元测试/g)?.length).toBe(1);

		// 未变化时不再写摘要
		const third = syncAgentSource(agentDir, "claude-code", archiveRoot);
		expect(third.written).toBe(0);

		// KB reindex 后 Agent 内容可检索
		const run = await runCollector(agentDir, "claude-code", archiveRoot);
		expect(run[0]?.ok).toBe(true);
		const service = createKbService(agentDir);
		const status = await service.status();
		const root = status.roots.find((entry) => entry.id === AGENT_KB_ROOT_ID);
		expect(root?.docs).toBeGreaterThan(0);

		// Shui 对话与自动任务上下文都能看到最近活跃
		const prompt = buildChatPrompt(
			agentDir,
			[],
			"把我在 Claude Code 做的事交给 work agent 继续",
			new Date("2026-12-22T00:00:00.000Z"),
		);
		expect(prompt).toContain("最近在其它编程 Agent");
		expect(prompt).toContain("修复部署");
		const autoContext = await gatherAutoContext(
			agentDir,
			{ repoRoots: [], workspaces: [], skillRoots: [] },
			{ title: "继续首页动画", context: null },
		);
		expect(autoContext.agentActivity).toContain("修复部署");
		expect(formatAutoContext(autoContext)).toContain("最近在其它编程 Agent");

		// 停用后卸载 KB 根
		patchAgentsConfig(agentDir, { enabled: { "claude-code": false } });
		await createKbService(agentDir).status();
		expect(loadKbConfig(agentDir).roots.some((entry) => entry.id === AGENT_KB_ROOT_ID)).toBe(false);
	});

	it("syncs Codex session index, rollout summaries and AGENTS.md", async () => {
		const { agentDir, archiveRoot, projectDir, sessionId } = makeCodexFixture();
		const result = syncAgentSource(agentDir, "codex", archiveRoot);
		expect(result.ok).toBe(true);
		const summaryPath = join(archiveRoot, "agents", "codex", "sessions", `${sessionId}.md`);
		const summary = readFileSync(summaryPath, "utf8");
		expect(summary).toContain("检查自启服务");
		expect(summary).toContain("检查 systemd 自启服务");
		expect(summary).toContain("检查完毕，三个服务已 enable。");
		expect(summary).toContain("/tmp/server.ts");
		expect(summary).not.toContain("内置指令");
		expect(summary).toContain("deepseek-v4-flash");

		const memoryDir = join(archiveRoot, "agents", "codex", "memory");
		expect(readFileSync(join(memoryDir, "AGENTS.md"), "utf8")).toContain("Codex 全局规则");
		const projectFiles = readdirProjectFiles(archiveRoot, "codex");
		expect(projectFiles.map((path) => readFileSync(join(memoryDir, path), "utf8")).join("\n")).toContain(
			"项目 Agent 规则",
		);

		const recent = readRecentAgentSessions(agentDir, { agent: "codex" });
		expect(recent[0]).toMatchObject({ agent: "codex", title: "检查自启服务", project: basename(projectDir) });
		expect(recent[0]?.path).toBe(summaryPath);
		expect(recent[0]?.cwd).toBe(projectDir);

		const tools = createMcpTools();
		const recentTool = tools.find((tool) => tool.name === "agent_sessions_recent");
		expect(recentTool).toBeDefined();
		const output = await recentTool!.handler({ agent: "codex", limit: 5 }, { agentDir, cwd: agentDir });
		const payload = JSON.parse(output.content[0]?.text ?? "{}") as { count: number; items: Array<{ title: string }> };
		expect(payload.count).toBe(1);
		expect(payload.items[0]?.title).toBe("检查自启服务");
		const statusTool = tools.find((tool) => tool.name === "agent_memory_status");
		expect(statusTool).toBeDefined();
		const statusOutput = await statusTool!.handler({}, { agentDir, cwd: agentDir });
		expect(statusOutput.content[0]?.text).toContain("codex");
	});

	it("syncs OpenCode SQLite sessions (read-only) and config memories", () => {
		const { agentDir, archiveRoot, dbPath, projectDir } = makeOpencodeFixture();
		const before = readFileSync(dbPath);
		const result = syncAgentSource(agentDir, "opencode", archiveRoot);
		expect(result.ok).toBe(true);
		const summaryPath = join(archiveRoot, "agents", "opencode", "sessions", "ses_test1.md");
		const summary = readFileSync(summaryPath, "utf8");
		expect(summary).toContain("数据库索引优化");
		expect(summary).toContain("给慢查询加索引");
		expect(summary).toContain("已加上索引，查询从 2s 降到 80ms。");
		expect(summary).not.toContain("内部推理");
		expect(summary).toContain("deepseek/v4");
		expect(summary).toContain(projectDir);
		expect(readFileSync(dbPath)).toEqual(before);

		const memoryDir = join(archiveRoot, "agents", "opencode", "memory");
		expect(readFileSync(join(memoryDir, "AGENTS.md"), "utf8")).toContain("OpenCode 规则");
		expect(readFileSync(join(memoryDir, "role.md"), "utf8")).toContain("你是 Aies");
		const projectFiles = readdirProjectFiles(archiveRoot, "opencode");
		expect(projectFiles.length).toBeGreaterThanOrEqual(1);
		const recent = readRecentAgentSessions(agentDir, { agent: "opencode" });
		expect(recent[0]).toMatchObject({ agent: "opencode", title: "数据库索引优化" });
		expect(recent[0]?.path).toBe(summaryPath);
		expect(loadAgentsConfig(agentDir).enabled?.opencode).toBe(true);

		// 再次同步没有变化时不重写摘要
		const again = syncAgentSource(agentDir, "opencode", archiveRoot);
		expect(again.ok).toBe(true);
		expect(again.written).toBe(0);
	});

	it("only lists agent sources detected locally or already enabled", () => {
		const agentDir = temp("ton-agent-detect-");
		const emptyHome = temp("ton-agent-empty-home-");
		const emptyConfig = temp("ton-agent-empty-config-");
		patchAgentsConfig(agentDir, {
			sources: {
				"claude-code": { home: emptyHome },
				codex: { home: emptyHome },
				opencode: { home: emptyHome, configDir: emptyConfig },
			},
		});
		expect(listAgentSources(agentDir)).toEqual([]);

		patchAgentsConfig(agentDir, { enabled: { codex: true } });
		const sources = listAgentSources(agentDir);
		expect(sources.map((source) => source.id)).toEqual(["codex"]);
		expect(sources[0]).toMatchObject({ enabled: true, status: "needs-config" });
	});
});

function readdirProjectFiles(archiveRoot: string, agent: string): string[] {
	const base = join(archiveRoot, "agents", agent, "memory");
	const out: string[] = [];
	const walk = (dir: string, rel: string): void => {
		if (!existsSync(dir)) return;
		for (const name of readdirSync(dir)) {
			const abs = join(dir, name);
			const childRel = rel ? `${rel}/${name}` : name;
			if (statSync(abs).isDirectory()) {
				if (childRel.startsWith("project-files")) walk(abs, childRel);
			} else if (childRel.startsWith("project-files")) {
				out.push(childRel);
			}
		}
	};
	walk(base, "");
	return out;
}
