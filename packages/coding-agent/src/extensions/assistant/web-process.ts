/** Detached-process lifecycle for the LAN iPhone web gateway (PID file + HTTPS health probe). */

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import https from "node:https";
import { tonCommand } from "../../utils/ton-command.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { assistantIsWorking } from "./support-mcp.ts";
import { loadWebConfig, WEB_API_VERSION, type WebConfig, webLogPath, webPidPath } from "./web-config.ts";

export interface WebPidFile {
	pid: number;
	startedAt: string;
}

export interface WebProcessStatus {
	running: boolean;
	pid: number | null;
	started_at: string | null;
}

export interface WebHealthProbe {
	api: number | null;
	pid: number | null;
}

export type WebReconcileState = "disabled" | "off-duty" | "running" | "started" | "stopped" | "failed";

export interface WebReconcileResult {
	state: WebReconcileState;
	pid?: number;
	error?: string;
}

export interface WebReconcileOptions {
	probe?: (config: WebConfig) => Promise<WebHealthProbe | null>;
	start?: (agentDir: string) => Promise<{ pid: number; startedAt?: string }>;
	pollAttempts?: number;
	pollIntervalMs?: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readWebPid(agentDir: string): WebPidFile | undefined {
	const path = webPidPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<WebPidFile>;
		return typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0
			? { pid: raw.pid, startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "" }
			: undefined;
	} catch {
		return undefined;
	}
}

export function webProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function webProcessStatus(agentDir: string): WebProcessStatus {
	const pidFile = readWebPid(agentDir);
	const running = Boolean(pidFile && webProcessAlive(pidFile.pid));
	return {
		running,
		pid: running ? (pidFile?.pid ?? null) : null,
		started_at: running ? (pidFile?.startedAt ?? null) : null,
	};
}

export function clearWebPid(agentDir: string): void {
	try {
		atomicWriteFile(webPidPath(agentDir), "");
	} catch {
		// Best effort.
	}
}

export function stopWebProcess(agentDir: string): boolean {
	const pidFile = readWebPid(agentDir);
	if (!pidFile) return false;
	try {
		process.kill(pidFile.pid, "SIGTERM");
	} catch {
		// Already exited.
	}
	clearWebPid(agentDir);
	return true;
}

export function probeWebHealth(config: WebConfig, timeoutMs = 800): Promise<WebHealthProbe | null> {
	return new Promise((resolve) => {
		let settled = false;
		const done = (value: WebHealthProbe | null) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		const request = https.request(
			{
				host: "127.0.0.1",
				port: config.port,
				path: "/api/health",
				method: "GET",
				timeout: timeoutMs,
				rejectUnauthorized: false,
			},
			(response) => {
				if (response.statusCode !== 200) {
					response.resume();
					done(null);
					return;
				}
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => {
					if (body.length < 8192) body += chunk;
				});
				response.on("end", () => {
					try {
						const raw = JSON.parse(body) as { ok?: unknown; name?: unknown; api?: unknown; pid?: unknown };
						if (raw.ok !== true || raw.name !== "shui-web") return done(null);
						done({
							api: typeof raw.api === "number" && Number.isFinite(raw.api) ? raw.api : null,
							pid: typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null,
						});
					} catch {
						done(null);
					}
				});
			},
		);
		request.on("timeout", () => {
			request.destroy();
			done(null);
		});
		request.on("error", () => done(null));
		request.end();
	});
}

export async function startWebProcess(agentDir: string): Promise<{ pid: number; startedAt: string }> {
	const config = loadWebConfig(agentDir);
	if (!config.enabled) throw new Error("手机访问未启用，请先开启");
	if (!assistantIsWorking(agentDir)) throw new Error("助理未上班，不能启动手机访问");
	const [command, ...prefix] = tonCommand();
	if (!command) throw new Error("找不到 ton CLI 入口");
	const logPath = webLogPath(agentDir);
	const logFd = openSync(logPath, "a", 0o600);
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(command, [...prefix, "assistant", "web", "serve"], {
			detached: true,
			windowsHide: true,
			stdio: ["ignore", logFd, logFd],
			env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
		});
		child.unref();
	} finally {
		closeSync(logFd);
	}
	if (!child.pid) throw new Error("手机访问启动失败");
	const startedAt = new Date().toISOString();
	atomicWriteFile(webPidPath(agentDir), `${JSON.stringify({ pid: child.pid, startedAt }, null, 2)}\n`);
	await sleep(400);
	if (!webProcessAlive(child.pid)) {
		throw new Error(`手机访问启动失败，查看日志：${logPath}`);
	}
	return { pid: child.pid, startedAt };
}

export async function reconcileWebProcess(
	agentDir: string,
	options: WebReconcileOptions = {},
): Promise<WebReconcileResult> {
	const config = loadWebConfig(agentDir);
	const probe = options.probe ?? ((cfg: WebConfig) => probeWebHealth(cfg));
	const isCurrent = (value: WebHealthProbe | null): boolean => value !== null && value.api === WEB_API_VERSION;
	if (!config.enabled) {
		if (webProcessStatus(agentDir).running && (await probe(config))) {
			stopWebProcess(agentDir);
			return { state: "stopped" };
		}
		return { state: "disabled" };
	}
	if (!assistantIsWorking(agentDir)) {
		if (webProcessStatus(agentDir).running && (await probe(config))) {
			stopWebProcess(agentDir);
			return { state: "stopped" };
		}
		return { state: "off-duty" };
	}
	const current = await probe(config);
	if (current && isCurrent(current)) {
		const status = webProcessStatus(agentDir);
		if (current.pid && status.pid !== current.pid) {
			try {
				atomicWriteFile(
					webPidPath(agentDir),
					`${JSON.stringify({ pid: current.pid, startedAt: status.started_at ?? "" }, null, 2)}\n`,
				);
				return { state: "running", pid: current.pid };
			} catch {
				// Status repair is best effort; the server itself is healthy.
			}
		}
		return { state: "running", ...(status.pid ? { pid: status.pid } : {}) };
	}
	if (current) {
		const status = webProcessStatus(agentDir);
		let oldPid: number | null = null;
		if (status.running) {
			oldPid = status.pid;
			stopWebProcess(agentDir);
		} else if (!options.probe && current.pid) {
			oldPid = current.pid;
			try {
				process.kill(oldPid, "SIGTERM");
			} catch {
				// Already exited.
			}
		}
		if (oldPid) {
			for (let i = 0; i < 20 && webProcessAlive(oldPid); i += 1) await sleep(100);
		}
	}
	clearWebPid(agentDir);
	try {
		const started = options.start ? await options.start(agentDir) : await startWebProcess(agentDir);
		if (!options.start) {
			const attempts = options.pollAttempts ?? 12;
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
				clearWebPid(agentDir);
				return { state: "failed", pid: started.pid, error: "手机访问启动后健康检查失败" };
			}
		}
		return { state: "started", pid: started.pid };
	} catch (error) {
		const next = await probe(config);
		if (next && isCurrent(next)) return { state: "running", ...(next.pid ? { pid: next.pid } : {}) };
		clearWebPid(agentDir);
		return { state: "failed", error: error instanceof Error ? error.message : String(error) };
	}
}
