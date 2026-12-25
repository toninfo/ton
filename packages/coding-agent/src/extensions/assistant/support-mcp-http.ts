/** HTTP MCP server for colleagues: token auth, isolated channel context, approval requests. */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { APP_NAME } from "../../config.ts";
import {
	askSupportShui,
	authenticateSupportToken,
	createSupportRequest,
	loadSupportMcpConfig,
	SUPPORT_MCP_API_VERSION,
	type SupportColleague,
	supportEndpoint,
	supportPublicProfile,
	supportRequestStatus,
	supportWaitSeconds,
	waitSupportRequestStatus,
} from "./support-mcp.ts";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 1024 * 1024;

type RpcId = string | number | null;

interface RpcRequest {
	jsonrpc: "2.0";
	id?: RpcId;
	method?: string;
	params?: Record<string, unknown>;
}

interface SupportContext {
	agentDir: string;
	colleague: SupportColleague;
}

const tools = [
	{
		name: "shui_profile",
		description: "查看 Shui 的公开介绍与可用的助理 MCP 能力。",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "shui_ask",
		description: "向 Shui 提问。只适合问答和读取类请求；涉及写操作、发消息、改配置等请用 shui_request。",
		inputSchema: {
			type: "object",
			properties: { question: { type: "string", description: "要问 Shui 的问题" } },
			required: ["question"],
		},
	},
	{
		name: "shui_request",
		description:
			"提交任何需要 Shui/主人执行的请求，包括写操作、发消息、改配置等。会创建待审批事项推给主人；默认最多等待 30 秒（wait_seconds 可调，最大 300，0 表示立即返回），主人同意或拒绝后返回结果；超时仍为 pending_approval 时可用 shui_wait 继续等。",
		inputSchema: {
			type: "object",
			properties: {
				request: { type: "string", description: "完整说明要做什么、对象、范围、期望结果" },
				title: { type: "string", description: "可选短标题" },
				wait_seconds: {
					type: "number",
					description: "提交后等待审批结果的秒数，默认 30，最大 300；0 表示立即返回",
				},
			},
			required: ["request"],
		},
	},
	{
		name: "shui_wait",
		description: "等待已提交请求的审批结果（approved/rejected）或后续状态；超时返回 pending_approval。",
		inputSchema: {
			type: "object",
			properties: {
				request_id: { type: "string", description: "shui_request 返回的 request_id" },
				wait_seconds: {
					type: "number",
					description: "等待秒数，默认 30，最大 300；0 表示只查当前状态",
				},
			},
			required: ["request_id"],
		},
	},
	{
		name: "shui_check",
		description: "查询通过 shui_request 提交的请求状态与结果（立即返回，不等待）。",
		inputSchema: {
			type: "object",
			properties: { request_id: { type: "string", description: "shui_request 返回的 request_id" } },
			required: ["request_id"],
		},
	},
] as const;

function text(value: string, isError = false) {
	return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

function json(value: unknown) {
	return text(JSON.stringify(value, null, 2));
}

function rpcResult(id: RpcId, result: unknown) {
	return { jsonrpc: "2.0" as const, id, result };
}

function rpcError(id: RpcId, code: number, message: string) {
	return { jsonrpc: "2.0" as const, id, error: { code, message } };
}

function stringArg(args: Record<string, unknown>, key: string): string {
	return typeof args[key] === "string" ? (args[key] as string) : "";
}

async function callTool(name: string, args: Record<string, unknown>, ctx: SupportContext) {
	switch (name) {
		case "shui_profile":
			return json(supportPublicProfile(ctx.agentDir));
		case "shui_ask": {
			const question = stringArg(args, "question").trim();
			if (!question) return text("question 不能为空", true);
			const result = await askSupportShui(ctx.agentDir, ctx.colleague, question);
			return json({ schema: 1, reply: result.reply });
		}
		case "shui_request": {
			const request = stringArg(args, "request").trim();
			const title = stringArg(args, "title").trim();
			if (!request) return text("request 不能为空", true);
			const created = await createSupportRequest(ctx.agentDir, ctx.colleague, {
				request,
				...(title ? { title } : {}),
			});
			const waitSeconds = supportWaitSeconds(args.wait_seconds);
			if (waitSeconds <= 0) return json({ schema: 1, ...created });
			const latest = await waitSupportRequestStatus(ctx.agentDir, ctx.colleague.id, created.request_id, {
				waitSeconds,
			});
			return json({
				schema: 1,
				...created,
				status: latest?.status ?? created.status,
				message: latest?.message ?? "等待主人审批",
				...(latest?.status === "pending_approval" ? { timed_out: true } : {}),
			});
		}
		case "shui_wait": {
			const requestId = stringArg(args, "request_id").trim();
			if (!requestId) return text("request_id 不能为空", true);
			const latest = await waitSupportRequestStatus(ctx.agentDir, ctx.colleague.id, requestId, {
				waitSeconds: supportWaitSeconds(args.wait_seconds),
			});
			if (!latest) return text(`找不到请求：${requestId}`, true);
			return json({
				schema: 1,
				...latest,
				...(latest.status === "pending_approval" ? { timed_out: true } : {}),
			});
		}
		case "shui_check": {
			const requestId = stringArg(args, "request_id").trim();
			if (!requestId) return text("request_id 不能为空", true);
			const status = await supportRequestStatus(ctx.agentDir, ctx.colleague.id, requestId);
			if (!status) return text(`找不到请求：${requestId}`, true);
			return json({ schema: 1, ...status });
		}
		default:
			return text(`unknown tool: ${name}`, true);
	}
}

async function handleRpc(
	request: RpcRequest,
	agentDir: string,
	colleague: SupportColleague,
): Promise<Record<string, unknown> | undefined> {
	const id = request.id ?? null;
	switch (request.method) {
		case "initialize":
			return rpcResult(id, {
				protocolVersion: MCP_PROTOCOL_VERSION,
				capabilities: { tools: {} },
				serverInfo: { name: "shui-support", version: APP_NAME === "ton" ? "1.1.5" : APP_NAME },
			});
		case "notifications/initialized":
			return undefined;
		case "ping":
			return rpcResult(id, {});
		case "tools/list":
			return rpcResult(id, { tools });
		case "tools/call": {
			const params = request.params ?? {};
			const name = typeof params.name === "string" ? params.name : "";
			const args =
				typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
					? (params.arguments as Record<string, unknown>)
					: {};
			const result = await callTool(name, args, { agentDir, colleague });
			return rpcResult(id, result);
		}
		default:
			return rpcError(id, -32601, `method not found: ${String(request.method ?? "")}`);
	}
}

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buffer.length;
		if (total > MAX_BODY_BYTES) throw new Error("request too large");
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
	const body = JSON.stringify(value);
	response.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
	});
	response.end(body);
}

