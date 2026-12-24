/**
 * Process lifecycle and health checks for the colleague support MCP server.
 *
 * The server runs detached so it can outlive one CLI invocation. The assistant daemon reconciles
 * it on startup and after each tick: when `support-mcp.json` asks for it and the assistant is on
 * duty, a missing or unresponsive server is restarted instead of staying down after a reboot or
 * crash.
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { tonCommand } from "../../utils/ton-command.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import {
	assistantIsWorking,
	loadSupportMcpConfig,
	SUPPORT_MCP_API_VERSION,
	type SupportMcpConfig,
	supportMcpLogPath,
	supportMcpPidPath,
} from "./support-mcp.ts";

export interface SupportMcpPidFile {
	pid: number;
	startedAt: string;
}

export interface SupportMcpProcessStatus {
	running: boolean;
	pid: number | null;
	started_at: string | null;
}

export type SupportMcpReconcileState = "disabled" | "off-duty" | "running" | "started" | "stopped" | "failed";

export interface SupportMcpReconcileResult {
	state: SupportMcpReconcileState;
	pid?: number;
	error?: string;
}

export interface SupportMcpHealthProbe {
	/** API version reported by the running server; null for servers predating the field. */
	api: number | null;
	pid: number | null;
}

export interface SupportMcpReconcileOptions {
	/** Tests inject probe and start instead of touching the network or spawning a process. */
	probe?: (config: SupportMcpConfig) => Promise<SupportMcpHealthProbe | null>;
	start?: (agentDir: string) => Promise<{ pid: number; startedAt?: string }>;
	pollAttempts?: number;
	pollIntervalMs?: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readSupportMcpPid(agentDir: string): SupportMcpPidFile | undefined {
	const path = supportMcpPidPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<SupportMcpPidFile>;
		return typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0
			? { pid: raw.pid, startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "" }
			: undefined;
	} catch {
		return undefined;
	}
}

export function supportMcpProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function supportMcpProcessStatus(agentDir: string): SupportMcpProcessStatus {
	const pidFile = readSupportMcpPid(agentDir);
	const running = Boolean(pidFile && supportMcpProcessAlive(pidFile.pid));
	return {
		running,
		pid: running ? (pidFile?.pid ?? null) : null,
		started_at: running ? (pidFile?.startedAt ?? null) : null,
	};
}

export function clearSupportMcpPid(agentDir: string): void {
	try {
		atomicWriteFile(supportMcpPidPath(agentDir), "");
	} catch {
		// Best effort.
	}
}

export function stopSupportMcpProcess(agentDir: string): boolean {
	const pidFile = readSupportMcpPid(agentDir);
	if (!pidFile) return false;
	try {
		process.kill(pidFile.pid, "SIGTERM");
	} catch {
		// Already exited.
	}
	clearSupportMcpPid(agentDir);
	return true;
}

export function supportMcpHealthUrl(config: SupportMcpConfig): string {
	const raw = config.host.trim();
	const host =
		raw === "0.0.0.0"
			? "127.0.0.1"
			: raw === "::"
				? "[::1]"
				: raw.includes(":") && !raw.startsWith("[")
					? `[${raw}]`
					: raw;
	return `http://${host}:${config.port}/health`;
}

export async function probeSupportMcpHealth(
	config: SupportMcpConfig,
	timeoutMs = 800,
): Promise<SupportMcpHealthProbe | null> {
	try {
		const response = await fetch(supportMcpHealthUrl(config), { signal: AbortSignal.timeout(timeoutMs) });
		if (!response.ok) return null;
		const body = (await response.json()) as { ok?: unknown; name?: unknown; api?: unknown; pid?: unknown };
		if (body.ok !== true || body.name !== "shui-support") return null;
		return {
			api: typeof body.api === "number" && Number.isFinite(body.api) ? body.api : null,
			pid: typeof body.pid === "number" && Number.isInteger(body.pid) && body.pid > 0 ? body.pid : null,
		};
	} catch {
		return null;
	}
}

export async function checkSupportMcpHealth(config: SupportMcpConfig, timeoutMs = 800): Promise<boolean> {
	return (await probeSupportMcpHealth(config, timeoutMs)) !== null;
}

