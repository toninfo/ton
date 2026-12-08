/**
 * `ton collector`：采集 daemon 的启停与状态。桌面 supervisor 用同一 CLI 的 JSON 输出。
 */

import { existsSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME } from "../../config.ts";
import { CliArgs } from "../cli.ts";
import { ensureArchiveLayout } from "../kb/archive/layout.ts";
import { cutoffDay } from "../kb/date.ts";
import { resolveWechatArchiveRoot } from "../kb/wechat/archive-index.ts";
import { type JudgedLine, shouldJudge } from "../kb/wechat/judge.ts";
import { loadJudgeConfig } from "../kb/wechat/judge-config.ts";
import { loadWechatSelfIds } from "../kb/wechat/self-ids.ts";
import { loadCollectorConfig, saveCollectorConfig } from "./config.ts";
import { getCollectorLogPath } from "./paths.ts";
import { type CollectorStatus, readCollectorStatus, runCollectorDaemon, runCollectorOnce } from "./service.ts";

const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} collector run        Run the collector daemon in the foreground
  ${APP_NAME} collector once       Run one collection round and exit
  ${APP_NAME} collector status [--json]
  ${APP_NAME} collector pause <source>
  ${APP_NAME} collector resume <source>
  ${APP_NAME} collector interval <seconds>
  ${APP_NAME} collector proxy <http://host:port|clear>
  ${APP_NAME} collector logs [--lines N] [--json]

