/**
 * 采集 daemon：按间隔跑启用的采集器（微信/邮件等）与微信 OCR，写 status.json 与 5MB 轮转日志。
 * 由 desktop supervisor 或 `ton collector run` 启动；桌面退出即停。
 */

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { claimSources, nodeId, readLeases } from "../fleet/leases.ts";
import { pullFleet } from "../fleet/sync.ts";
import { enabledCollectorSlots, loadCollectorsConfig } from "../kb/archive/collectors-config.ts";
import { ensureArchiveLayout } from "../kb/archive/layout.ts";
import { runCollector } from "../kb/archive/sync.ts";
import { resolveWechatArchiveRoot } from "../kb/wechat/archive-index.ts";
import { runWechatJudge } from "../kb/wechat/judge.ts";
import { runWechatOcr } from "../kb/wechat/ocr.ts";
import { loadMemoryConfig } from "../memory/config.ts";
import { loadMirrorConfig } from "../mirror/config.ts";
import { pullSlotFromPeer, runMirrorSync } from "../mirror/sync.ts";
import { type CollectorConfig, loadCollectorConfig } from "./config.ts";
import { getCollectorDir, getCollectorLogPath, getCollectorStatusPath } from "./paths.ts";

export interface CollectorStatus {
	pid: number;
	startedAt: string;
	updatedAt: string;
	lastRunAt: string | null;
	lastOk: boolean | null;
	lastError: string | null;
	lastNote: string;
	runs: number;
	config: CollectorConfig;
}

