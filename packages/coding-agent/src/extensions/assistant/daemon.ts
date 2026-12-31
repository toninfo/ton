/**
 * Persistent assistant daemon: one long-lived process that ticks on the configured interval, keeps
 * the MCP connections warm and reloads settings/models between rounds. The desktop keeps its own
 * CLI tick as a fallback and skips it while this daemon's heartbeat is fresh.
 *
 * The pid lock uses the same named-lock rules as ticks and auto runs: a killed daemon leaves a
 * file behind, and the next process clears it once the pid is gone.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runScheduledBackup } from "./backup.ts";
import { rotateFileIfLarge } from "./fs-atomic.ts";
import { acquireNamedLock, inspectNamedLock } from "./locks.ts";
import { momentDue, refreshMoment } from "./moment.ts";
import { getAssistantDir } from "./paths.ts";
import { AssistantService } from "./service.ts";
import { loadFeedbackQueue, spawnFeedbackWorker } from "./shui-feedback.ts";
import { reconcileSupportMcpProcess, type SupportMcpReconcileResult } from "./support-mcp-process.ts";
import { adaptiveTickMinutesForStore, IDLE_TICK_MINUTES } from "./tick-cadence.ts";
import { reconcileWebProcess, type WebReconcileResult } from "./web-process.ts";

const DAY_MS = 24 * 60 * 60_000;
const LOCK_MAX_AGE_MS = 30 * DAY_MS;
const HEARTBEAT_SLACK_MS = 5 * 60_000;
const FAST_FAILED_TICK_RETRIES = 2;

export interface AssistantDaemonStatus {
	pid: number;
	startedAt: string;
	updatedAt: string;
	running: boolean;
	tickMinutes: number;
	runs: number;
	lastTickAt: string | null;
	lastExitCode: number | null;
	lastReason: string | null;
	lastError: string | null;
	note: string;
}

export function assistantDaemonPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "daemon.json");
}

export function assistantDaemonLogPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "daemon.log");
}

/** The last finished tick, so the desktop can present daemon batches without calling the CLI. */
export function assistantLastTickPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "last-tick.json");
}

export function readAssistantDaemonStatus(agentDir: string): AssistantDaemonStatus | undefined {
	try {
		const raw = JSON.parse(readFileSync(assistantDaemonPath(agentDir), "utf8")) as Partial<AssistantDaemonStatus>;
		if (typeof raw.pid !== "number" || typeof raw.updatedAt !== "string") return undefined;
		return {
			pid: raw.pid,
			startedAt: typeof raw.startedAt === "string" ? raw.startedAt : raw.updatedAt,
			updatedAt: raw.updatedAt,
			running: raw.running === true,
			tickMinutes: typeof raw.tickMinutes === "number" && raw.tickMinutes > 0 ? raw.tickMinutes : IDLE_TICK_MINUTES,
			runs: typeof raw.runs === "number" ? raw.runs : 0,
			lastTickAt: typeof raw.lastTickAt === "string" ? raw.lastTickAt : null,
			lastExitCode: typeof raw.lastExitCode === "number" ? raw.lastExitCode : null,
			lastReason: typeof raw.lastReason === "string" ? raw.lastReason : null,
			lastError: typeof raw.lastError === "string" ? raw.lastError : null,
			note: typeof raw.note === "string" ? raw.note : "",
		};
	} catch {
		return undefined;
	}
}

/** True when the daemon process is alive and wrote a heartbeat recently enough to own the tick cadence. */
export function assistantDaemonAlive(agentDir: string, now = new Date()): boolean {
	const status = readAssistantDaemonStatus(agentDir);
	if (!status?.running) return false;
	if (!Number.isInteger(status.pid) || status.pid <= 0 || !parentAlive(status.pid)) return false;
	const updated = Date.parse(status.updatedAt);
	if (!Number.isFinite(updated)) return false;
	const window = Math.max(status.tickMinutes * 2, 5) * 60_000 + HEARTBEAT_SLACK_MS;
	return now.getTime() - updated <= window;
}

