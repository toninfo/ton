/**
 * 双机归档同步：每个 slot 只有一个写明者；本地只推自己的 slot、拉对方的 slot。
 * 传输用 rsync over SSH（Windows 装 cwRsync/MSYS2；没有 rsync 时明确报错）。
 */

import { exec, execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { stripGuardEnv } from "../../core/guard-env.ts";
import type { FleetLeases } from "../fleet/leases.ts";
import { ensureArchiveLayout } from "../kb/archive/layout.ts";
import { getMirrorDir, getMirrorStatusPath, loadMirrorConfig, type MirrorConfig } from "./config.ts";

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

/** cwRsync 调用的是 Windows OpenSSH，密钥路径要用 `C:/...` 而不是 `/cygdrive/c/...`。 */
function toSshPath(path: string): string {
	return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

/** cwRsync 的 rsync 是 Cygwin 程序，必须配它自带的 Cygwin ssh；混用原生 OpenSSH 在桌面会话里会断管道。 */
function bundledSsh(config: MirrorConfig): string | undefined {
	if (process.platform !== "win32") return undefined;
	const rsync = config.sync.rsync?.trim();
	if (!rsync) return undefined;
	const candidate = join(dirname(rsync), "ssh.exe");
	return existsSync(candidate) ? candidate : undefined;
}

function sshCommand(config: MirrorConfig): string {
	const bundled = bundledSsh(config);
	let binary = (process.env.TON_SSH ?? bundled) ? toRsyncPath(bundled ?? "") : "ssh";
	if (process.env.TON_SSH) binary = process.env.TON_SSH;
	const cygwin = Boolean(bundled && !process.env.TON_SSH);
	if (!bundled && process.platform === "win32") {
		binary = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe").replaceAll("\\", "/");
	}
	const parts = [binary, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new"];
	if (config.peer.sshKey) parts.push("-i", cygwin ? toRsyncPath(config.peer.sshKey) : toSshPath(config.peer.sshKey));
	if (config.peer.port) parts.push("-p", String(config.peer.port));
	return parts.join(" ");
}

function rsyncEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	// rsync spawns `ssh` by name from PATH; strip external-agent guard shims so a polluted
	// daemon environment cannot block archive sync with a CIFS guard false positive.
	const clean = stripGuardEnv(base);
	if (process.platform !== "win32") return clean;
	// Cygwin ssh 用 HOME 找 known_hosts；桌面会话里没有 HOME。
	const home = clean.HOME ?? clean.USERPROFILE;
	return home ? { ...clean, HOME: toRsyncPath(home) } : clean;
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

/**
 * 按来源租约决定方向：只有主动同步的一端（漫游节点）传输。
 * 自己拥有的 slot 推送，对方拥有的拉取；固定锚点只等对方来拉/推，避免两端同时写同一目录。
 */
export function planFleetSync(
	config: MirrorConfig,
	localRoot: string,
	leases: FleetLeases,
	localNode: string,
): MirrorCommand[] {
	if (!config.peer.host || !config.peer.remoteArchiveRoot) return [];
	const excludes = config.sync.exclude.flatMap((pattern) => ["--exclude", pattern]);
	const ssh = ["-e", sshCommand(config)];
	const commands: MirrorCommand[] = [];
	for (const slot of Object.keys(config.slots)) {
		const lease = leases.sources[slot];
		if (!lease) continue;
		if (!config.sync.initiator) {
			commands.push({ slot, direction: "skip", args: [], note: "本节点不主动同步，由对端发起" });
			continue;
		}
		const local = `${toRsyncPath(join(localRoot, slot)).replace(/\/+$/, "")}/`;
		if (lease.node === localNode) {
			commands.push({
				slot,
				direction: "push",
				args: ["-a", "--delete", ...excludes, ...ssh, local, remoteFor(config, slot)],
			});
		} else {
			commands.push({
				slot,
				direction: "pull",
				args: ["-a", "--delete", ...excludes, ...ssh, remoteFor(config, slot), local],
			});
		}
	}
	return commands;
}

/** 来源 owner 切换前，从对端拉一次该 slot（best effort）。 */
export async function pullSlotFromPeer(agentDir: string, slot: string): Promise<{ ok: boolean; error?: string }> {
	const config = loadMirrorConfig(agentDir);
	if (!config.peer.host || !config.peer.remoteArchiveRoot) return { ok: false, error: "peer 未配置" };
	const layout = ensureArchiveLayout(agentDir);
	const excludes = config.sync.exclude.flatMap((pattern) => ["--exclude", pattern]);
	const local = `${toRsyncPath(join(layout.root, slot)).replace(/\/+$/, "")}/`;
	const args = ["-a", "--delete", ...excludes, "-e", sshCommand(config), remoteFor(config, slot), local];
	const rsync = config.sync.rsync?.trim() || "rsync";
	try {
		if (process.platform === "win32") {
			const quoted = args.map((arg) => `"${arg.replaceAll('"', '\\"')}"`).join(" ");
			await execShellAsync(`"${rsync}" ${quoted}`, {
				timeout: RSYNC_TIMEOUT_MS,
				maxBuffer: 16 * 1024 * 1024,
				env: rsyncEnv(),
			});
		} else {
			await execFileAsync(rsync, args, {
				timeout: RSYNC_TIMEOUT_MS,
				maxBuffer: 16 * 1024 * 1024,
				env: rsyncEnv(),
			});
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export interface MirrorRunOptions {
	/** 测试注入：默认 rsync */
	run?: (args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
	/** 有租约时按 owner 决定同步方向 */
	leases?: FleetLeases;
	localNode?: string;
	/** 测试注入：子进程环境，默认 process.env 去掉 Agent guard 注入 */
	env?: NodeJS.ProcessEnv;
}

export async function runMirrorSync(
	agentDir: string,
	localRoot: string,
	config: MirrorConfig,
	options: MirrorRunOptions = {},
): Promise<{ ok: boolean; results: MirrorRunResult[] }> {
	const childEnv = rsyncEnv(options.env ?? process.env);
	const run =
		options.run ??
		(async (args: string[]) => {
			const rsync = config.sync.rsync?.trim() || "rsync";
			if (process.platform === "win32") {
				// cwRsync 的 Cygwin rsync 直接收 Node 的 argv 时会误判路径；走 cmd 与 .bat 等价。
				const quoted = args.map((arg) => `"${arg.replaceAll('"', '\\"')}"`).join(" ");
				await execShellAsync(`"${rsync}" ${quoted}`, {
					timeout: RSYNC_TIMEOUT_MS,
					maxBuffer: 16 * 1024 * 1024,
					env: childEnv,
				});
				return;
			}
			await execFileAsync(rsync, args, {
				timeout: RSYNC_TIMEOUT_MS,
				maxBuffer: 16 * 1024 * 1024,
				env: childEnv,
			});
		});
	const plan =
		options.leases && options.localNode
			? planFleetSync(config, localRoot, options.leases, options.localNode)
			: planMirrorSync(config, localRoot);
	const results: MirrorRunResult[] = [];
	for (const command of plan) {
		if (command.direction === "skip") {
			results.push({ slot: command.slot, direction: "skip", ok: true, error: command.note });
			continue;
		}
		try {
			await run(command.args, childEnv);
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
