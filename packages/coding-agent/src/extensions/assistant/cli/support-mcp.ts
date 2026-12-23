import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { tonCommand } from "../../../utils/ton-command.ts";
import { atomicWriteFile } from "../fs-atomic.ts";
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
	supportMcpLogPath,
	supportMcpPidPath,
	updateSupportColleague,
} from "../support-mcp.ts";
import { serveSupportMcp } from "../support-mcp-http.ts";
import { parse, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

interface PidFile {
	pid: number;
	startedAt: string;
}

function readPidFile(agentDir: string): PidFile | undefined {
	const path = supportMcpPidPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PidFile>;
		return typeof raw.pid === "number" ? { pid: raw.pid, startedAt: raw.startedAt ?? "" } : undefined;
	} catch {
		return undefined;
	}
}

function alive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function serverStatus(agentDir: string) {
	const config = loadSupportMcpConfig(agentDir);
	const pidFile = readPidFile(agentDir);
	const running = Boolean(pidFile && alive(pidFile.pid));
	return {
		running,
		pid: running ? (pidFile?.pid ?? null) : null,
		started_at: running ? (pidFile?.startedAt ?? null) : null,
		...publicSupportMcpConfig(agentDir, config),
	};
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
	const status = serverStatus(agentDir);
	if (!status.enabled) throw new AssistantError("助理 MCP 未启用，请先开启");
	if (status.running) {
		out({ ...status, schema: 1, ok: true, already: true }, () => `助理 MCP 已在运行（pid ${status.pid}）`);
		return 0;
	}
	const [command, ...prefix] = tonCommand();
	if (!command) throw new AssistantError("找不到 ton CLI 入口");
	const logPath = supportMcpLogPath(agentDir);
	const logFd = openSync(logPath, "a", 0o600);
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(command, [...prefix, "assistant", "support-mcp", "serve"], {
			detached: true,
			windowsHide: true,
			stdio: ["ignore", logFd, logFd],
			env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
		});
		child.unref();
	} finally {
		closeSync(logFd);
	}
	if (!child.pid) throw new AssistantError("助理 MCP 启动失败");
	atomicWriteFile(
		supportMcpPidPath(agentDir),
		`${JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
	);
	await sleep(250);
	if (!alive(child.pid)) {
		throw new AssistantError(`助理 MCP 启动失败，查看日志：${logPath}`);
	}
	const next = serverStatus(agentDir);
	out({ ...next, schema: 1, ok: true }, () => `助理 MCP 已启动：${next.endpoint}`);
	return 0;
}

async function stopServer(agentDir: string, out: CommandOutput): Promise<number> {
	const pidFile = readPidFile(agentDir);
	if (!pidFile || !alive(pidFile.pid)) {
		if (existsSync(supportMcpPidPath(agentDir))) atomicWriteFile(supportMcpPidPath(agentDir), "");
		out({ schema: 1, ok: true, running: false }, () => "助理 MCP 未在运行");
		return 0;
	}
	try {
		process.kill(pidFile.pid, "SIGTERM");
	} catch {
		// Already exited.
	}
	for (let i = 0; i < 20 && alive(pidFile.pid); i += 1) await sleep(100);
	if (alive(pidFile.pid)) {
		try {
			process.kill(pidFile.pid, "SIGKILL");
		} catch {
			// Already exited.
		}
	}
	try {
		atomicWriteFile(supportMcpPidPath(agentDir), "");
	} catch {
		// Best effort.
	}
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
	});
	const [action = "show"] = parsed.positionals;
	if (action === "show" || action === "status") {
		const status = serverStatus(service.agentDir);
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
	if (action === "add") {
		const name = text(parsed, "name")?.trim();
		if (!name) throw new AssistantError("Usage: ton assistant support-mcp add --name <姓名>");
		const added = addSupportColleague(service.agentDir, {
			name,
			...(text(parsed, "note") ? { note: text(parsed, "note") } : {}),
			...(text(parsed, "daily-calls") ? { dailyCalls: parseDaily(text(parsed, "daily-calls")) } : {}),
		});
		const endpoint = supportEndpoint(loadSupportMcpConfig(service.agentDir));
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
		const endpoint = supportEndpoint(loadSupportMcpConfig(service.agentDir));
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