export interface SupportMcpServerHandle {
	host: string;
	port: number;
	close(): Promise<void>;
}

export async function startSupportMcpServer(agentDir: string): Promise<SupportMcpServerHandle> {
	const config = loadSupportMcpConfig(agentDir);
	if (!config.enabled) throw new Error("助理 MCP 未启用，请先开启");
	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
		if (request.method === "GET" && url.pathname === "/health") {
			sendJson(response, 200, {
				ok: true,
				name: "shui-support",
				api: SUPPORT_MCP_API_VERSION,
				pid: process.pid,
				endpoint: supportEndpoint(config, agentDir),
			});
			return;
		}
		if (url.pathname !== "/mcp") {
			sendJson(response, 404, { error: "not found" });
			return;
		}
		if (request.method !== "POST") {
			sendJson(response, 405, { error: "method not allowed" });
			return;
		}
		const header = request.headers.authorization ?? "";
		const match = header.match(/^Bearer\s+(.+)$/i);
		if (!match?.[1]) {
			sendJson(response, 401, { error: "unauthorized" });
			return;
		}
		const auth = authenticateSupportToken(agentDir, match[1], { count: false });
		if (!auth.ok) {
			if (auth.reason === "off") sendJson(response, 503, { error: "assistant is off duty" });
			else sendJson(response, 401, { error: "unauthorized" });
			return;
		}
		let rawBody: string;
		try {
			rawBody = await readBody(request);
		} catch {
			sendJson(response, 413, { error: "request too large" });
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			sendJson(response, 400, rpcError(null, -32700, "parse error"));
			return;
		}
		const requests = Array.isArray(parsed) ? (parsed as RpcRequest[]) : [parsed as RpcRequest];
		const hasToolCall = requests.some((entry) => entry && typeof entry === "object" && entry.method === "tools/call");
		let colleague = auth.colleague;
		if (hasToolCall) {
			const counted = authenticateSupportToken(agentDir, match[1], { count: true });
			if (!counted.ok) {
				sendJson(response, 429, { error: "daily call limit reached" });
				return;
			}
			colleague = counted.colleague;
		}
		const responses: Record<string, unknown>[] = [];
		for (const entry of requests) {
			if (!entry || typeof entry !== "object" || typeof entry.method !== "string") continue;
			try {
				const result = await handleRpc(entry, agentDir, colleague);
				if (result) responses.push(result);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (entry.id !== undefined) responses.push(rpcError(entry.id ?? null, -32603, message));
			}
		}
		if (responses.length === 0) {
			response.writeHead(202);
			response.end();
			return;
		}
		if (Array.isArray(parsed)) sendJson(response, 200, responses);
		else sendJson(response, 200, responses[0]);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	return {
		host: config.host,
		port: config.port,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}

/** Standalone `ton assistant support-mcp serve` entry. */
export async function serveSupportMcp(agentDir: string): Promise<void> {
	const handle = await startSupportMcpServer(agentDir);
	console.error(`shui-support MCP listening on ${supportEndpoint(loadSupportMcpConfig(agentDir), agentDir)}`);
	await new Promise<void>((resolve) => {
		const stop = () => void handle.close().then(resolve);
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
	});
}
