/**
 * 采集 daemon：按间隔跑启用的采集器（微信/邮件等）与微信 OCR，写 status.json 与 5MB 轮转日志。
 * 由 desktop supervisor 或 `ton collector run` 启动；桌面退出即停。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { ensureArchiveLayout } from "../kb/archive/layout.ts";
import { runCollector } from "../kb/archive/sync.ts";
import { resolveWechatArchiveRoot } from "../kb/wechat/archive-index.ts";
import { runWechatJudge } from "../kb/wechat/judge.ts";
import { runWechatOcr } from "../kb/wechat/ocr.ts";
import { loadMirrorConfig } from "../mirror/config.ts";
import { resolveTickRole } from "../mirror/role.ts";
import { runMirrorSync } from "../mirror/sync.ts";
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
	const config = loadCollectorConfig(agentDir);
	const notes: string[] = [];
	let ok = true;
	if (config.sync) {
		try {
			if (deps.sync) {
				await deps.sync();
				notes.push("sync ok");
			} else {
				// 微信只能由 primary 采集；standby 即使本机有微信也不写，避免双主。
				const role = await resolveTickRole({ agentDir, now: Date.now() });
				const results = await runCollector(agentDir, "enabled", undefined, {
					skip: role.primary ? [] : ["wechat"],
				});
				if (!role.primary) notes.push(`standby: ${role.note}`);
				const failed = results.filter((result) => !result.ok);
				if (failed.length > 0) {
					ok = false;
					notes.push(`sync failed: ${failed.map((result) => `${result.id}:${result.note}`).join("; ")}`);
				} else {
					notes.push(`sync ok (${results.length})`);
				}
			}
		} catch (error) {
			ok = false;
			notes.push(`sync error: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (config.ocr) {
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
	if (config.judge) {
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
				if (!mirror.peer.host) notes.push("mirror skipped: no peer");
				else {
					const layout = ensureArchiveLayout(agentDir);
					const result = await runMirrorSync(agentDir, layout.root, mirror);
					if (!result.ok) ok = false;
					notes.push(`mirror ${result.ok ? "ok" : "failed"} (${result.results.length})`);
				}
			}
		} catch (error) {
			ok = false;
			notes.push(`mirror error: ${error instanceof Error ? error.message : String(error)}`);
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

export async function runCollectorDaemon(agentDir: string, options: DaemonOptions = {}): Promise<CollectorStatus> {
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
		try {
			const result = await runCollectorOnce(agentDir, options.deps);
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
	status.updatedAt = new Date().toISOString();
	status.lastNote = "stopped";
	writeStatus(agentDir, status);
	logLine(agentDir, "daemon stop");
	return status;
}
