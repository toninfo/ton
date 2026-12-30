/**
 * `ton mirror`：双机归档同步的状态与手动同步。
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME } from "../../config.ts";
import { stripGuardEnv } from "../../core/guard-env.ts";
import { CliArgs } from "../cli.ts";
import { nodeId, readLeases } from "../fleet/leases.ts";
import { ensureArchiveLayout } from "../kb/archive/layout.ts";
import { getMirrorStatusPath, loadMirrorConfig, saveMirrorConfig } from "./config.ts";
import { loadLease } from "./lease.ts";
import { applyProfile, buildProfile, initMirrorConfig } from "./profile.ts";
import { resolveTickRole } from "./role.ts";
import { pullSlotFromPeer, runMirrorSync } from "./sync.ts";

const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} mirror init [--role host|mirror]
  ${APP_NAME} mirror pair [--peer <user@host>] [--remote-bin ton]
  ${APP_NAME} mirror apply-profile        (stdin JSON; called by pair)
  ${APP_NAME} mirror status [--json]
  ${APP_NAME} mirror sync [--json]
  ${APP_NAME} mirror pull <slot> [--json]
  ${APP_NAME} mirror config [--json]
  ${APP_NAME} mirror config set --peer-host <host> [--peer-user <user>] [--peer-port <port>]
      [--peer-key <path>] [--remote-root <path>] [--initiator true|false] [--rsync <path>] [--json]

Two-machine archive sync: each slot has one writer; rsync over SSH.
Config: ~/${CONFIG_DIR_NAME}/agent/mirror/config.json (role/slots/peer/sync)`;

export interface MirrorCommandOptions {
	agentDir: string;
	cwd: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
}

function readStatus(agentDir: string): unknown {
	const path = getMirrorStatusPath(agentDir);
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch {
		return null;
	}
}

export async function runMirrorCommand(args: string[], options: MirrorCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [cmd] = args;
	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		log(HELP);
		return 0;
	}
	const config = loadMirrorConfig(options.agentDir);
	if (cmd === "status") {
		const a = new CliArgs(args.slice(1), { json: "flag" });
		const status = readStatus(options.agentDir);
		const lease = loadLease(options.agentDir);
		const decision = await resolveTickRole({ agentDir: options.agentDir, now: Date.now() });
		const current = { role: decision.role, primary: decision.primary, note: decision.note };
		const fleetLeases = readLeases(options.agentDir);
		const layout = ensureArchiveLayout(options.agentDir);
		if (a.flag("json")) {
			log(
				JSON.stringify({
					node: nodeId(),
					localRoot: layout.root,
					config,
					lease: lease ?? null,
					current,
					leases: {
						tick: fleetLeases.tick ?? null,
						sources: fleetLeases.sources,
					},
					last: status,
				}),
			);
		} else {
			log(`current: ${decision.role} (${decision.note})`);
			if (lease)
				log(`lease: ${lease.holder} epoch=${lease.epoch} expires=${new Date(lease.expiresAt).toISOString()}`);
			else log("lease: (none)");
			log(`configured role=${config.role} peer=${config.peer.host || "(未配置)"}`);
			for (const [slot, owner] of Object.entries(config.slots)) log(`  ${slot}: ${owner}`);
			if (status) log(`last: ${JSON.stringify(status).slice(0, 300)}`);
			else log("last: (never synced)");
		}
		return 0;
	}
	if (cmd === "config") {
		const a = new CliArgs(args.slice(1), {
			json: "flag",
			set: "flag",
			"peer-host": "value",
			"peer-user": "value",
			"peer-port": "value",
			"peer-key": "value",
			"remote-root": "value",
			initiator: "value",
			rsync: "value",
		});
		const wantsSet = ["peer-host", "peer-user", "peer-port", "peer-key", "remote-root", "initiator", "rsync"].some(
			(name) => a.has(name),
		);
		let next = config;
		if (wantsSet) {
			next = { ...config, peer: { ...config.peer }, sync: { ...config.sync } };
			if (a.has("peer-host")) next.peer.host = a.value("peer-host")?.trim() ?? "";
			if (a.has("peer-user")) next.peer.user = a.value("peer-user")?.trim() || undefined;
			if (a.has("peer-key")) next.peer.sshKey = a.value("peer-key")?.trim() || undefined;
			if (a.has("remote-root")) next.peer.remoteArchiveRoot = a.value("remote-root")?.trim() ?? "";
			if (a.has("peer-port")) {
				const port = Number(a.value("peer-port"));
				if (!Number.isFinite(port) || port <= 0 || port > 65535) {
					error("--peer-port 必须是 1-65535");
					return 2;
				}
				next.peer.port = Math.floor(port);
			}
			if (a.has("initiator")) {
				next.sync.initiator = ["true", "1", "on", "yes"].includes((a.value("initiator") ?? "").toLowerCase());
			}
			if (a.has("rsync")) next.sync.rsync = a.value("rsync")?.trim() || undefined;
			saveMirrorConfig(options.agentDir, next);
		}
		const layout = ensureArchiveLayout(options.agentDir);
		const payload = { localRoot: layout.root, config: next };
		if (a.flag("json")) log(JSON.stringify(payload));
		else {
			log(`local: ${payload.localRoot}`);
			log(`peer: ${next.peer.user ? `${next.peer.user}@` : ""}${next.peer.host || "(未配置)"}`);
			log(`remote: ${next.peer.remoteArchiveRoot || "(未配置)"}`);
			log(`initiator: ${next.sync.initiator === true}`);
		}
		return 0;
	}
	if (cmd === "pull") {
		const slot = args[1];
		if (!slot) {
			error("用法: ton mirror pull <slot>");
			return 2;
		}
		const result = await pullSlotFromPeer(options.agentDir, slot);
		const payload = { slot, ...result };
		if (args.includes("--json")) log(JSON.stringify(payload));
		else log(`${slot}: ${result.ok ? "已拉取" : `失败：${result.error ?? ""}`}`);
		return result.ok ? 0 : 1;
	}
	if (cmd === "init") {
		const a = new CliArgs(args.slice(1), { role: "value" });
		initMirrorConfig(options.agentDir, a.value("role") === "mirror" ? "mirror" : "host");
		log(`mirror config: ${options.agentDir}`);
		return 0;
	}
	if (cmd === "apply-profile") {
		const chunks: Buffer[] = [];
		for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
		let raw: unknown;
		try {
			raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			error("stdin 不是合法 JSON");
			return 1;
		}
		const result = applyProfile(options.agentDir, raw);
		if (!result.ok) {
			error(result.error ?? "apply-profile 失败");
			return 1;
		}
		log("profile applied");
		return 0;
	}
	if (cmd === "pair") {
		const a = new CliArgs(args.slice(1), { peer: "value", "remote-bin": "value" });
		const peer = a.value("peer") ?? (config.peer.user ? `${config.peer.user}@${config.peer.host}` : config.peer.host);
		if (!peer) {
			error("缺少 --peer <user@host> 或 peer.host");
			return 1;
		}
		const remoteBin = a.value("remote-bin") ?? "ton";
		const profile = JSON.stringify(buildProfile(config));
		try {
			await new Promise<void>((resolve, reject) => {
				const child = spawn("ssh", [peer, remoteBin, "mirror", "apply-profile"], {
					stdio: ["pipe", "ignore", "pipe"],
					env: stripGuardEnv(process.env),
				});
				let stderr = "";
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
				});
				child.on("error", reject);
				child.on("close", (code) => {
					if (code === 0) resolve();
					else reject(new Error(stderr.trim() || `ssh exit ${code}`));
				});
				child.stdin.end(profile);
			});
		} catch (error_) {
			error(`下发失败：${error_ instanceof Error ? error_.message : String(error_)}`);
			return 1;
		}
		log(`profile pushed to ${peer}`);
		return 0;
	}
	if (cmd === "sync") {
		const a = new CliArgs(args.slice(1), { json: "flag" });
		if (!config.peer.host || !config.peer.remoteArchiveRoot) {
			error("mirror 未配置 peer.host / peer.remoteArchiveRoot");
			return 1;
		}
		const layout = ensureArchiveLayout(options.agentDir);
		const result = await runMirrorSync(options.agentDir, layout.root, config, {
			leases: readLeases(options.agentDir),
			localNode: nodeId(),
		});
		if (a.flag("json")) log(JSON.stringify(result));
		else {
			log(`mirror sync ${result.ok ? "ok" : "failed"} (${result.results.length} slots)`);
			for (const item of result.results) {
				log(`  ${item.slot} ${item.direction} ${item.ok ? "ok" : `failed: ${item.error ?? ""}`}`);
			}
		}
		return result.ok ? 0 : 1;
	}
	error(`Unknown mirror command: ${cmd}\nUse --help for usage.`);
	return 1;
}
