/**
 * `ton memory` / `ton task`：读写记忆与任务（markdown 真源 + 可选 GitHub 同步）。
 */

import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME } from "../../config.ts";
import { CliArgs } from "../cli.ts";
import { createMemoryService } from "./service.ts";
import type { MemoryItem } from "./types.ts";

const MEMORY_HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} memory status [--json]
  ${APP_NAME} memory add --title <text> [--body <text>] [--kind note|todo|commitment|decision|status]
      [--due <date>] [--needs-action|--no-needs-action] [--peer <name>] [--session <id>]
      [--tags a --tags b] [--links url] [--idem <key>]
  ${APP_NAME} memory list [--status all|active|open|doing|done|cancelled] [--kind <kind>]
      [--limit N] [--offset N] [--order asc|desc] [--json]
  ${APP_NAME} memory show <id> [--json]
  ${APP_NAME} memory close <id> [--status done|cancelled] [--outcome <text>]
  ${APP_NAME} memory sync

Memory: markdown files under a local dir or a configured GitHub repo.
Config: ~/${CONFIG_DIR_NAME}/agent/memory/config.json (repo + sync; token via env/600 file)`;

const TASK_HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} task add --title <text> [--due <date>] [--priority P0|P1|P2|P3]
      [--direction i_owe|owes_me] [--peer <name>] [--tags a] [--links url]
      [--remind-before-hours N] [--remind-every-hours N] [--idem <key>] [--body <text>]
  ${APP_NAME} task list [--status active|all|open|doing|done|cancelled] [--due-before <date>]
      [--due-after <date>] [--tag <tag>] [--peer <name>] [--direction <d>]
      [--sort due|updated|priority] [--limit N] [--offset N] [--json]
  ${APP_NAME} task get <id> [--json]
  ${APP_NAME} task update <id> [--title <t>] [--due <d>] [--priority <p>] [--direction <d>]
      [--peer <n>] [--tags ...] [--links ...] [--remind-before-hours N] [--remind-every-hours N]
      [--append-note <text>] [--status <s>]
  ${APP_NAME} task done <id> [--outcome <text>]`;

const HELP_HINT = chalk.dim("Use --help for usage.");

export interface MemoryCommandOptions {
	cwd: string;
	agentDir: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
}

function detail(item: MemoryItem): string {
	const bits = [
		`${item.id} [${item.status}] ${item.title}`,
		item.due ? `due=${item.due}` : "",
		item.priority ? `priority=${item.priority}` : "",
		item.direction ? `direction=${item.direction}` : "",
		item.path,
	].filter(Boolean);
	return bits.join("  ");
}

function printItem(log: (line: string) => void, item: MemoryItem, json: boolean): void {
	log(json ? JSON.stringify(item) : detail(item));
}

