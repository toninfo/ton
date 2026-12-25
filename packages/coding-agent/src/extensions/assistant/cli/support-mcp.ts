import { AssistantError, type AssistantService } from "../service.ts";
import {
	addSupportColleague,
	loadSupportMcpConfig,
	publicSupportMcpConfig,
	removeSupportColleague,
	rotateSupportColleagueToken,
	setSupportMcpServer,
	supportEndpoint,
	supportMcpClientConfig,
	supportTraces,
	updateSupportColleague,
} from "../support-mcp.ts";
import { serveSupportMcp } from "../support-mcp-http.ts";
import {
	checkSupportMcpHealth,
	clearSupportMcpPid,
	readSupportMcpPid,
	reconcileSupportMcpProcess,
	supportMcpProcessAlive,
	supportMcpProcessStatus,
} from "../support-mcp-process.ts";
import { parse, parsePositiveInt, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

function serverStatus(agentDir: string) {
	const config = loadSupportMcpConfig(agentDir);
	const proc = supportMcpProcessStatus(agentDir);
	return {
		running: proc.running,
		pid: proc.pid,
		started_at: proc.started_at,
		...publicSupportMcpConfig(agentDir, config),
	};
}

/** A pid file can point at a recycled process after a reboot; confirm the server answers. */
async function verifiedServerStatus(agentDir: string) {
	const status = serverStatus(agentDir);
	if (!status.running) return status;
	const config = loadSupportMcpConfig(agentDir);
	if (await checkSupportMcpHealth(config)) return status;
	return { ...status, running: false, pid: null, started_at: null };
}

function parseBool(value: string | undefined, flag: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (value === "true" || value === "1" || value === "on") return true;
	if (value === "false" || value === "0" || value === "off") return false;
	throw new AssistantError(`${flag} expects true or false`);
}

function parseDaily(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const n = Number(value);
	if (!Number.isInteger(n) || n < 0) throw new AssistantError("--daily-calls expects a non-negative integer");
	return n;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startServer(agentDir: string, out: CommandOutput): Promise<number> {
	const config = loadSupportMcpConfig(agentDir);
	if (!config.enabled) throw new AssistantError("助理 MCP 未启用，请先开启");
	const result = await reconcileSupportMcpProcess(agentDir);
	if (result.state === "off-duty") throw new AssistantError("助理未上班，不能启动助理 MCP");
	if (result.state === "failed")
		throw new AssistantError(`助理 MCP 启动失败${result.error ? `：${result.error}` : ""}`);
	if (result.state === "disabled") throw new AssistantError("助理 MCP 未启用，请先开启");
	if (result.state !== "running" && result.state !== "started") {
		throw new AssistantError(`助理 MCP 状态异常：${result.state}`);
	}
	const next = serverStatus(agentDir);
	if (result.state === "running") {
		out({ ...next, schema: 1, ok: true, already: true }, () => `助理 MCP 已在运行（pid ${next.pid}）`);
		return 0;
	}
	out({ ...next, schema: 1, ok: true }, () => `助理 MCP 已启动：${next.endpoint}`);
	return 0;
}

async function stopServer(agentDir: string, out: CommandOutput): Promise<number> {
	const pidFile = readSupportMcpPid(agentDir);
	if (!pidFile || !supportMcpProcessAlive(pidFile.pid)) {
		clearSupportMcpPid(agentDir);
		out({ schema: 1, ok: true, running: false }, () => "助理 MCP 未在运行");
		return 0;
	}
	try {
		process.kill(pidFile.pid, "SIGTERM");
	} catch {
		// Already exited.
	}
	for (let i = 0; i < 20 && supportMcpProcessAlive(pidFile.pid); i += 1) await sleep(100);
	if (supportMcpProcessAlive(pidFile.pid)) {
		try {
			process.kill(pidFile.pid, "SIGKILL");
		} catch {
			// Already exited.
		}
	}
	clearSupportMcpPid(agentDir);
	out({ schema: 1, ok: true, running: false }, () => "助理 MCP 已停止");
	return 0;
}

export async function runSupportMcpCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		id: "value",
		name: "value",
		note: "value",
		"daily-calls": "value",
		enabled: "value",
		host: "value",
		port: "value",
		limit: "value",
	});
	const [action = "show"] = parsed.positionals;
	if (action === "show" || action === "status") {
		const status = await verifiedServerStatus(service.agentDir);
		out(status, () => {
			const lines = [
				`助理 MCP：${status.enabled ? "已启用" : "未启用"} · ${status.running ? `运行中（pid ${status.pid}）` : "未运行"}`,
				`地址：${status.endpoint}`,
				`同事：${status.colleagues.length} 个`,
			];
			for (const colleague of status.colleagues) {
				lines.push(
					`- ${colleague.name} (${colleague.id}) ${colleague.tokenPrefix}… ${colleague.enabled ? "启用" : "停用"} 今日 ${colleague.callsToday}${colleague.dailyCalls ? `/${colleague.dailyCalls}` : ""}`,
				);
			}
			return lines.join("\n");
		});
		return 0;
	}
	if (action === "traces") {
		const data = await supportTraces(service.agentDir, {
			colleagueId: text(parsed, "id")?.trim() || undefined,
			limit: parsePositiveInt(parsed, "limit", 100),
		});
		out(data, () => {
			if (data.entries.length === 0) return "没有留痕记录";
			return data.entries
				.map((entry) => {
					const when = entry.at.replace("T", " ").slice(0, 16);
					const who = entry.colleagueName || entry.colleagueId;
					if (entry.kind === "ask") {
						return `${when} ${who} 问答：${entry.body}${entry.reply ? ` → ${entry.reply}` : ""}`;
					}
					const status = entry.status ? ` [${entry.status}]` : "";
					return `${when} ${who} 请求${status}：${entry.title ?? ""}\n${entry.body}${entry.result ? `\n结果：${entry.result}` : ""}`;
				})
				.join("\n");
		});
		return 0;
	}
	if (action === "add") {
		const name = text(parsed, "name")?.trim();
		if (!name) throw new AssistantError("Usage: ton assistant support-mcp add --name <姓名>");
		const added = addSupportColleague(service.agentDir, {
			name,
			...(text(parsed, "note") ? { note: text(parsed, "note") } : {}),
			...(text(parsed, "daily-calls") ? { dailyCalls: parseDaily(text(parsed, "daily-calls")) } : {}),
		});
		const endpoint = supportEndpoint(loadSupportMcpConfig(service.agentDir), service.agentDir);
		out(
			{
				schema: 1,
				ok: true,
				colleague: added.colleague,
				token: added.token,
				endpoint,
				mcp_config: supportMcpClientConfig(endpoint, added.token),
			},
			() =>
				[
					`已添加同事：${added.colleague.name}（${added.colleague.id}）`,
					`token（仅显示一次）：${added.token}`,
					`MCP 配置：\n${JSON.stringify(supportMcpClientConfig(endpoint, added.token), null, 2)}`,
				].join("\n"),
		);
		return 0;
	}
	if (action === "rotate") {
		const id = text(parsed, "id")?.trim();
		if (!id) throw new AssistantError("Usage: ton assistant support-mcp rotate --id <id>");
		const rotated = rotateSupportColleagueToken(service.agentDir, id);
		const endpoint = supportEndpoint(loadSupportMcpConfig(service.agentDir), service.agentDir);
		out(
			{
				schema: 1,
				ok: true,
				colleague: rotated.colleague,
				token: rotated.token,
				endpoint,
				mcp_config: supportMcpClientConfig(endpoint, rotated.token),
			},
			() =>
				`新 token（仅显示一次）：${rotated.token}\n${JSON.stringify(supportMcpClientConfig(endpoint, rotated.token), null, 2)}`,
		);
		return 0;
	}
	if (action === "update") {
		const id = text(parsed, "id")?.trim();
		if (!id)
			throw new AssistantError(
				"Usage: ton assistant support-mcp update --id <id> [--name ...] [--note ...] [--enabled true|false] [--daily-calls n]",
			);
		const colleague = updateSupportColleague(service.agentDir, id, {
			...(text(parsed, "name") !== undefined ? { name: text(parsed, "name") } : {}),
			...(text(parsed, "note") !== undefined ? { note: text(parsed, "note") } : {}),
			...(text(parsed, "enabled") !== undefined ? { enabled: parseBool(text(parsed, "enabled"), "--enabled") } : {}),
			...(text(parsed, "daily-calls") !== undefined ? { dailyCalls: parseDaily(text(parsed, "daily-calls")) } : {}),
		});
		out({ schema: 1, ok: true, colleague }, () => `已更新：${colleague.name}`);
		return 0;
	}
	if (action === "remove") {
		const id = text(parsed, "id")?.trim();
		if (!id) throw new AssistantError("Usage: ton assistant support-mcp remove --id <id>");
		const removed = removeSupportColleague(service.agentDir, id);
		if (!removed) throw new AssistantError(`找不到同事：${id}`);
		out({ schema: 1, ok: true, removed: true }, () => "已删除同事 token");
		return 0;
	}
	if (action === "set") {
		const portRaw = text(parsed, "port");
		const port = portRaw === undefined ? undefined : Number(portRaw);
		const config = setSupportMcpServer(service.agentDir, {
			...(parsed.values.has("enabled") ? { enabled: parseBool(text(parsed, "enabled"), "--enabled") } : {}),
			...(text(parsed, "host") !== undefined ? { host: text(parsed, "host") } : {}),
			...(port !== undefined && Number.isFinite(port) ? { port } : {}),
		});
		out({ ...config, schema: 1, ok: true }, () => `已保存：${config.endpoint}`);
		return 0;
	}
	if (action === "start") return startServer(service.agentDir, out);
	if (action === "stop") return stopServer(service.agentDir, out);
	if (action === "serve") {
		await serveSupportMcp(service.agentDir);
		return 0;
	}
	throw new AssistantError(`unknown support-mcp action "${action}"`);
}