function writeStatus(agentDir: string, status: AssistantDaemonStatus): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true });
	const path = assistantDaemonPath(agentDir);
	const temp = `${path}.tmp-${process.pid}`;
	// `updatedAtMs` saves the desktop from parsing ISO timestamps in Rust.
	const updatedAtMs = Date.parse(status.updatedAt) || Date.now();
	writeFileSync(temp, `${JSON.stringify({ ...status, updatedAtMs }, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

function writeLastTick(agentDir: string, output: unknown): void {
	try {
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		const path = assistantLastTickPath(agentDir);
		const temp = `${path}.tmp-${process.pid}`;
		const finishedAtMs =
			typeof (output as { finished_at?: unknown }).finished_at === "string"
				? Date.parse((output as { finished_at: string }).finished_at)
				: Date.now();
		writeFileSync(temp, `${JSON.stringify({ ...(output as object), finished_at_ms: finishedAtMs })}\n`, {
			mode: 0o600,
		});
		renameSync(temp, path);
	} catch {
		// The desktop handoff is best effort; the tick itself already committed.
	}
}

function appendLog(agentDir: string, line: string): void {
	try {
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		const path = assistantDaemonLogPath(agentDir);
		rotateFileIfLarge(path, 2 * 1024 * 1024);
		writeFileSync(path, `${new Date().toISOString()} ${line}\n`, { flag: "a", mode: 0o600 });
	} catch {
		// Logging must never stop the daemon.
	}
}

function parentAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export interface DaemonOptions {
	/** Tests inject these. */
	service?: AssistantService;
	signal?: AbortSignal;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Run one tick immediately instead of waiting a full interval first. */
	immediate?: boolean;
	now?: () => Date;
	/** Tests inject the colleague MCP reconciliation step. */
	supportMcp?: (agentDir: string) => Promise<SupportMcpReconcileResult>;
	/** Tests inject the iPhone web gateway reconciliation step. */
	web?: (agentDir: string) => Promise<WebReconcileResult>;
}

export async function runAssistantDaemon(
	agentDir: string,
	cwd: string,
	options: DaemonOptions = {},
): Promise<AssistantDaemonStatus> {
	const lock = await acquireNamedLock(agentDir, "daemon", { kind: "assistant" }, 0, LOCK_MAX_AGE_MS);
	if (!lock) {
		const existing = readAssistantDaemonStatus(agentDir);
		appendLog(agentDir, "another daemon is running; exit");
		return (
			existing ?? {
				pid: process.pid,
				startedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				running: false,
				tickMinutes: IDLE_TICK_MINUTES,
				runs: 0,
				lastTickAt: null,
				lastExitCode: null,
				lastReason: null,
				lastError: null,
				note: "another daemon is running",
			}
		);
	}

	const clock = options.now ?? (() => new Date());
	const sleep = options.sleep ?? defaultSleep;
	const service = options.service ?? new AssistantService({ agentDir, cwd });
	const startedAt = clock().toISOString();
	let consecutiveFailures = 0;
	const status: AssistantDaemonStatus = {
		pid: process.pid,
		startedAt,
		updatedAt: startedAt,
		running: true,
		tickMinutes: adaptiveTickMinutesForStore(service.store),
		runs: 0,
		lastTickAt: null,
		lastExitCode: null,
		lastReason: null,
		lastError: null,
		note: "starting",
	};
	writeStatus(agentDir, status);
	appendLog(agentDir, `daemon start pid=${process.pid} tick=${status.tickMinutes}m`);
	const parentPid = Number(process.env.TON_PARENT_PID);
	let parentTimer: NodeJS.Timeout | undefined;
	if (Number.isFinite(parentPid) && parentPid > 0) {
		parentTimer = setInterval(() => {
			if (!parentAlive(parentPid)) {
				appendLog(agentDir, "parent exited; daemon stops");
				status.running = false;
				status.note = "parent exited";
				status.updatedAt = clock().toISOString();
				writeStatus(agentDir, status);
				process.exit(0);
			}
		}, 5_000);
		parentTimer.unref();
	}
	// A heartbeat while sleeping lets the desktop distinguish "idle but alive" from a crashed
	// daemon without waiting a whole tick interval.
	const heartbeatTimer = setInterval(() => {
		status.updatedAt = clock().toISOString();
		writeStatus(agentDir, status);
	}, 30_000);
	heartbeatTimer.unref();

	// The detached colleague MCP server cannot survive a reboot or crash on its own. Heal it on
	// startup and after each tick; only state changes are logged so a broken port does not spam.
	let supportMcpState = "";
	const reconcileSupportMcp = options.supportMcp ?? ((dir: string) => reconcileSupportMcpProcess(dir));
	async function syncSupportMcp(): Promise<void> {
		try {
			const result = await reconcileSupportMcp(agentDir);
			const note = result.state === "failed" ? `failed:${result.error ?? ""}` : result.state;
			if (note === supportMcpState) return;
			supportMcpState = note;
			if (result.state === "started") appendLog(agentDir, `support-mcp started pid=${result.pid ?? "?"}`);
			else if (result.state === "stopped") appendLog(agentDir, "support-mcp stopped");
			else if (result.state === "failed") appendLog(agentDir, `support-mcp failed: ${result.error ?? "unknown"}`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (`error:${message}` !== supportMcpState) {
				supportMcpState = `error:${message}`;
				appendLog(agentDir, `support-mcp error: ${message}`);
			}
		}
	}

	let webState = "";
	const reconcileWeb = options.web ?? ((dir: string) => reconcileWebProcess(dir));
	async function syncWeb(): Promise<void> {
		try {
			const result = await reconcileWeb(agentDir);
			const note = result.state === "failed" ? `failed:${result.error ?? ""}` : result.state;
			if (note === webState) return;
			webState = note;
			if (result.state === "started") appendLog(agentDir, `web started pid=${result.pid ?? "?"}`);
			else if (result.state === "stopped") appendLog(agentDir, "web stopped");
			else if (result.state === "failed") appendLog(agentDir, `web failed: ${result.error ?? "unknown"}`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (`error:${message}` !== webState) {
				webState = `error:${message}`;
				appendLog(agentDir, `web error: ${message}`);
			}
		}
	}

	try {
		await syncSupportMcp();
		await syncWeb();
		if (options.immediate) {
			await tickOnce();
		}
		while (!options.signal?.aborted) {
			// Cadence is automatic: faster while work agents are running, relaxed when idle.
			status.tickMinutes = adaptiveTickMinutesForStore(service.store);
			status.note = "idle";
			status.updatedAt = clock().toISOString();
			writeStatus(agentDir, status);
			// Retry a failed tick after one minute, but at most twice before returning to the normal
			// interval so an extended model outage does not keep hammering the API every minute.
			const fastRetry = consecutiveFailures > 0 && consecutiveFailures <= FAST_FAILED_TICK_RETRIES;
			const waitMinutes = fastRetry ? Math.min(1, status.tickMinutes) : status.tickMinutes;
			await sleep(Math.max(1, waitMinutes) * 60_000, options.signal);
			if (options.signal?.aborted) break;
			await tickOnce();
		}
	} finally {
		if (parentTimer) clearInterval(parentTimer);
		clearInterval(heartbeatTimer);
		status.running = false;
		status.note = "stopped";
		status.updatedAt = clock().toISOString();
		writeStatus(agentDir, status);
		appendLog(agentDir, "daemon stop");
		await service.close();
		lock.release();
	}
	return status;

	async function tickOnce(): Promise<void> {
		const now = clock();
		if (inspectNamedLock(agentDir, "shui-backup", 10 * 60_000)) {
			status.note = "backup";
			status.updatedAt = now.toISOString();
			writeStatus(agentDir, status);
			return;
		}
		status.note = "ticking";
		status.updatedAt = now.toISOString();
		writeStatus(agentDir, status);
		try {
			const output = await service.tick("daemon", now);
			status.runs += 1;
			status.lastTickAt = output.finished_at;
			status.lastExitCode = output.exit_code;
			status.lastReason = output.reason;
			status.lastError = output.degraded.length > 0 ? `degraded: ${output.degraded.join(", ")}` : null;
			status.note = output.decision === "report" ? "reported" : "silent";
			consecutiveFailures = output.exit_code === 0 ? 0 : consecutiveFailures + 1;
			writeLastTick(agentDir, output);
			appendLog(agentDir, `tick #${status.runs} exit=${output.exit_code} ${output.reason}`);
		} catch (error) {
			status.runs += 1;
			consecutiveFailures += 1;
			status.lastTickAt = now.toISOString();
			status.lastExitCode = 1;
			status.lastError = error instanceof Error ? error.message : String(error);
			status.note = "tick failed";
			appendLog(agentDir, `tick error: ${status.lastError}`);
		}
		const enabled = service.settings.enabled !== false;
		const paused = service.store.getCursor("paused_until");
		const duty = enabled && !(paused && paused > now.toISOString()) ? "on" : "off";
		// "未上班" disables autonomous output on this machine; temporary pause keeps off-duty moments.
		if (enabled && momentDue(agentDir, now, duty).due) {
			status.note = "moment";
			status.updatedAt = clock().toISOString();
			writeStatus(agentDir, status);
			try {
				const result = await refreshMoment({
					agentDir,
					cwd: service.cwd,
					now: clock(),
					duty,
				});
				appendLog(
					agentDir,
					result.ok
						? result.agentSkipped
							? "moment skipped by agent"
							: result.skipped
								? "moment skipped"
								: `moment refreshed: ${result.state?.activity ?? ""}`
						: `moment error: ${result.error ?? "unknown"}`,
				);
			} catch (error) {
				appendLog(agentDir, `moment error: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (!enabled) {
			try {
				await service.reconcileChatQuestions(now);
			} catch {
				// Chat reconciliation is best-effort.
			}
		}
		if (enabled && loadFeedbackQueue(agentDir).length > 0) spawnFeedbackWorker(agentDir);
		try {
			const backup = await runScheduledBackup(agentDir, service.store, now);
			if (backup.ran) appendLog(agentDir, `auto backup: ${backup.result?.path ?? ""}`);
			else if (backup.error) appendLog(agentDir, `auto backup error: ${backup.error}`);
		} catch (error) {
			appendLog(agentDir, `auto backup error: ${error instanceof Error ? error.message : String(error)}`);
		}
		await syncSupportMcp();
		await syncWeb();
		status.updatedAt = clock().toISOString();
		writeStatus(agentDir, status);
	}
}

/** Stop a daemon started by `assistant daemon start`; the daemon clears its own lock. */
export async function stopAssistantDaemon(
	agentDir: string,
	waitMs = 5_000,
): Promise<{ stopped: boolean; pid?: number }> {
	const status = readAssistantDaemonStatus(agentDir);
	if (!status?.running) return { stopped: false };
	if (!Number.isInteger(status.pid) || status.pid <= 0 || !parentAlive(status.pid)) {
		// A forced kill (or crash) leaves the heartbeat file behind; clear it so the next start is clean.
		writeStatus(agentDir, {
			...status,
			running: false,
			note: "stopped",
			updatedAt: new Date().toISOString(),
		});
		return { stopped: false, pid: status.pid };
	}
	try {
		process.kill(status.pid, "SIGTERM");
	} catch {
		return { stopped: false, pid: status.pid };
	}
	const deadline = Date.now() + waitMs;
	while (Date.now() < deadline) {
		const next = readAssistantDaemonStatus(agentDir);
		if (!next || !next.running) return { stopped: true, pid: status.pid };
		if (!parentAlive(status.pid)) {
			writeStatus(agentDir, {
				...next,
				running: false,
				note: "stopped",
				updatedAt: new Date().toISOString(),
			});
			return { stopped: true, pid: status.pid };
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return { stopped: parentAlive(status.pid) === false, pid: status.pid };
}