export async function runMemoryCommand(args: string[], options: MemoryCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [cmd, ...rest] = args;
	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		log(MEMORY_HELP);
		return 0;
	}
	const service = createMemoryService(options.agentDir);
	try {
		switch (cmd) {
			case "status": {
				await service.prepare();
				const items = await service.list({ status: "all", limit: 100000 });
				const counts = new Map<string, number>();
				for (const item of items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
				const payload = {
					mode: service.mode,
					root: service.root,
					syncError: service.syncError ?? null,
					counts: Object.fromEntries(counts),
				};
				if (rest.includes("--json")) log(JSON.stringify(payload));
				else {
					log(`mode=${payload.mode}  root=${payload.root}`);
					log(`counts: ${JSON.stringify(payload.counts)}`);
					if (payload.syncError) log(`sync: ${payload.syncError}`);
				}
				return 0;
			}
			case "add": {
				const a = new CliArgs(rest, {
					title: "value",
					body: "value",
					kind: "value",
					due: "value",
					"needs-action": "flag",
					"no-needs-action": "flag",
					peer: "value",
					session: "value",
					tags: "multi",
					links: "multi",
					idem: "value",
					json: "flag",
				});
				const title = a.value("title") ?? a.positionals[0];
				if (!title) {
					error(`Missing --title.\n${HELP_HINT}`);
					return 1;
				}
				const item = await service.write({
					title,
					body: a.value("body"),
					kind: a.value("kind") as MemoryItem["kind"] | undefined,
					due: a.value("due"),
					needsAction: a.flag("needs-action") ? true : a.flag("no-needs-action") ? false : undefined,
					peer: a.value("peer"),
					session: a.value("session"),
					tags: a.valuesOf("tags"),
					links: a.valuesOf("links"),
					idempotencyKey: a.value("idem"),
				});
				printItem(log, item, a.flag("json"));
				if (service.syncError) error(`sync warning: ${service.syncError}`);
				return 0;
			}
			case "list": {
				const a = new CliArgs(rest, {
					status: "value",
					kind: "value",
					limit: "value",
					offset: "value",
					order: "value",
					json: "flag",
				});
				const items = await service.list({
					status: (a.value("status") as never) ?? "all",
					kind: a.value("kind") as never,
					limit: a.value("limit") ? Number(a.value("limit")) : undefined,
					offset: a.value("offset") ? Number(a.value("offset")) : undefined,
					order: a.value("order") as "asc" | "desc" | undefined,
				});
				if (a.flag("json")) {
					log(JSON.stringify(items));
				} else if (items.length === 0) log("(no memories)");
				else for (const item of items) log(detail(item));
				return 0;
			}
			case "show": {
				const id = new CliArgs(rest, { json: "flag" }).positionals[0];
				if (!id) {
					error(`Missing id.\n${HELP_HINT}`);
					return 1;
				}
				const item = await service.get(id);
				if (!item) {
					error(`Unknown memory: ${id}`);
					return 1;
				}
				if (rest.includes("--json")) log(JSON.stringify(item));
				else {
					log(detail(item));
					if (item.body.trim()) log(`\n${item.body}`);
				}
				return 0;
			}
			case "close": {
				const a = new CliArgs(rest, { status: "value", outcome: "value", json: "flag" });
				const id = a.positionals[0];
				if (!id) {
					error(`Missing id.\n${HELP_HINT}`);
					return 1;
				}
				const status = a.value("status") === "cancelled" ? "cancelled" : "done";
				const item = await service.close(id, status, a.value("outcome"));
				if (!item) {
					error(`Unknown memory: ${id}`);
					return 1;
				}
				printItem(log, item, a.flag("json"));
				return 0;
			}
			case "sync": {
				await service.prepare();
				const mode = service.mode;
				if (mode === "local") log(`local mode: ${service.root}`);
				else log(`git sync ok: ${service.root}${service.syncError ? ` (warning: ${service.syncError})` : ""}`);
				return 0;
			}
			default:
				error(`Unknown memory command: ${cmd}\n${HELP_HINT}`);
				return 1;
		}
	} catch (error_) {
		error(error_ instanceof Error ? error_.message : String(error_));
		return 1;
	}
}