export interface CollectorDeps {
	/** 测试注入：默认 runCollector("enabled") */
	sync?: () => Promise<unknown>;
	/** 测试注入：默认扫描微信归档并 OCR */
	ocr?: () => Promise<{ note: string; failed: number }>;
	/** 测试注入：默认按 mirror 配置同步归档 */
	mirror?: () => Promise<{ ok: boolean; note: string }>;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function logLine(agentDir: string, line: string): void {
	const path = getCollectorLogPath(agentDir);
	try {
		mkdirSync(getCollectorDir(agentDir), { recursive: true });
		if (existsSync(path) && statSync(path).size > MAX_LOG_BYTES) renameSync(path, `${path}.1`);
		appendFileSync(path, `${new Date().toISOString()} ${line}\n`, "utf8");
	} catch {
		// 日志失败不影响采集
	}
}

function writeStatus(agentDir: string, status: CollectorStatus): void {
	mkdirSync(getCollectorDir(agentDir), { recursive: true });
	const path = getCollectorStatusPath(agentDir);
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

export function readCollectorStatus(agentDir: string): CollectorStatus | undefined {
	const path = getCollectorStatusPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as CollectorStatus;
	} catch {
		return undefined;
	}
}

/** 跑一轮：启用的采集器 + 微信 OCR（两者都可注入/关闭）。 */
export async function runCollectorOnce(
	agentDir: string,
	deps: CollectorDeps = {},
): Promise<{ ok: boolean; note: string }> {
	// 先拉对端保存的共享配置（来源参数/密钥），再按最新配置跑本轮。
	await pullFleet(agentDir).catch(() => undefined);
	const config = loadCollectorConfig(agentDir);
	const notes: string[] = [];
	let ok = true;
	// 没有共享仓库时本机独立采集；有租约时 wechat 的 OCR/判官只由 owner 跑。
	let ownsWechat = true;
	if (config.sync) {
		try {
			if (deps.sync) {
				await deps.sync();
				notes.push("sync ok");
			} else {
				const repo = loadMemoryConfig(agentDir).repo;
				if (!repo) {
					const results = await runCollector(agentDir, "enabled");
					const failed = results.filter((result) => !result.ok);
					if (failed.length > 0) {
						ok = false;
						notes.push(`sync failed: ${failed.map((result) => `${result.id}:${result.note}`).join("; ")}`);
					} else {
						notes.push(`sync ok (${results.length})`);
					}
				} else {
					// 有共享仓库：按来源租约决定本机采集哪些来源，其他来源由 owner 节点负责。
					const enabled = enabledCollectorSlots(loadCollectorsConfig(agentDir));
					const claims = await claimSources(agentDir, enabled, Date.now());
					const owned = new Set([...claims.entries()].filter(([, result]) => result.ok).map(([source]) => source));
					ownsWechat = owned.has("wechat");
					if (owned.size === 0) {
						notes.push("来源租约都在其他节点，本机不采集");
					} else {
						for (const [source, claim] of claims) {
							if (!claim.ok || !claim.takenFrom) continue;
							const pulled = await pullSlotFromPeer(agentDir, source);
							notes.push(
								pulled.ok
									? `接管 ${source} 前已从 ${claim.takenFrom} 拉取归档`
									: `接管 ${source} 拉取失败（继续本地归档）: ${pulled.error ?? ""}`,
							);
						}
						const skip = enabled.filter((source) => !owned.has(source));
						if (skip.length > 0) notes.push(`跳过未持有租约的来源: ${skip.join(", ")}`);
						const results = await runCollector(agentDir, "enabled", undefined, { skip });
						const failed = results.filter((result) => !result.ok);
						if (failed.length > 0) {
							ok = false;
							notes.push(`sync failed: ${failed.map((result) => `${result.id}:${result.note}`).join("; ")}`);
						} else {
							notes.push(`sync ok (${results.length})`);
						}
					}
				}
			}
		} catch (error) {
			ok = false;
			notes.push(`sync error: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (config.judge && ownsWechat) {
		try {
			const result = await runWechatJudge(agentDir, { limit: config.ocrLimit > 0 ? config.ocrLimit : undefined });
			if (result.failed > 0) ok = false;
			notes.push(result.note);
		} catch (error) {
			ok = false;
			notes.push(`judge error: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (config.mirror) {
		try {
			if (deps.mirror) {
				const result = await deps.mirror();
				if (!result.ok) ok = false;
				notes.push(result.note);
			} else {
				const mirror = loadMirrorConfig(agentDir);
				if (!mirror.peer.host) notes.push("节点同步：未配置对端");
				else {
					const layout = ensureArchiveLayout(agentDir);
					const result = await runMirrorSync(agentDir, layout.root, mirror, {
						leases: readLeases(agentDir),
						localNode: nodeId(),
					});
					if (!result.ok) ok = false;
					notes.push(`节点同步 ${result.ok ? "ok" : "失败"} (${result.results.length})`);
				}
			}
		} catch (error) {
			ok = false;
			notes.push(`节点同步错误：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	// OCR 放最后：图片识别可能跑很久，不能拖慢归档同步和判官。
	if (config.ocr && ownsWechat) {
		try {
			if (deps.ocr) {
				const result = await deps.ocr();
				if (result.failed > 0) ok = false;
				notes.push(result.note);
			} else {
				const root = resolveWechatArchiveRoot(agentDir);
				if (!root) notes.push("ocr skipped: no wechat archive root");
				else {
					const result = await runWechatOcr(agentDir, root, {
						limit: config.ocrLimit > 0 ? config.ocrLimit : undefined,
					});
					if (result.failed > 0) ok = false;
					notes.push(result.note);
				}
			}
		} catch (error) {
			ok = false;
			notes.push(`ocr error: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { ok, note: notes.join(" | ") };
}

export interface DaemonOptions {
	signal?: AbortSignal;
	deps?: CollectorDeps;
	/** 测试注入：替换定时器 */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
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

function parentAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function daemonLockPath(agentDir: string): string {
	return join(getCollectorDir(agentDir), "daemon.lock");
}

/** 单飞锁：同一个节点只允许一个采集进程；父进程崩溃留下的锁由下一个进程清理。 */
function acquireDaemonLock(agentDir: string): boolean {
	mkdirSync(getCollectorDir(agentDir), { recursive: true });
	const file = daemonLockPath(agentDir);
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(file, `${process.pid}\n`, { flag: "wx" });
			return true;
		} catch {
			let pid = 0;
			try {
				pid = Number(readFileSync(file, "utf8").trim());
			} catch {
				// 锁文件读不到，直接重试
			}
			if (pid > 0 && pid !== process.pid && parentAlive(pid)) return false;
			try {
				unlinkSync(file);
			} catch {
				return false;
			}
		}
	}
	return false;
}

function releaseDaemonLock(agentDir: string): void {
	try {
		const file = daemonLockPath(agentDir);
		const pid = Number(readFileSync(file, "utf8").trim());
		if (pid === process.pid) unlinkSync(file);
	} catch {
		// 已被清理
	}
}

export async function runCollectorDaemon(agentDir: string, options: DaemonOptions = {}): Promise<CollectorStatus> {
	if (!acquireDaemonLock(agentDir)) {
		const status = readCollectorStatus(agentDir);
		logLine(agentDir, "another collector is running; exit");
		return (
			status ?? {
				pid: process.pid,
				startedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				lastRunAt: null,
				lastOk: null,
				lastError: null,
				lastNote: "another collector is running",
				runs: 0,
				config: loadCollectorConfig(agentDir),
			}
		);
	}
	const parentPid = Number(process.env.TON_PARENT_PID);
	let parentTimer: NodeJS.Timeout | undefined;
	if (Number.isFinite(parentPid) && parentPid > 0) {
		// 长任务（OCR/同步）期间也要能发现父进程已退出，避免遗留孤儿进程。
		parentTimer = setInterval(() => {
			if (!parentAlive(parentPid)) {
				logLine(agentDir, "parent exited; collector stops");
				process.exit(0);
			}
		}, 5_000);
		parentTimer.unref();
	}
	const config = loadCollectorConfig(agentDir);
	const sleep = options.sleep ?? defaultSleep;
	const signal = options.signal;
	const status: CollectorStatus = {
		pid: process.pid,
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		lastRunAt: null,
		lastOk: null,
		lastError: null,
		lastNote: "starting",
		runs: 0,
		config,
	};
	writeStatus(agentDir, status);
	logLine(agentDir, `daemon start pid=${process.pid} interval=${config.intervalSeconds}s`);
	while (!signal?.aborted) {
		const parentPid = Number(process.env.TON_PARENT_PID);
		// Windows 上父进程退出后 process.ppid 仍是旧 PID，必须探测存活。
		if (Number.isFinite(parentPid) && parentPid > 0 && (process.ppid !== parentPid || !parentAlive(parentPid))) {
			status.lastNote = "parent exited";
			logLine(agentDir, "parent exited; collector stops");
			break;
		}
		try {
			status.lastNote = "running";
			writeStatus(agentDir, status);
			const result = await runCollectorOnce(agentDir, options.deps);
			status.config = loadCollectorConfig(agentDir);
			status.lastRunAt = new Date().toISOString();
			status.lastOk = result.ok;
			status.lastError = result.ok ? null : result.note;
			status.lastNote = result.note;
			status.runs += 1;
			logLine(agentDir, `run #${status.runs} ${result.ok ? "ok" : "failed"}: ${result.note}`);
		} catch (error) {
			status.lastRunAt = new Date().toISOString();
			status.lastOk = false;
			status.lastError = error instanceof Error ? error.message : String(error);
			logLine(agentDir, `run error: ${status.lastError}`);
		}
		status.updatedAt = new Date().toISOString();
		writeStatus(agentDir, status);
		await sleep(config.intervalSeconds * 1000, signal);
	}
	if (parentTimer) clearInterval(parentTimer);
	status.updatedAt = new Date().toISOString();
	status.lastNote = "stopped";
	writeStatus(agentDir, status);
	releaseDaemonLock(agentDir);
	logLine(agentDir, "daemon stop");
	return status;
}
