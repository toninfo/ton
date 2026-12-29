/** HTTP MCP server for colleagues: token auth, isolated channel context, approval requests. */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { APP_NAME } from "../../config.ts";
import {
	authenticateSupportToken,
	createSupportRequest,
	loadSupportMcpConfig,
	SUPPORT_MCP_API_VERSION,
	type SupportColleague,
	supportEndpoint,
	supportPublicProfile,
	supportRequestSettled,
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

const WAIT_NEXT_ACTION =
	"请求尚未结束（等待审批、排队、执行中或等待补充），请继续调用 shui_wait 轮询（wait_seconds 可设 60–300 秒，视客户端超时限制），直到状态变为 done/failed/blocked/rejected；不要仅因尚未结束或 timed_out=true 就结束本轮或让用户事后通知。";

const MCP_INSTRUCTIONS =
	"使用 shui_request 向 Shui 提问或提交任务（问答与执行统一入口）。提交后如果返回 status 不是终态或 timed_out=true，必须继续调用 shui_wait 轮询（每次可等待较长，最大 300 秒），直到状态进入终态 done/failed/blocked/rejected，或你已确认无法继续等待；不要就此结束本轮让用户事后通知。shui_check 只用于立即查询，不能替代持续轮询。";

const tools = [
	{
		name: "shui_profile",
		description: "查看 Shui 的公开介绍与可用的助理 MCP 能力。",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "shui_request",
		description:
			"向 Shui 提问或提交任务/操作请求（问答与执行统一入口）。Full Auto 时普通请求自动执行，仅疑似涉及主人隐私或高风险操作才请主人审批；未开启 Full Auto 时全部需主人审批。会创建事项并在本次调用中等待结果。wait_seconds 默认 30、最大 300（建议尽量设长）。若返回 status 不是终态或 timed_out=true，只表示本次等待窗口到期、请求尚未结束：必须继续调用 shui_wait 轮询，直到进入终态（done/failed/blocked/rejected）或你确认无法继续等待；不要仅因超时就结束本轮并让用户之后通知你。",
		inputSchema: {
			type: "object",
			properties: {
				request: { type: "string", description: "完整说明问题或要做的事、对象、范围、期望结果" },
				title: { type: "string", description: "可选短标题" },
				wait_seconds: {
					type: "number",
					description:
						"提交后阻塞等待结果的秒数，默认 30，最大 300（建议尽量设长）；0 表示立即返回。返回非终态或 timed_out=true 时需继续调用 shui_wait 轮询",
				},
			},
			required: ["request"],
		},
	},
	{
		name: "shui_wait",
		description:
			"等待并轮询已提交请求的审批/执行状态，可重复调用。每次 wait_seconds 默认 30、最大 300（建议尽量设长）；等待审批、排队、执行中、等待补充都会阻塞到本次窗口结束或进入终态。返回非终态且 timed_out=true 时表示本次等待到期：应立即再次调用 shui_wait 继续等待，不要就此结束本轮或让用户事后通知你；重复调用直到状态变为 done/failed/blocked/rejected 或你确认无法继续等待。",
		inputSchema: {
			type: "object",
			properties: {
				request_id: { type: "string", description: "shui_request 返回的 request_id" },
				wait_seconds: {
					type: "number",
					description: "每次等待秒数，默认 30，最大 300（建议尽量设长）；0 表示只查当前状态",
				},
			},
			required: ["request_id"],
		},
	},
	{
		name: "shui_check",
		description:
			"立即查询通过 shui_request 提交的请求状态与结果（不等待）。适合恢复上下文或确认已有结果；刚提交后不要用 shui_check 代替 shui_wait 的持续轮询。",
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
			// Legacy alias for clients configured before ask/request were merged.
			const question = stringArg(args, "question").trim();
			if (!question) return text("question 不能为空", true);
			return callTool("shui_request", { ...args, request: question }, ctx);
		}
		case "shui_request": {
			const request = stringArg(args, "request").trim();
			const title = stringArg(args, "title").trim();
			if (!request) return text("request 不能为空", true);
			const created = await createSupportRequest(ctx.agentDir, ctx.colleague, {
				request,
				...(title ? { title } : {}),
			});
			if (created.status === "done" && created.reply) {
				return json({
					schema: 1,
					status: "done",
					title: created.title,
					reply: created.reply,
					message: created.reply,
				});
			}
			const initialMessage = created.status === "running" ? "已交给 Shui 自动处理" : "等待主人审批";
			const waitSeconds = supportWaitSeconds(args.wait_seconds);
			if (waitSeconds <= 0) {
				return json({ schema: 1, ...created, message: initialMessage, next_action: WAIT_NEXT_ACTION });
			}
			const latest = await waitSupportRequestStatus(ctx.agentDir, ctx.colleague.id, created.request_id, {
				waitSeconds,
			});
			const active = !latest || !supportRequestSettled(latest);
			return json({
				schema: 1,
				...created,
				status: latest?.status ?? created.status,
				message: latest?.message ?? initialMessage,
				...(active ? { timed_out: true, next_action: WAIT_NEXT_ACTION } : {}),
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
				...(!supportRequestSettled(latest) ? { timed_out: true, next_action: WAIT_NEXT_ACTION } : {}),
			});
		}
		case "shui_check": {
			const requestId = stringArg(args, "request_id").trim();
			if (!requestId) return text("request_id 不能为空", true);
			const status = await supportRequestStatus(ctx.agentDir, ctx.colleague.id, requestId);
			if (!status) return text(`找不到请求：${requestId}`, true);
			return json({
				schema: 1,
				...status,
				...(!supportRequestSettled(status) ? { next_action: WAIT_NEXT_ACTION } : {}),
			});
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
				instructions: MCP_INSTRUCTIONS,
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