export async function runTaskCommand(args: string[], options: MemoryCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [cmd, ...rest] = args;
	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		log(TASK_HELP);
		return 0;
	}
	const service = createMemoryService(options.agentDir);
	try {
		switch (cmd) {
			case "add": {
				const a = new CliArgs(rest, {
					title: "value",
					body: "value",
					due: "value",
					priority: "value",
					direction: "value",
					peer: "value",
					tags: "multi",
					links: "multi",
					idem: "value",
					"remind-before-hours": "value",
					"remind-every-hours": "value",
					json: "flag",
				});
				const title = a.value("title") ?? a.positionals[0];
				if (!title) {
					error(`Missing --title.\n${HELP_HINT}`);
					return 1;
				}
				const result = await service.addTask({
					title,
					body: a.value("body"),
					due: a.value("due"),
					priority: a.value("priority") as never,
					direction: a.value("direction") as never,
					peer: a.value("peer"),
					tags: a.valuesOf("tags"),
					links: a.valuesOf("links"),
					idempotencyKey: a.value("idem"),
					remindBeforeHours: a.value("remind-before-hours") ? Number(a.value("remind-before-hours")) : undefined,
					remindEveryHours: a.value("remind-every-hours") ? Number(a.value("remind-every-hours")) : undefined,
				});
				if (a.flag("json")) log(JSON.stringify(result));
				else
					log(
						`${result.deduped ? "exists" : "added"} ${result.item.id} [${result.item.status}] ${result.item.title}${result.item.due ? ` due=${result.item.due}` : ""}`,
					);
				if (service.syncError) error(`sync warning: ${service.syncError}`);
				return 0;
			}
			case "list": {
				const a = new CliArgs(rest, {
					status: "value",
					"due-before": "value",
					"due-after": "value",
					tag: "value",
					peer: "value",
					direction: "value",
					sort: "value",
					limit: "value",
					offset: "value",
					json: "flag",
				});
				const items = await service.listTasks({
					status: (a.value("status") as never) ?? "active",
					dueBefore: a.value("due-before"),
					dueAfter: a.value("due-after"),
					tag: a.value("tag"),
					peer: a.value("peer"),
					direction: a.value("direction") as never,
					sort: a.value("sort") as never,
					limit: a.value("limit") ? Number(a.value("limit")) : undefined,
					offset: a.value("offset") ? Number(a.value("offset")) : undefined,
				});
				if (a.flag("json")) log(JSON.stringify(items));
				else if (items.length === 0) log("(no tasks)");
				else for (const item of items) log(detail(item));
				return 0;
			}
			case "get": {
				const id = new CliArgs(rest, { json: "flag" }).positionals[0];
				if (!id) {
					error(`Missing id.\n${HELP_HINT}`);
					return 1;
				}
				const item = await service.get(id);
				if (!item) {
					error(`Unknown task: ${id}`);
					return 1;
				}
				if (rest.includes("--json")) log(JSON.stringify(item));
				else {
					log(detail(item));
					if (item.body.trim()) log(`\n${item.body}`);
				}
				return 0;
			}
			case "update": {
				const a = new CliArgs(rest, {
					title: "value",
					due: "value",
					priority: "value",
					direction: "value",
					peer: "value",
					tags: "multi",
					links: "multi",
					"remind-before-hours": "value",
					"remind-every-hours": "value",
					"append-note": "value",
					status: "value",
					json: "flag",
				});
				const id = a.positionals[0];
				if (!id) {
					error(`Missing id.\n${HELP_HINT}`);
					return 1;
				}
				const item = await service.updateTask(id, {
					title: a.value("title"),
					due: a.value("due"),
					priority: a.has("priority") ? (a.value("priority") as never) : undefined,
					direction: a.has("direction") ? (a.value("direction") as never) : undefined,
					peer: a.has("peer") ? (a.value("peer") ?? "") : undefined,
					tags: a.has("tags") ? a.valuesOf("tags") : undefined,
					links: a.has("links") ? a.valuesOf("links") : undefined,
					remindBeforeHours: a.has("remind-before-hours") ? Number(a.value("remind-before-hours")) : undefined,
					remindEveryHours: a.has("remind-every-hours") ? Number(a.value("remind-every-hours")) : undefined,
					appendNote: a.value("append-note"),
					status: a.value("status") as never,
				});
				if (!item) {
					error(`Unknown task: ${id}`);
					return 1;
				}
				printItem(log, item, a.flag("json"));
				return 0;
			}
			case "done": {
				const a = new CliArgs(rest, { outcome: "value", json: "flag" });
				const id = a.positionals[0];
				if (!id) {
					error(`Missing id.\n${HELP_HINT}`);
					return 1;
				}
				const item = await service.doneTask(id, a.value("outcome"));
				if (!item) {
					error(`Unknown task: ${id}`);
					return 1;
				}
				printItem(log, item, a.flag("json"));
				return 0;
			}
			default:
				error(`Unknown task command: ${cmd}\n${HELP_HINT}`);
				return 1;
		}
	} catch (error_) {
		error(error_ instanceof Error ? error_.message : String(error_));
		return 1;
	}
}