Collectors write into the archive root (kb/collectors.json); OCR uses kb/ocr.json.
Config: ~/${CONFIG_DIR_NAME}/agent/collector/config.json`;

const SOURCES = ["wechat", "email", "notion", "obsidian", "tencent-docs", "git"] as const;

function queueDepths(agentDir: string, status: CollectorStatus): { ocr?: number; judge?: number; media?: number } {
	const queues: { ocr?: number; judge?: number; media?: number } = {};
	const ran = new Set((status.lastSources ?? []).map((item) => item.id));
	if (typeof status.lastQueues?.ocrPending === "number") queues.ocr = status.lastQueues.ocrPending;
	if (ran.has("judge"))
		try {
			const db = new DatabaseSync(join(agentDir, "kb", "wechat-index.sqlite"));
			const judgeConfig = loadJudgeConfig(agentDir);
			let cursor = 0;
			try {
				const raw = JSON.parse(readFileSync(join(agentDir, "kb", "judge-cursor.json"), "utf8")) as {
					lastLineId?: unknown;
				};
				if (typeof raw.lastLineId === "number") cursor = raw.lastLineId;
			} catch {
				// 没有游标视为 0
			}
			// 只统计判官真正会处理的消息：按日期取候选，再用同一套规则排掉自己/
			// OCR/噪音；历史回灌的行号不再算进队列。
			const cutoff = cutoffDay(judgeConfig.maxAgeDays, new Date());
			if (cutoff) {
				const selfIds = new Set(loadWechatSelfIds(agentDir));
				const rows = db
					.prepare("SELECT id, day, session, kind, peer, ts, who, text FROM lines WHERE id > ? AND day >= ?")
					.all(cursor, cutoff) as unknown as JudgedLine[];
				queues.judge = rows.filter((line) => shouldJudge(line, judgeConfig.maxChars, selfIds)).length;
			} else {
				const row = db.prepare("SELECT COUNT(*) AS n FROM lines WHERE id > ?").get(cursor) as
					| { n: number }
					| undefined;
				queues.judge = row?.n ?? 0;
			}
			db.close();
		} catch {
			// 索引不存在
		}
	if (ran.has("wechat"))
		try {
			const root = resolveWechatArchiveRoot(agentDir);
			if (root) {
				const raw = JSON.parse(readFileSync(join(root, ".state", "pending-media.json"), "utf8")) as unknown;
				if (Array.isArray(raw)) queues.media = raw.length;
			}
		} catch {
			// 没有待补媒体
		}
	return queues;
}

function diskUsage(agentDir: string): { root: string; totalBytes: number; freeBytes: number } | null {
	try {
		const root = ensureArchiveLayout(agentDir).root;
		const stat = statfsSync(root);
		return {
			root,
			totalBytes: Number(stat.blocks) * Number(stat.bsize),
			freeBytes: Number(stat.bavail) * Number(stat.bsize),
		};
	} catch {
		return null;
	}
}

export interface CollectorCommandOptions {
	agentDir: string;
	cwd: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
}

export async function runCollectorCommand(args: string[], options: CollectorCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [cmd] = args;
	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		log(HELP);
		return 0;
	}
	if (cmd === "status") {
		const a = new CliArgs(args.slice(1), { json: "flag" });
		const status = readCollectorStatus(options.agentDir);
		if (!status) {
			if (a.flag("json")) log(JSON.stringify({ running: false }));
			else log("collector: not running (no status.json)");
			return 0;
		}
		const payload = { ...status, queues: queueDepths(options.agentDir, status), disk: diskUsage(options.agentDir) };
		if (a.flag("json")) log(JSON.stringify(payload));
		else {
			log(`collector pid=${status.pid} runs=${status.runs} lastOk=${status.lastOk} updated=${status.updatedAt}`);
			log(`  ${status.lastNote}`);
			if (status.lastError) log(`  error: ${status.lastError}`);
		}
		return 0;
	}
	if (cmd === "interval") {
		const seconds = Number(args[1]);
		if (!Number.isInteger(seconds) || seconds < 30 || seconds > 86_400) {
			error("用法: ton collector interval <30-86400 秒>");
			return 2;
		}
		const config = loadCollectorConfig(options.agentDir);
		config.intervalSeconds = seconds;
		saveCollectorConfig(options.agentDir, config);
		if (args.includes("--json")) log(JSON.stringify({ intervalSeconds: config.intervalSeconds }));
		else log(`采集间隔已改为 ${config.intervalSeconds} 秒（下一轮生效）`);
		return 0;
	}
	if (cmd === "proxy") {
		const value = (args[1] || "").trim();
		if (value && value !== "clear" && !/^https?:\/\//i.test(value)) {
			error("代理只支持 http:// 或 https:// CONNECT 地址");
			return 2;
		}
		const config = loadCollectorConfig(options.agentDir);
		config.proxy = value === "clear" ? "" : value;
		saveCollectorConfig(options.agentDir, config);
		const payload = { proxy: config.proxy };
		if (args.includes("--json")) log(JSON.stringify(payload));
		else log(config.proxy ? `代理: ${config.proxy}` : "代理已关闭");
		return 0;
	}
	if (cmd === "pause" || cmd === "resume") {
		const source = args[1];
		if (!source || !(SOURCES as readonly string[]).includes(source)) {
			error(`用法: ton collector ${cmd} <${SOURCES.join("|")}>`);
			return 2;
		}
		const config = loadCollectorConfig(options.agentDir);
		const paused = new Set(config.pausedSources);
		if (cmd === "pause") paused.add(source);
		else paused.delete(source);
		config.pausedSources = [...paused];
		saveCollectorConfig(options.agentDir, config);
		const payload = { source, paused: config.pausedSources.includes(source), pausedSources: config.pausedSources };
		if (args.includes("--json")) log(JSON.stringify(payload));
		else log(`${source}: ${payload.paused ? "已暂停" : "已恢复"}`);
		return 0;
	}
	if (cmd === "once") {
		const result = await runCollectorOnce(options.agentDir);
		log(result.note);
		return result.ok ? 0 : 1;
	}
	if (cmd === "logs") {
		const a = new CliArgs(args.slice(1), { lines: "value", json: "flag" });
		const count = a.value("lines") ? Math.max(1, Number(a.value("lines"))) : 200;
		const path = getCollectorLogPath(options.agentDir);
		const text = existsSync(path) ? readFileSync(path, "utf8") : "";
		const lines = text.split(/\r?\n/).filter(Boolean).slice(-count);
		if (a.flag("json")) log(JSON.stringify({ path, lines }));
		else log(lines.join("\n"));
		return 0;
	}
	if (cmd === "run") {
		const controller = new AbortController();
		const stop = () => controller.abort();
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		try {
			const status = await runCollectorDaemon(options.agentDir, { signal: controller.signal });
			log(`collector stopped (runs=${status.runs})`);
			return 0;
		} finally {
			process.removeListener("SIGINT", stop);
			process.removeListener("SIGTERM", stop);
		}
	}
	error(`Unknown collector command: ${cmd}\nUse --help for usage.`);
	return 1;
}
