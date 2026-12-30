/** `ton assistant daemon`: the persistent tick loop. The desktop falls back to its own CLI tick. */

import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { APP_NAME } from "../../../config.ts";
import {
	assistantDaemonAlive,
	assistantDaemonLogPath,
	readAssistantDaemonStatus,
	runAssistantDaemon,
	stopAssistantDaemon,
} from "../daemon.ts";
import type { AssistantService } from "../service.ts";
import { AssistantError } from "../service.ts";
import type { CommandOutput } from "./types.ts";

export async function runDaemonCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const [action = "status"] = rest;
	switch (action) {
		case "run": {
			const controller = new AbortController();
			const stop = () => controller.abort();
			process.once("SIGTERM", stop);
			process.once("SIGINT", stop);
			try {
				const status = await runAssistantDaemon(service.agentDir, service.cwd, {
					service,
					signal: controller.signal,
					immediate: true,
				});
				out(status, () => formatDaemonStatus(status));
				return 0;
			} finally {
				process.off("SIGTERM", stop);
				process.off("SIGINT", stop);
			}
		}
		case "start": {
			const previous = readAssistantDaemonStatus(service.agentDir);
			const previousAlive = assistantDaemonAlive(service.agentDir);
			if (previousAlive && previous) {
				out({ schema: 1, ok: true, ...previous, alive: true }, () => formatDaemonStatus(previous, true));
				return 0;
			}
			const entry = process.argv[1];
			if (!entry) throw new AssistantError("cannot locate the CLI entry for daemon start");
			const log = openSync(assistantDaemonLogPath(service.agentDir), "a");
			const env = { ...process.env };
			// The daemon is meant to outlive the caller; the desktop uses `daemon run` directly when
			// it wants the child to die with it.
			delete env.TON_PARENT_PID;
			const child = spawn(process.execPath, [entry, "assistant", "daemon", "run"], {
				detached: true,
				stdio: ["ignore", log, log],
				env,
			});
			child.unref();
			closeSync(log);
			// Give the child a moment to take its lock and write the first heartbeat. A stale
			// heartbeat from a dead pid must not be mistaken for the new child.
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				const status = readAssistantDaemonStatus(service.agentDir);
				if (status?.running && status.pid !== previous?.pid) {
					out({ schema: 1, ok: true, ...status, alive: true }, () => formatDaemonStatus(status, true));
					return 0;
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			throw new AssistantError(`daemon did not start; see ${assistantDaemonLogPath(service.agentDir)}`);
		}
		case "stop": {
			const result = await stopAssistantDaemon(service.agentDir);
			out({ schema: 1, ok: true, ...result }, () =>
				result.stopped ? `已停止 daemon（pid ${result.pid ?? "?"}）` : "daemon 没有在运行",
			);
			return 0;
		}
		case "status": {
			const status = readAssistantDaemonStatus(service.agentDir);
			const alive = assistantDaemonAlive(service.agentDir);
			out({ schema: 1, running: alive, status: status ?? null }, () =>
				status ? formatDaemonStatus(status, alive) : "daemon 没有运行",
			);
			return 0;
		}
		default:
			throw new AssistantError(`Usage: ${APP_NAME} assistant daemon run|start|stop|status [--json]`);
	}
}

function formatDaemonStatus(
	status: {
		pid: number;
		startedAt: string;
		runs: number;
		tickMinutes: number;
		note: string;
		lastTickAt: string | null;
		lastExitCode: number | null;
		lastReason: string | null;
		lastError: string | null;
	},
	alive?: boolean,
): string {
	return [
		`daemon pid ${status.pid} · ${alive === false ? "心跳超时" : status.note} · 每 ${status.tickMinutes} 分钟`,
		`启动 ${status.startedAt} · 已运行 ${status.runs} 轮`,
		status.lastTickAt
			? `上次 ${status.lastTickAt} exit=${status.lastExitCode ?? "?"} ${status.lastReason ?? ""}`
			: "",
		status.lastError ? `错误：${status.lastError}` : "",
	]
		.filter(Boolean)
		.join("\n");
}
