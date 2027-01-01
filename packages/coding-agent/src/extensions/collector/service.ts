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
import { collectFleetDoctor } from "../fleet/doctor.ts";
import { claimSources, nodeId, readLeases, releaseSource } from "../fleet/leases.ts";
import { pullFleet } from "../fleet/sync.ts";
import { enabledAgentSources, loadAgentsConfig } from "../kb/agents/config.ts";
import { AGENT_KB_ROOT_ID } from "../kb/agents/types.ts";
import { archiveSlotRootId, enabledCollectorSlots, loadCollectorsConfig } from "../kb/archive/collectors-config.ts";
import { ensureArchiveLayout } from "../kb/archive/layout.ts";
import { runCollector } from "../kb/archive/sync.ts";
import { collectRootFiles } from "../kb/ingest.ts";
import { createKbService } from "../kb/service.ts";
import type { KbRoot } from "../kb/types.ts";
import { resolveWechatArchiveRoot } from "../kb/wechat/archive-index.ts";
import { runWechatJudge } from "../kb/wechat/judge.ts";
import { runWechatOcr } from "../kb/wechat/ocr.ts";
import { loadMemoryConfig } from "../memory/config.ts";
import { createMemoryService } from "../memory/service.ts";
import { loadMirrorConfig } from "../mirror/config.ts";
import { pullSlotFromPeer, runMirrorSync } from "../mirror/sync.ts";
import { COLLECTOR_INTERVAL_SECONDS, type CollectorConfig, loadCollectorConfig } from "./config.ts";
import {
	appendIngestLatencySample,
	formatLatencyMs,
	type IngestLatencySample,
	type IngestLatencySummary,
	makeIngestLatencySample,
	newestSourceAtForPaths,
	readIngestLatencySamples,
	summarizeIngestLatency,
} from "./ingest-latency.ts";
import { getCollectorDir, getCollectorLogPath, getCollectorStatusPath } from "./paths.ts";

export interface CollectorHealth {
	id: string;
	/** source = 采集器；service = OCR/判官/节点同步等服务项 */
	kind: "source" | "service";
	ok: boolean;
	note: string;
	written?: number;
	at: string;
}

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
	lastSources?: CollectorHealth[];
	lastDurationMs?: number;
	nextRunAt?: string | null;
	/** 最近一轮的队列水位（OCR 由 OCR 结果给出） */
	lastQueues?: { ocrPending?: number };
	/** 采集 → 索引延迟摘要（近 7 天样本，目标 P95 < 5 分钟） */
	ingestLatency?: IngestLatencySummary;
}

export interface CollectorDeps {
	/** 测试注入：默认 runCollector("enabled") */
	sync?: () => Promise<unknown>;
	/** 测试注入：默认扫描微信归档并 OCR */
	ocr?: () => Promise<{ note: string; failed: number; pending?: number }>;
	/** 测试注入：默认按 mirror 配置同步归档 */
	mirror?: () => Promise<{ ok: boolean; note: string }>;
}