export async function startSupportMcpProcess(agentDir: string): Promise<{ pid: number; startedAt: string }> {
	const config = loadSupportMcpConfig(agentDir);
	if (!config.enabled) throw new Error("助理 MCP 未启用，请先开启");
	if (!assistantIsWorking(agentDir)) throw new Error("助理未上班，不能启动助理 MCP");
	const [command, ...prefix] = tonCommand();
	if (!command) throw new Error("找不到 ton CLI 入口");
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
	if (!child.pid) throw new Error("助理 MCP 启动失败");
	const startedAt = new Date().toISOString();
	atomicWriteFile(supportMcpPidPath(agentDir), `${JSON.stringify({ pid: child.pid, startedAt }, null, 2)}\n`);
	await sleep(250);
	if (!supportMcpProcessAlive(child.pid)) {
		throw new Error(`助理 MCP 启动失败，查看日志：${logPath}`);
	}
	return { pid: child.pid, startedAt };
}

/**
 * Bring the detached server in line with `support-mcp.json`. Trust `/health` over a pid file: a
 * pid can be reused after a reboot, so "pid alive" alone does not mean the server is serving.
 */
export async function reconcileSupportMcpProcess(
	agentDir: string,
	options: SupportMcpReconcileOptions = {},
): Promise<SupportMcpReconcileResult> {
	const config = loadSupportMcpConfig(agentDir);
	const probe = options.probe ?? ((cfg: SupportMcpConfig) => probeSupportMcpHealth(cfg));
	const isCurrent = (value: SupportMcpHealthProbe | null): boolean =>
		value !== null && value.api === SUPPORT_MCP_API_VERSION;
	if (!config.enabled) {
		if (supportMcpProcessStatus(agentDir).running && (await probe(config))) {
			stopSupportMcpProcess(agentDir);
			return { state: "stopped" };
		}
		return { state: "disabled" };
	}
	if (!assistantIsWorking(agentDir)) {
		if (supportMcpProcessStatus(agentDir).running && (await probe(config))) {
			stopSupportMcpProcess(agentDir);
			return { state: "stopped" };
		}
		return { state: "off-duty" };
	}
	const current = await probe(config);
	if (current && isCurrent(current)) {
		const status = supportMcpProcessStatus(agentDir);
		if (current.pid && status.pid !== current.pid) {
			try {
				atomicWriteFile(
					supportMcpPidPath(agentDir),
					`${JSON.stringify({ pid: current.pid, startedAt: status.started_at ?? "" }, null, 2)}\n`,
				);
				return { state: "running", pid: current.pid };
			} catch {
				// Status repair is best effort; the server itself is healthy.
			}
		}
		return { state: "running", ...(status.pid ? { pid: status.pid } : {}) };
	}
	// Missing, unresponsive, or an older API version that would miss request-handling fixes. Stop
	// only a process we can identify: a live pid file whose health confirms our server, or the
	// pid reported by our own health endpoint.
	if (current) {
		const status = supportMcpProcessStatus(agentDir);
		let oldPid: number | null = null;
		if (status.running) {
			oldPid = status.pid;
			stopSupportMcpProcess(agentDir);
		} else if (!options.probe && current.pid) {
			oldPid = current.pid;
			try {
				process.kill(oldPid, "SIGTERM");
			} catch {
				// Already exited.
			}
		}
		if (oldPid) {
			for (let i = 0; i < 20 && supportMcpProcessAlive(oldPid); i += 1) await sleep(100);
		}
	}
	// The pid file outlived a crash/reboot or the server is not answering; start a fresh one.
	clearSupportMcpPid(agentDir);
	try {
		const started = options.start ? await options.start(agentDir) : await startSupportMcpProcess(agentDir);
		if (!options.start) {
			const attempts = options.pollAttempts ?? 10;
			const interval = options.pollIntervalMs ?? 100;
			let healthy = false;
			for (let attempt = 0; attempt < attempts && !healthy; attempt += 1) {
				if (attempt > 0) await sleep(interval);
				const next = await probe(config);
				healthy = next !== null && isCurrent(next);
			}
			if (!healthy) {
				try {
					process.kill(started.pid, "SIGTERM");
				} catch {
					// Already exited.
				}
				clearSupportMcpPid(agentDir);
				return { state: "failed", pid: started.pid, error: "助理 MCP 启动后健康检查失败" };
			}
		}
		return { state: "started", pid: started.pid };
	} catch (error) {
		// Another process may have won the port race while we were starting; trust health.
		const next = await probe(config);
		if (next && isCurrent(next)) return { state: "running", ...(next.pid ? { pid: next.pid } : {}) };
		clearSupportMcpPid(agentDir);
		return { state: "failed", error: error instanceof Error ? error.message : String(error) };
	}
}
