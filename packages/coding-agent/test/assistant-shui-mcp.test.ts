import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runShuiAgentSession } from "../src/extensions/assistant/shui-agent-session.ts";
import {
	createShuiMcpGuard,
	isReadOnlyMcpTool,
	loadShuiMcpConfig,
	SHUI_MCP_WRITE_REASON,
	shuiSkillRoots,
	splitMcpToolName,
} from "../src/extensions/assistant/shui-mcp.ts";
import { classifyShuiToolCall } from "../src/extensions/assistant/shui-tool-policy.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-shui-mcp-"));
	dirs.push(dir);
	return dir;
}

describe("shui mcp config", () => {
	it("merges Claude Code MCP servers (minus disabled) with ton mcp.json and ensures ton-knowledge", () => {
		const home = setup();
		const agentDir = setup();
		writeFileSync(
			join(home, ".claude.json"),
			JSON.stringify({
				mcpServers: {
					"ton-knowledge": { type: "stdio", command: "ton", args: ["mcp", "serve"], env: {} },
					jenkins: { command: "node", args: ["/old/jenkins.mjs"] },
					penpot: { type: "http", url: "http://penpot.example.test/mcp" },
					silentis: { type: "http", url: "http://127.0.0.1:7703/mcp" },
					context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
					nextcloud: { command: "/nc/mcp" },
					rea: { command: "npx", args: ["-y", "rea-agents@6.4.0", "mcp"] },
				},
				disabledMcpServers: ["rea"],
			}),
		);
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					jenkins: { command: "node", args: ["/ton/jenkins.mjs"] },
					prometheus: { command: "node", args: ["/ton/prometheus.mjs"] },
					zentao: { type: "http", url: "http://zentao.example.test/mcp" },
				},
			}),
		);
		const loaded = loadShuiMcpConfig(agentDir, { homeDir: home, env: { TON_BIN: "/opt/ton/ton" } });
		const names = loaded.servers.map((server) => server.name).sort();
		expect(names).toEqual(["jenkins", "ton-knowledge", "zentao"]);
		for (const excluded of ["rea", "penpot", "silentis", "context7", "nextcloud", "prometheus"]) {
			expect(names).not.toContain(excluded);
		}
		const jenkins = loaded.servers.find((server) => server.name === "jenkins");
		expect((jenkins?.config as unknown as { args?: string[] }).args).toEqual(["/ton/jenkins.mjs"]);
		const tonKnowledge = loaded.servers.find((server) => server.name === "ton-knowledge");
		expect(tonKnowledge?.config).toMatchObject({ command: "/opt/ton/ton", args: ["mcp", "serve"] });
		expect(loaded.errors).toEqual([]);
	});

	it("adds ton-knowledge with the current ton command when Claude config is absent", () => {
		const home = setup();
		const agentDir = setup();
		const loaded = loadShuiMcpConfig(agentDir, {
			homeDir: home,
			env: { TON_BIN: "/opt/ton/cli.js" },
		});
		expect(loaded.servers.map((server) => server.name)).toEqual(["ton-knowledge"]);
		const entry = loaded.servers[0];
		expect(entry?.config).toMatchObject({
			command: process.execPath,
			args: ["/opt/ton/cli.js", "mcp", "serve"],
		});
	});
});

describe("shui read-only MCP policy", () => {
	it("splits mcp tool names into server and tool", () => {
		expect(splitMcpToolName("mcp__ton_knowledge__knowledge_search")).toEqual({
			server: "ton_knowledge",
			tool: "knowledge_search",
		});
		expect(splitMcpToolName("read")).toBeUndefined();
	});

	it("allows read-only MCP tools and blocks mutations", () => {
		const readOnly = [
			"mcp__zentao__get_my_tasks",
			"mcp__jenkins__jenkins_builds",
			"mcp__jenkins__jenkins_build_status",
			"mcp__jenkins__jenkins_ping",
			"mcp__prometheus__prometheus_query",
			"mcp__context7__resolve_library_id",
			"mcp__nextcloud__get_file",
			"mcp__nextcloud__list_directory",
			"mcp__nextcloud__unified_search",
			"mcp__ton_knowledge__knowledge_search",
			"mcp__ton_knowledge__wechat_archive_search",
			"mcp__ton_knowledge__resolve_colleague",
		];
		for (const name of readOnly) expect(isReadOnlyMcpTool(name), name).toBe(true);

		const writes = [
			"mcp__zentao__post_tasks",
			"mcp__zentao__put_tasks_taskID_start",
			"mcp__zentao__delete_tasks_taskID",
			"mcp__jenkins__jenkins_build",
			"mcp__jenkins__jenkins_rebuild",
			"mcp__jenkins__jenkins_stop_build",
			"mcp__nextcloud__send_mail",
			"mcp__nextcloud__create_event",
			"mcp__nextcloud__delete_file",
			"mcp__ton_knowledge__task_add",
			"mcp__ton_knowledge__write_memory",
			"mcp__ton_knowledge__wechat_archive_reindex",
			"mcp__ton_knowledge__ton_assistant_resolve",
			"mcp__silentis__create_session",
			"mcp__unknown__delete_widget",
		];
		for (const name of writes) expect(isReadOnlyMcpTool(name), name).toBe(false);
	});

	it("classifies mcp tools in the Shui tool policy even under Full Auto", () => {
		const read = classifyShuiToolCall("mcp__jenkins__jenkins_ping", {}, { fullAuto: false });
		expect(read.safe).toBe(true);
		const write = classifyShuiToolCall("mcp__jenkins__jenkins_build", {}, { fullAuto: true });
		expect(write.safe).toBe(false);
		expect(write.critical).toBe(true);
		expect(classifyShuiToolCall("codemode", { code: "" }, { fullAuto: false }).safe).toBe(true);
	});
});