/** 节点同步摘要：失败时带首个失败槽位的第一行原因，避免只看到「失败 (4)」无从排查。 */
export function mirrorSyncNote(result: {
	ok: boolean;
	results: Array<{ slot: string; direction: string; ok: boolean; error?: string }>;
}): string {
	const base = `节点同步 ${result.ok ? "ok" : "失败"} (${result.results.length})`;
	if (result.ok) return base;
	const failed = result.results.find((item) => !item.ok && item.direction !== "skip");
	const detail = failed?.error?.split(/\r?\n/)[0]?.trim();
	if (!failed || !detail) return base;
	const reason = detail.length > 120 ? `${detail.slice(0, 120)}…` : detail;
	return `${base}：${failed.slot} ${failed.direction} ${reason}`;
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

const PEER_INDEX_INTERVAL_MS = 30 * 60_000;

interface PeerRootSignature {
	count: number;
	newestMtimeMs: number;
}

interface PeerIndexState {
	at?: number;
	roots?: Record<string, PeerRootSignature>;
}

function peerIndexPath(agentDir: string): string {
	return join(getCollectorDir(agentDir), "peer-index.json");
}

function readPeerIndexState(agentDir: string): PeerIndexState {
	try {
		const raw = JSON.parse(readFileSync(peerIndexPath(agentDir), "utf8")) as unknown;
		if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as PeerIndexState;
	} catch {
		// 首次运行没有记录
	}
	return {};
}

function writePeerIndexState(agentDir: string, state: PeerIndexState): void {
	try {
		mkdirSync(getCollectorDir(agentDir), { recursive: true });
		writeFileSync(peerIndexPath(agentDir), `${JSON.stringify(state)}\n`, "utf8");
	} catch {
		// 写失败不影响本次索引结果
	}
}

function rootFileSignature(root: KbRoot): PeerRootSignature {
	const files = collectRootFiles(root);
	let newestMtimeMs = 0;
	for (const file of files) {
		try {
			const info = statSync(file);
			if (info.mtimeMs > newestMtimeMs) newestMtimeMs = info.mtimeMs;
		} catch {
			// 文件在扫描间隙消失
		}
	}
	return { count: files.length, newestMtimeMs: Math.round(newestMtimeMs) };
}

function sameRootSignature(a: PeerRootSignature | undefined, b: PeerRootSignature | undefined): boolean {
	return Boolean(a && b && a.count === b.count && a.newestMtimeMs === b.newestMtimeMs);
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
): Promise<{
	ok: boolean;
	note: string;
	sources: CollectorHealth[];
	queues: { ocrPending?: number };
	latencySamples: IngestLatencySample[];
}> {
	// 先拉对端保存的共享配置（来源参数/密钥），再按最新配置跑本轮。
	await pullFleet(agentDir).catch(() => undefined);
	const config = loadCollectorConfig(agentDir);
	const notes: string[] = [];
	const sources: CollectorHealth[] = [];
	const latencySamples: IngestLatencySample[] = [];
	let ocrPending: number | undefined;
	const health = (entry: Omit<CollectorHealth, "at">): void => {
		sources.push({ ...entry, at: new Date().toISOString() });
	};
	const recordLatency = (sample?: IngestLatencySample): void => {
		if (!sample) return;
		latencySamples.push(sample);
		appendIngestLatencySample(agentDir, sample);
		notes.push(`入库延迟 ${sample.source} ${formatLatencyMs(sample.lagMs)}`);
	};
	let ok = true;
	try {
		const pruned = await createKbService(agentDir).pruneArchiveOrphans();
		if (pruned.roots.length > 0) {
			notes.push(`清理停用归档索引: ${pruned.roots.join(", ")}（${pruned.docs} 条）`);
		}
	} catch {
		// 清理失败不阻塞采集，下一轮再试。
	}
	// 没有共享仓库时本机独立采集；有租约时 wechat 的 OCR/判官只由 owner 跑。
	let ownsWechat = true;
	const paused = new Set(config.pausedSources);
	const recordResults = (results: Array<{ id: string; ok: boolean; note: string; written?: number }>): void => {
		for (const result of results) {
			health({ id: result.id, kind: "source", ok: result.ok, note: result.note, written: result.written });
		}
	};
	if (config.sync) {
		try {
			if (deps.sync) {
				await deps.sync();
				notes.push("sync ok");
				health({ id: "sync", kind: "service", ok: true, note: "sync ok" });
			} else {
				const repo = loadMemoryConfig(agentDir).repo;
				if (!repo) {
					const enabledAll: string[] = [
						...enabledCollectorSlots(loadCollectorsConfig(agentDir)),
						...enabledAgentSources(loadAgentsConfig(agentDir)),
					];
					const pausedSlots = enabledAll.filter((source) => paused.has(source));
					const results = await runCollector(agentDir, "enabled", undefined, { skip: pausedSlots });
					recordResults(results);
					for (const result of results) recordLatency(result.latency);
					const failed = results.filter((result) => !result.ok);
					if (failed.length > 0) {
						ok = false;
						notes.push(`sync failed: ${failed.map((result) => `${result.id}:${result.note}`).join("; ")}`);
					} else {
						notes.push(`sync ok (${results.length})`);
					}
				} else {
					// 有共享仓库：按来源租约决定本机采集哪些来源，其他来源由 owner 节点负责。
					// Agent 记忆来自本机配置目录，不参与租约，每台机器各自采集自己的。
					const cfgCollectors = loadCollectorsConfig(agentDir);
					const enabledSlots = enabledCollectorSlots(cfgCollectors);
					const enabledAgents = enabledAgentSources(loadAgentsConfig(agentDir));
					const enabledAll: string[] = [...enabledSlots, ...enabledAgents];
					const pausedTargets = enabledAll.filter((source) => paused.has(source));
					if (pausedTargets.length > 0) {
						for (const source of enabledSlots) {
							if (paused.has(source)) await releaseSource(agentDir, source, Date.now());
						}
						notes.push(`本机暂停: ${pausedTargets.join(", ")}`);
						for (const source of pausedTargets) {
							health({ id: source, kind: "source", ok: true, note: "已暂停（本机）" });
						}
					}
					const claimable = enabledSlots.filter((source) => !paused.has(source));
					const claims = await claimSources(agentDir, claimable, Date.now());
					const owned = new Set([...claims.entries()].filter(([, result]) => result.ok).map(([source]) => source));
					ownsWechat = owned.has("wechat");
					for (const [source, claim] of claims) {
						if (!claim.ok || !claim.takenFrom) continue;
						const pulled = await pullSlotFromPeer(agentDir, source);
						notes.push(
							pulled.ok
								? `接管 ${source} 前已从 ${claim.takenFrom} 拉取归档`
								: `接管 ${source} 拉取失败（继续本地归档）: ${pulled.error ?? ""}`,
						);
					}
					const slotSet = new Set<string>(enabledSlots);
					const skip = enabledAll.filter(
						(source) => paused.has(source) || (slotSet.has(source) && !owned.has(source)),
					);
					if (skip.length > 0) notes.push(`跳过未持有租约/暂停的来源: ${skip.join(", ")}`);
					const runnable = enabledAll.filter((source) => !skip.includes(source));
					if (runnable.length === 0) {
						notes.push("来源租约都在其他节点，本机不采集");
					} else {
						const results = await runCollector(agentDir, "enabled", undefined, { skip });
						recordResults(results);
						for (const result of results) recordLatency(result.latency);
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
			health({ id: "sync", kind: "service", ok: false, note: notes.at(-1) ?? "sync error" });
		}
	}
	if (config.mirror) {
		try {
			if (deps.mirror) {
				const result = await deps.mirror();
				if (!result.ok) ok = false;
				notes.push(result.note);
				health({ id: "mirror", kind: "service", ok: result.ok, note: result.note });
			} else {
				const mirror = loadMirrorConfig(agentDir);
				if (!mirror.peer.host) {
					notes.push("节点同步：未配置对端");
					health({ id: "mirror", kind: "service", ok: true, note: "未配置对端" });
				} else {
					const layout = ensureArchiveLayout(agentDir);
					const result = await runMirrorSync(agentDir, layout.root, mirror, {
						leases: readLeases(agentDir),
						localNode: nodeId(),
					});
					if (!result.ok) ok = false;
					const note = mirrorSyncNote(result);
					notes.push(note);
					health({ id: "mirror", kind: "service", ok: result.ok, note });
				}
			}
		} catch (error) {
			ok = false;
			notes.push(`节点同步错误：${error instanceof Error ? error.message : String(error)}`);
			health({ id: "mirror", kind: "service", ok: false, note: notes.at(-1) ?? "节点同步错误" });
		}
	}
	// 对端负责的 source 也会镜像到本机；按 10 分钟节奏补只读索引，保证两边都能搜到。
	if (config.sync) {
		try {
			const enabledRoots = new Set<string>([
				...enabledCollectorSlots(loadCollectorsConfig(agentDir)).map((slot) => archiveSlotRootId(slot)),
				...(enabledAgentSources(loadAgentsConfig(agentDir)).length > 0 ? [AGENT_KB_ROOT_ID] : []),
			]);
			const kb = createKbService(agentDir);
			const status = await kb.status();
			const peerRoots = status.roots.filter((root) => root.id.startsWith("archive-") && !enabledRoots.has(root.id));
			if (peerRoots.length > 0) {
				const fullRoots = new Map(kb.listRoots().map((root) => [root.id, root]));
				const state = readPeerIndexState(agentDir);
				const due =
					typeof state.at !== "number" ||
					!Number.isFinite(state.at) ||
					Date.now() - state.at >= PEER_INDEX_INTERVAL_MS;
				const nextRoots: Record<string, PeerRootSignature> = { ...(state.roots ?? {}) };
				let indexed = 0;
				for (const root of peerRoots) {
					const fullRoot = fullRoots.get(root.id);
					let signature: PeerRootSignature | undefined;
					if (fullRoot) {
						try {
							signature = rootFileSignature(fullRoot);
						} catch {
							signature = undefined;
						}
					}
					const previous = state.roots?.[root.id];
					const changed = Boolean(signature && !sameRootSignature(previous, signature));
					const shouldIndex = due || changed || root.docs === 0;
					if (!shouldIndex) continue;
					const results = await kb.reindex(root.id, { embed: false });
					const upserted = results.reduce((sum, result) => sum + result.upserted, 0);
					indexed += upserted;
					const changedPaths = results.flatMap((result) => result.upsertedPaths);
					const source = root.id.replace(/^archive-/, "");
					recordLatency(
						makeIngestLatencySample({
							source,
							written: upserted,
							newestSourceAt: newestSourceAtForPaths(root.id, changedPaths),
							indexedAt: new Date(),
						}) ?? undefined,
					);
					if (signature) nextRoots[root.id] = signature;
				}
				writePeerIndexState(agentDir, {
					at: due ? Date.now() : (state.at ?? Date.now()),
					roots: nextRoots,
				});
				if (indexed > 0) {
					const note = `对端归档补索引 ${indexed} 条`;
					notes.push(note);
					health({ id: "peer-index", kind: "service", ok: true, note });
				}
			}
		} catch (error) {
			notes.push(`对端归档补索引失败：${error instanceof Error ? error.message : String(error)}`);
			health({ id: "peer-index", kind: "service", ok: false, note: notes.at(-1) ?? "对端归档补索引失败" });
		}
	}
	if (config.judge && ownsWechat) {
		try {
			const result = await runWechatJudge(agentDir);
			if (result.failed > 0) ok = false;
			notes.push(result.note);
			health({ id: "judge", kind: "service", ok: result.failed === 0, note: result.note });
		} catch (error) {
			ok = false;
			notes.push(`judge error: ${error instanceof Error ? error.message : String(error)}`);
			health({ id: "judge", kind: "service", ok: false, note: notes.at(-1) ?? "judge error" });
		}
	}
	// 文本入库只建块；向量按小批量在后台补，避免一次 reindex 把采集循环卡死。
	if (config.embed) {
		try {
			const result = await createKbService(agentDir).embedPending({ limitChunks: 1024 });
			if (result.embedded > 0 || result.missing > 0) {
				const note = `向量补齐 ${result.embedded} 块，剩余 ${result.missing}`;
				notes.push(note);
				health({ id: "embed", kind: "service", ok: true, note });
			}
		} catch (error) {
			ok = false;
			notes.push(`向量补齐失败：${error instanceof Error ? error.message : String(error)}`);
			health({ id: "embed", kind: "service", ok: false, note: notes.at(-1) ?? "向量补齐失败" });
		}
	}
	// OCR 放最后：图片识别可能跑很久，不能拖慢归档同步和判官。
	if (config.ocr && ownsWechat) {
		try {
			if (deps.ocr) {
				const result = await deps.ocr();
				if (result.failed > 0) ok = false;
				notes.push(result.note);
				ocrPending = result.pending;
				health({ id: "ocr", kind: "service", ok: result.failed === 0, note: result.note });
			} else {
				const root = resolveWechatArchiveRoot(agentDir);
				if (!root) {
					notes.push("ocr skipped: no wechat archive root");
					health({ id: "ocr", kind: "service", ok: true, note: "没有微信归档" });
				} else {
					const result = await runWechatOcr(agentDir, root, {
						limit: config.ocrLimit > 0 ? config.ocrLimit : undefined,
						budgetMs: 120_000,
					});
					if (result.failed > 0) ok = false;
					notes.push(result.note);
					ocrPending = result.pending;
					health({ id: "ocr", kind: "service", ok: result.failed === 0, note: result.note });
				}
			}
		} catch (error) {
			ok = false;
			notes.push(`ocr error: ${error instanceof Error ? error.message : String(error)}`);
			health({ id: "ocr", kind: "service", ok: false, note: notes.at(-1) ?? "ocr error" });
		}
	}
	try {
		// 腾讯文档 token 不会自动刷新：到期前 3 天起写一条幂等任务，让助理和面板都能提醒。
		const tencent = collectFleetDoctor(agentDir).credentials.find((item) => item.id === "tencent-docs");
		if (tencent?.expiresAt && (!tencent.ok || tencent.warn)) {
			const due = new Date(tencent.expiresAt).toISOString().slice(0, 10);
			await createMemoryService(agentDir).write({
				title: tencent.ok ? "腾讯文档授权即将过期" : "腾讯文档授权已过期",
				body: "在 ton settings → 知识库重新授权腾讯文档，否则新文档不会继续归档。",
				kind: "todo",
				due,
				needsAction: true,
				writer: "collector",
				idempotencyKey: `tencent-docs-auth:${tencent.expiresAt}`,
			});
			notes.push("腾讯文档授权提醒已写入任务");
		}
	} catch {
		// 提醒失败不影响采集
	}
	return { ok, note: notes.join(" | "), sources, queues: { ocrPending }, latencySamples };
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
	logLine(agentDir, `daemon start pid=${process.pid} interval=${COLLECTOR_INTERVAL_SECONDS}s`);
	while (!signal?.aborted) {
		const parentPid = Number(process.env.TON_PARENT_PID);
		// Windows 上父进程退出后 process.ppid 仍是旧 PID，必须探测存活。
		if (Number.isFinite(parentPid) && parentPid > 0 && (process.ppid !== parentPid || !parentAlive(parentPid))) {
			status.lastNote = "parent exited";
			logLine(agentDir, "parent exited; collector stops");
			break;
		}
		const runStarted = Date.now();
		try {
			status.lastNote = "running";
			writeStatus(agentDir, status);
			const result = await runCollectorOnce(agentDir, options.deps);
			status.config = loadCollectorConfig(agentDir);
			status.lastRunAt = new Date().toISOString();
			status.lastOk = result.ok;
			status.lastError = result.ok ? null : result.note;
			status.lastNote = result.note;
			status.lastSources = result.sources;
			status.lastQueues = result.queues;
			status.ingestLatency = summarizeIngestLatency(readIngestLatencySamples(agentDir));
			status.lastDurationMs = Date.now() - runStarted;
			status.nextRunAt = new Date(Date.now() + COLLECTOR_INTERVAL_SECONDS * 1000).toISOString();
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
		await sleep(COLLECTOR_INTERVAL_SECONDS * 1000, signal);
	}
	if (parentTimer) clearInterval(parentTimer);
	status.updatedAt = new Date().toISOString();
	status.lastNote = "stopped";
	writeStatus(agentDir, status);
	releaseDaemonLock(agentDir);
	logLine(agentDir, "daemon stop");
	return status;
}
