/** `ton watch`: generic log sentinel. `scan` reads new log bytes and dispatches one detached fix;
 * `fix` is the detached worker; `status` shows recent attempts. */

import chalk from "chalk";
import { APP_NAME } from "../../config.ts";
import { loadSettings } from "../assistant/settings.ts";
import { fixWatch } from "./fix.ts";
import { scanLogs } from "./scan.ts";
import { expandWatchPath, loadWatchState } from "./state.ts";

const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} watch scan [--force] [--json]       扫描新增日志并派发一次自愈
  ${APP_NAME} watch status [--json]               最近的自愈记录
  ${APP_NAME} watch fix --signature <sig> --excerpt <path> [--json]   (内部)`;

interface Options {
	agentDir: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
	now?: Date;
}

class Args {
	readonly flags = new Set<string>();
	readonly values = new Map<string, string>();
	constructor(args: readonly string[]) {
		for (let index = 0; index < args.length; index += 1) {
			const arg = args[index] ?? "";
			if (!arg.startsWith("--")) continue;
			const eq = arg.indexOf("=");
			const key = arg.slice(2, eq === -1 ? undefined : eq);
			if (["json", "force", "help"].includes(key)) {
				this.flags.add(key);
				continue;
			}
			const value = eq === -1 ? args[++index] : arg.slice(eq + 1);
			if (value !== undefined) this.values.set(key, value);
		}
	}
}

export async function runWatchCommand(args: readonly string[], options: Options): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [command, ...rest] = args;
	if (!command || command === "help" || command === "--help") {
		log(HELP);
		return 0;
	}
	const parsed = new Args(rest);
	const json = parsed.flags.has("json");
	try {
		if (command === "scan") {
			const settings = loadSettings(options.agentDir).settings;
			const result = scanLogs(options.agentDir, settings, options.now ?? new Date(), parsed.flags.has("force"));
			log(json ? JSON.stringify({ schema: 1, ...result }) : JSON.stringify(result, null, 2));
			return 0;
		}
		if (command === "fix") {
			const signature = parsed.values.get("signature");
			const excerpt = parsed.values.get("excerpt");
			if (!signature || !excerpt) throw new Error("fix requires --signature and --excerpt");
			const result = await fixWatch(options.agentDir, signature, excerpt);
			log(
				json
					? JSON.stringify({ schema: 1, ...result })
					: `${result.status}${result.summary ? ` · ${result.summary}` : ""}`,
			);
			return result.status === "failed" ? 1 : 0;
		}
		if (command === "status") {
			const settings = loadSettings(options.agentDir).settings;
			const state = loadWatchState(options.agentDir);
			const info = {
				schema: 1,
				enabled: settings.logWatch.enabled,
				paths: settings.logWatch.paths.map(expandWatchPath),
				last_scan: state.lastScan,
				recent: state.runs.slice(-20),
			};
			if (json) log(JSON.stringify(info));
			else {
				log(`日志自愈 ${info.enabled ? "开" : "关"} · 上次扫描 ${info.last_scan ?? "-"}`);
				for (const path of info.paths) log(`  ${path}`);
				for (const run of info.recent) log(`  ${run.at} ${run.action} ${run.signature} ${run.detail}`);
			}
			return 0;
		}
		throw new Error(`unknown watch command: ${command}`);
	} catch (caught) {
		const message = caught instanceof Error ? caught.message : String(caught);
		if (json) log(JSON.stringify({ schema: 1, error: message }));
		error(chalk.red(`Error: ${message}`));
		return 1;
	}
}
