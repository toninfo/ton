/**
 * `ton collector`：采集 daemon 的启停与状态。桌面 supervisor 用同一 CLI 的 JSON 输出。
 */

import { existsSync, readFileSync } from "node:fs";
import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME } from "../../config.ts";
import { CliArgs } from "../cli.ts";
import { getCollectorLogPath } from "./paths.ts";
import { readCollectorStatus, runCollectorDaemon, runCollectorOnce } from "./service.ts";

const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} collector run        Run the collector daemon in the foreground
  ${APP_NAME} collector once       Run one collection round and exit
  ${APP_NAME} collector status [--json]
  ${APP_NAME} collector logs [--lines N] [--json]

Collectors write into the archive root (kb/collectors.json); OCR uses kb/ocr.json.
Config: ~/${CONFIG_DIR_NAME}/agent/collector/config.json`;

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
		if (a.flag("json")) log(JSON.stringify(status));
		else {
			log(`collector pid=${status.pid} runs=${status.runs} lastOk=${status.lastOk} updated=${status.updatedAt}`);
			log(`  ${status.lastNote}`);
			if (status.lastError) log(`  error: ${status.lastError}`);
		}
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
