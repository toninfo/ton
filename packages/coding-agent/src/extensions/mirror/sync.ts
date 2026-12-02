/**
 * 双机归档同步：每个 slot 只有一个写明者；本地只推自己的 slot、拉对方的 slot。
 * 传输用 rsync over SSH（Windows 装 cwRsync/MSYS2；没有 rsync 时明确报错）。
 */

import { exec, execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MirrorConfig } from "./config.ts";
import { getMirrorDir, getMirrorStatusPath } from "./config.ts";

const execFileAsync = promisify(execFile);
const execShellAsync = promisify(exec);
const RSYNC_TIMEOUT_MS = 600_000;

export interface MirrorCommand {
	slot: string;
	direction: "push" | "pull" | "skip";
	args: string[];
	note?: string;
}

export interface MirrorRunResult {
	slot: string;
	direction: "push" | "pull" | "skip";
	ok: boolean;
	error?: string;
}

/** cwRsync 的 Cygwin rsync 不认 `D:\...`（会被当成远程 host:path）。 */
export function toRsyncPath(path: string): string {
	if (process.platform !== "win32") return path;
	if (path.startsWith("/cygdrive/")) return path;
	const match = /^([A-Za-z]):[\\/]*(.*)$/.exec(path);
	if (!match) return path.replaceAll("\\", "/");
	return `/cygdrive/${match[1]!.toLowerCase()}/${match[2]!.replaceAll("\\", "/")}`;
}

function sshCommand(config: MirrorConfig): string {
	const parts = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new"];
	if (config.peer.sshKey) parts.push("-i", toRsyncPath(config.peer.sshKey));
	if (config.peer.port) parts.push("-p", String(config.peer.port));
	return parts.join(" ");
}

function remoteFor(config: MirrorConfig, slot: string): string {
	const prefix = config.peer.user ? `${config.peer.user}@` : "";
	const root = config.peer.remoteArchiveRoot.replace(/\/+$/, "");
	return `${prefix}${config.peer.host}:${root}/${slot}/`;
}

/** 生成同步计划；`both` 暂不支持，直接 skip 并注明。 */
export function planMirrorSync(config: MirrorConfig, localRoot: string): MirrorCommand[] {
	if (!config.peer.host || !config.peer.remoteArchiveRoot) return [];
	const excludes = config.sync.exclude.flatMap((pattern) => ["--exclude", pattern]);
	const ssh = ["-e", sshCommand(config)];
	const commands: MirrorCommand[] = [];
	for (const [slot, owner] of Object.entries(config.slots)) {
		const local = `${toRsyncPath(join(localRoot, slot)).replace(/\/+$/, "")}/`;
		const remote = remoteFor(config, slot);
		if (owner === config.role) {
			commands.push({
				slot,
				direction: "push",
				args: ["-a", "--delete", ...excludes, ...ssh, local, remote],
			});
		} else if (owner === "both") {
			commands.push({ slot, direction: "skip", args: [], note: "slot=both 暂不支持双向合并" });
		} else {
			commands.push({
				slot,
				direction: "pull",
				args: ["-a", "--delete", ...excludes, ...ssh, remote, local],
			});
		}
	}
	return commands;
}

export interface MirrorRunOptions {
	/** 测试注入：默认 rsync */
	run?: (args: string[]) => Promise<void>;
}

export async function runMirrorSync(
	agentDir: string,
	localRoot: string,
	config: MirrorConfig,
	options: MirrorRunOptions = {},
): Promise<{ ok: boolean; results: MirrorRunResult[] }> {
	const run =
		options.run ??
		(async (args: string[]) => {
			const rsync = config.sync.rsync?.trim() || "rsync";
			if (process.platform === "win32") {
				// cwRsync 的 Cygwin rsync 直接收 Node 的 argv 时会误判路径；走 cmd 与 .bat 等价。
				const quoted = args.map((arg) => `"${arg.replaceAll('"', '\\"')}"`).join(" ");
				await execShellAsync(`"${rsync}" ${quoted}`, { timeout: RSYNC_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
				return;
			}
			await execFileAsync(rsync, args, { timeout: RSYNC_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
		});
	const plan = planMirrorSync(config, localRoot);
	const results: MirrorRunResult[] = [];
	for (const command of plan) {
		if (command.direction === "skip") {
			results.push({ slot: command.slot, direction: "skip", ok: true, error: command.note });
			continue;
		}
		try {
			await run(command.args);
			results.push({ slot: command.slot, direction: command.direction, ok: true });
		} catch (error) {
			const detail =
				typeof error === "object" && error && "stderr" in error
					? String((error as { stderr?: string }).stderr || "")
					: "";
			const message = detail.trim() || (error instanceof Error ? error.message : String(error));
			results.push({ slot: command.slot, direction: command.direction, ok: false, error: message.slice(0, 800) });
		}
	}
	const ok = results.every((result) => result.ok);
	mkdirSync(getMirrorDir(agentDir), { recursive: true });
	writeFileSync(
		getMirrorStatusPath(agentDir),
		`${JSON.stringify({ at: new Date().toISOString(), ok, results }, null, 2)}\n`,
		"utf8",
	);
	return { ok, results };
}