describe("shui MCP guard", () => {
	function handlerFor(factory: ReturnType<typeof createShuiMcpGuard>) {
		let handler: ((event: unknown) => Promise<unknown>) | undefined;
		const pi = {
			on(event: string, fn: (event: unknown) => Promise<unknown>) {
				if (event === "tool_call") handler = fn;
				return () => {};
			},
		} as unknown as ExtensionAPI;
		factory(pi);
		if (!handler) throw new Error("tool_call handler was not registered");
		return handler;
	}

	it("blocks MCP writes and lets read-only calls through", async () => {
		const handler = handlerFor(createShuiMcpGuard({ reason: SHUI_MCP_WRITE_REASON }));
		const blocked = await handler({ toolName: "mcp__jenkins__jenkins_build", input: {} });
		expect(blocked).toMatchObject({ block: true, terminate: false, reason: SHUI_MCP_WRITE_REASON });
		const allowed = await handler({ toolName: "mcp__jenkins__jenkins_ping", input: {} });
		expect(allowed).toBeUndefined();
	});

	it("restricts read to skill roots when configured", async () => {
		const skillRoot = setup();
		const skillDir = join(skillRoot, "demo");
		mkdirSync(skillDir, { recursive: true });
		const skillFile = join(skillDir, "SKILL.md");
		writeFileSync(skillFile, "# demo\n");
		const handler = handlerFor(createShuiMcpGuard({ reason: "read-only", allowReadPaths: [skillRoot] }));
		expect(await handler({ toolName: "read", input: { path: skillFile } })).toBeUndefined();
		const blocked = await handler({ toolName: "read", input: { path: "/etc/hostname" } });
		expect(blocked).toMatchObject({ block: true, terminate: false });
	});

	it("loads shared skills through additionalSkillPaths", async () => {
		const agentDir = setup();
		const skillRoot = setup();
		const skillDir = join(skillRoot, "demo");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: demo-skill\ndescription: Demo skill for tests\n---\n# Demo\n",
		);
		const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({
			cwd: agentDir,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			systemPrompt: "test",
			appendSystemPromptOverride: () => [],
			additionalSkillPaths: [skillRoot],
		});
		await loader.reload();
		expect(loader.getSkills().skills.map((skill) => skill.name)).toContain("demo-skill");
	});

	it("finds shared skill roots from assistant settings", () => {
		const agentDir = setup();
		const skillRoot = setup();
		mkdirSync(join(agentDir, "assistant"), { recursive: true });
		writeFileSync(join(agentDir, "assistant", "settings.json"), JSON.stringify({ skillRoots: [skillRoot] }));
		expect(shuiSkillRoots(agentDir)).toEqual([skillRoot]);
	});
});

describe("shui session MCP lifecycle", () => {
	it("binds extensions when MCP is enabled and emits shutdown before dispose", async () => {
		const agentDir = setup();
		const calls: string[] = [];
		const events: unknown[] = [];
		let bound = false;
		const session = {
			setAutoCompactionEnabled() {},
			subscribe() {
				return () => {};
			},
			async prompt() {},
			getLastAssistantText() {
				return "ok";
			},
			model: { provider: "test", id: "model" },
			sessionManager: {},
			thinkingLevel: "off",
			async bindExtensions(bindings: { mode?: string }) {
				bound = true;
				calls.push(`bind:${bindings.mode}`);
			},
			extensionRunner: {
				hasHandlers(event: string) {
					return event === "session_shutdown";
				},
				async emit(event: unknown) {
					events.push(event);
				},
			},
			dispose() {
				calls.push("dispose");
			},
		};
		const createSession = (async () => ({ session, extensionsResult: {} })) as never;
		const result = await runShuiAgentSession({
			agentDir,
			cwd: agentDir,
			systemPrompt: "test",
			prompt: "hello",
			inMemory: true,
			mcp: true,
			createSession,
		});
		expect(result.assistantText).toBe("ok");
		expect(bound).toBe(true);
		expect(calls).toEqual(["bind:print", "dispose"]);
		expect(events).toEqual([{ type: "session_shutdown", reason: "quit" }]);
	});
});
