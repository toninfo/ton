/**
 * ton 对外 MCP 服务器（stdio、NDJSON JSON-RPC）。
 * 工具名与 spc 兼容，内部全部转调 ton 的 kb / memory / assistant 服务。
 */

import { createInterface } from "node:readline";
import { APP_NAME } from "../../config.ts";
import { createMcpTools, type McpTool, type McpToolContext } from "./tools.ts";

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const DEFAULT_PROTOCOL_VERSION = MCP_PROTOCOL_VERSIONS[0];

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export interface McpServeOptions extends McpToolContext {
	input: NodeJS.ReadableStream;
	output: NodeJS.WritableStream;
	error?: (line: string) => void;
}

function ok(id: string | number | null, result: unknown): JsonRpcResponse {
	return { jsonrpc: "2.0", id, result };
}

function fail(id: string | number | null, code: number, message: string): JsonRpcResponse {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

function pickVersion(params: Record<string, unknown> | undefined): string {
	const requested = params?.protocolVersion;
	if (typeof requested === "string" && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
		return requested;
	}
	return DEFAULT_PROTOCOL_VERSION;
}

function toolsPayload(tools: McpTool[]): unknown {
	return {
		tools: tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			inputSchema: tool.inputSchema,
		})),
	};
}

async function handle(
	request: JsonRpcRequest,
	tools: McpTool[],
	ctx: McpToolContext,
): Promise<JsonRpcResponse | undefined> {
	const id = request.id ?? null;
	switch (request.method) {
		case "initialize":
			return ok(id, {
				protocolVersion: pickVersion(request.params),
				capabilities: { tools: {} },
				serverInfo: { name: APP_NAME, version: "1.1.5" },
			});
		case "notifications/initialized":
			return undefined;
		case "ping":
			return ok(id, {});
		case "tools/list":
			return ok(id, toolsPayload(tools));
		case "tools/call": {
			const params = request.params ?? {};
			const name = typeof params.name === "string" ? params.name : "";
			const tool = tools.find((entry) => entry.name === name);
			if (!tool) return fail(id, -32602, `unknown tool: ${name}`);
			const args =
				typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
					? (params.arguments as Record<string, unknown>)
					: {};
			try {
				return ok(id, await tool.handler(args, ctx));
			} catch (error) {
				return ok(id, {
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					isError: true,
				});
			}
		}
		default:
			return fail(id, -32601, `method not found: ${request.method}`);
	}
}

/** 读取 NDJSON 请求并逐条处理；只向 output 写 JSON。 */
export async function serveMcp(options: McpServeOptions): Promise<void> {
	const io = { input: options.input, output: options.output };
	const tools = createMcpTools();
	const ctx: McpToolContext = { agentDir: options.agentDir, cwd: options.cwd };
	const write = (response: JsonRpcResponse | undefined) => {
		if (response) io.output.write(`${JSON.stringify(response)}\n`);
	};
	const pending: Promise<void>[] = [];
	let queue: Promise<void> = Promise.resolve();
	const rl = createInterface({ input: io.input, crlfDelay: Number.POSITIVE_INFINITY });
	rl.on("line", (line) => {
		const text = line.trim();
		if (!text) return;
		let parsed: JsonRpcRequest;
		try {
			parsed = JSON.parse(text) as JsonRpcRequest;
		} catch {
			write(fail(null, -32700, "parse error"));
			return;
		}
		// 请求按到达顺序串行处理，避免 tools/call 之间的读写竞态。
		queue = queue
			.then(() => handle(parsed, tools, ctx))
			.then(
				(response) => write(response),
				(error: unknown) => {
					write(fail(parsed.id ?? null, -32603, error instanceof Error ? error.message : String(error)));
				},
			);
		pending.push(queue);
	});
	await new Promise<void>((resolve) => rl.once("close", () => resolve()));
	await Promise.all(pending);
}

/** `ton mcp serve`。 */
export async function runMcpServe(
	args: string[],
	options: McpToolContext & { error?: (line: string) => void },
): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		(options.error ?? console.error)(`Usage: ton mcp serve\n\nServe ton tools over stdio for MCP clients.`);
		return 0;
	}
	await serveMcp({ input: process.stdin, output: process.stdout, agentDir: options.agentDir, cwd: options.cwd });
	return 0;
}
