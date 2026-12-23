import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { serveMcp } from "../src/extensions/mcp-server/server.ts";

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-mcp-"));
}

async function runSession(messages: Array<Record<string, unknown> | string>, agentDir: string) {
	const input = new PassThrough();
	const output = new PassThrough();
	const chunks: string[] = [];
	output.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
	const done = serveMcp({ input, output, agentDir, cwd: process.cwd() });
	for (const message of messages) {
		input.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
	}
	input.end();
	await done;
	return chunks
		.join("")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("ton mcp server", () => {
	it("initializes and lists the spc-compatible tool set", async () => {
		const responses = await runSession(
			[
				{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
				{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			],
			tempAgentDir(),
		);
		const init = responses[0]?.result as { protocolVersion: string; serverInfo: { name: string } };
		expect(init.protocolVersion).toBe("2025-06-18");
		expect(init.serverInfo.name).toBe("ton");
		const list = responses[1]?.result as { tools: Array<{ name: string }> };
		const names = list.tools.map((tool) => tool.name);
		expect(names).toHaveLength(31);
		for (const expected of [
			"agent_sessions_recent",
			"agent_memory_status",
			"write_memory",
			"list_memories",
			"task_add",
			"task_list",
			"knowledge_search",
			"spc_semantic_search",
			"wechat_archive_search",
			"ton_assistant_items",
			"resolve_colleague",
			"shui_chat",
			"shui_history",
		]) {
			expect(names).toContain(expected);
		}
	});

	it("reads the owner Shui chat history via the local MCP tool", async () => {
		const agentDir = tempAgentDir();
		const responses = await runSession(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "shui_history", arguments: { limit: 10 } },
				},
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "shui_chat", arguments: { message: "" } },
				},
			],
			agentDir,
		);
		const byId = new Map(responses.map((response) => [response.id, response]));
		const history = JSON.parse(
			((byId.get(1)?.result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}") as string,
		);
		expect(history).toMatchObject({ schema: 1, messages: [], total: 0 });
		expect((byId.get(2)?.result as { isError?: boolean }).isError).toBe(true);
	});

	it("writes memories and lists tasks", async () => {
		const agentDir = tempAgentDir();
		const responses = await runSession(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "write_memory", arguments: { title: "MCP 记忆", kind: "note" } },
				},
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "task_add", arguments: { title: "MCP 任务", due: "2026-12-09" } },
				},
				{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "task_list", arguments: {} } },
				{
					jsonrpc: "2.0",
					id: 4,
					method: "tools/call",
					params: { name: "wechat_archive_search", arguments: {} },
				},
			],
			agentDir,
		);
		const byId = new Map(responses.map((response) => [response.id, response]));
		const memoryText = (byId.get(1)?.result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
		expect(memoryText).toContain("MCP 记忆");
		const taskList = (byId.get(3)?.result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}";
		expect(JSON.parse(taskList).items[0].title).toBe("MCP 任务");
		const wechat = byId.get(4)?.result as { isError?: boolean; content: Array<{ text: string }> };
		expect(wechat.isError).toBe(true);
		expect(wechat.content[0]?.text).toContain("archive_unavailable");
	});

	it("resolves colleagues from people alias file", async () => {
		const agentDir = tempAgentDir();
		writeFileSync(
			join(agentDir, "people-aliases.yaml"),
			[
				"version: 1",
				"people:",
				'  - canonical: "张三"',
				'    preferred: "三哥"',
				'    note: "测试"',
				"  - canonical: 李四",
				"    preferred: 李老师",
				'    aliases: ["AliasFour"]',
				"  - canonical: 甲",
				'    aliases: ["重名"]',
				"  - canonical: 乙",
				'    aliases: ["重名"]',
			].join("\n"),
		);
		const responses = await runSession(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "resolve_colleague",
						arguments: { name: " 三 哥 ", names: ["aliasfour", "重名", "不存在"] },
					},
				},
			],
			agentDir,
		);
		const result = responses[0]?.result as { content: Array<{ text: string }> };
		const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
			aliasPath: string;
			exists: boolean;
			count: number;
			matches: Array<{
				query: string;
				matches: string[];
				ambiguous: boolean;
				details: Array<Record<string, string>>;
			}>;
		};
		expect(payload.aliasPath).toBe(join(agentDir, "people-aliases.yaml"));
		expect(payload.exists).toBe(true);
		expect(payload.count).toBe(4);
		expect(payload.matches).toEqual([
			{
				query: " 三 哥 ",
				matches: ["张三"],
				ambiguous: false,
				details: [{ canonical: "张三", preferred: "三哥", team: "", note: "测试", matched_by: "preferred" }],
			},
			{
				query: "aliasfour",
				matches: ["李四"],
				ambiguous: false,
				details: [{ canonical: "李四", preferred: "李老师", team: "", note: "", matched_by: "alias" }],
			},
			{
				query: "重名",
				matches: ["甲", "乙"],
				ambiguous: true,
				details: [
					{ canonical: "甲", preferred: "甲", team: "", note: "", matched_by: "alias" },
					{ canonical: "乙", preferred: "乙", team: "", note: "", matched_by: "alias" },
				],
			},
			{ query: "不存在", matches: [], ambiguous: false, details: [] },
		]);
	});

	it("returns JSON-RPC errors for unknown tools and parse failures", async () => {
		const responses = await runSession(
			[{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope", arguments: {} } }, "{bad json"],
			tempAgentDir(),
		);
		const byId = new Map(responses.map((response) => [response.id, response]));
		const unknown = byId.get(1) as { error?: { code: number } };
		expect(unknown.error?.code).toBe(-32602);
		const parseError = byId.get(null) as { error?: { code: number } };
		expect(parseError.error?.code).toBe(-32700);
	});
});
