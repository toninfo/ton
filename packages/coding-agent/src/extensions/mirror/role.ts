/**
 * 单活判定：assistant tick 只允许 primary 跑。
 *
 * - 未配置 mirror（没有 config.json）→ 单机模式，始终 primary。
 * - host 优先；仅在本地租约仍由 mirror 持有且 peer 不可达时让位。
 * - mirror 只有在 host 连续不可达超过宽限期、且 host 租约过期后才接管。
 * - 接管/续约写本地 lease.json；peer 探活失败的时间记在 role-state.json（本机状态，不同步）。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getMirrorConfigPath, getMirrorDir, loadMirrorConfig, type MirrorConfig } from "./config.ts";
import { decideRole, isLeaseValid, type Lease, loadLease, saveLease } from "./lease.ts";

export interface PeerProbeTarget {
	host: string;
	user?: string;
	port?: number;
	sshKey?: string;
}

export type PeerProbe = (target: PeerProbeTarget) => Promise<boolean>;

export interface RoleState {
	/** 首次观察到 peer 不可达的时间（毫秒）；可达时删除。 */
	peerDownSince?: number;
}

export interface TickRoleDecision {
	/** 是否存在 mirror/config.json。false = 单机模式。 */
	configured: boolean;
	role: "primary" | "standby";
	primary: boolean;
	note: string;
	lease?: Lease;
}

export interface TickRoleOptions {
	agentDir: string;
	now: number;
	/** 测试注入；生产走 SSH。 */
	probe?: PeerProbe;
}

const PROBE_TIMEOUT_MS = 5_000;

export function getRoleStatePath(agentDir: string): string {
	return join(getMirrorDir(agentDir), "role-state.json");
}

export function loadRoleState(agentDir: string): RoleState {
	const path = getRoleStatePath(agentDir);
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!raw || typeof raw !== "object") return {};
		const record = raw as Record<string, unknown>;
		return typeof record.peerDownSince === "number" ? { peerDownSince: record.peerDownSince } : {};
	} catch {
		return {};
	}
}

export function saveRoleState(agentDir: string, state: RoleState): void {
	mkdirSync(getMirrorDir(agentDir), { recursive: true });
	const path = getRoleStatePath(agentDir);
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

function peerAddress(target: PeerProbeTarget): string {
	return target.user ? `${target.user}@${target.host}` : target.host;
}

/** `ssh -o BatchMode=yes -o ConnectTimeout=3 <user@host> true`；任何失败都算不可达。 */
export function probePeerSsh(target: PeerProbeTarget): Promise<boolean> {
	return new Promise((resolve) => {
		const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3"];
		if (target.port) args.push("-p", String(target.port));
		if (target.sshKey) args.push("-i", target.sshKey);
		args.push(peerAddress(target), "true");
		let settled = false;
		const finish = (reachable: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(reachable);
		};
		const child = spawn("ssh", args, { stdio: ["ignore", "ignore", "ignore"] });
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(false);
		}, PROBE_TIMEOUT_MS);
		child.on("error", () => finish(false));
		child.on("close", (code) => finish(code === 0));
	});
}

function failoverOf(config: MirrorConfig): MirrorConfig["failover"] {
	return config.failover;
}

/**
 * 必须在任何 tick 工作之前调用：standby 直接跳过（连探测源都不跑）。
 */
export async function resolveTickRole(options: TickRoleOptions): Promise<TickRoleDecision> {
	if (!existsSync(getMirrorConfigPath(options.agentDir))) {
		return { configured: false, role: "primary", primary: true, note: "unpaired (single machine)" };
	}
	const config = loadMirrorConfig(options.agentDir);
	const failover = failoverOf(config);
	const ttlMs = failover.ttlSeconds * 1000;
	const downAfterMs = failover.downAfterSeconds * 1000;
	const lease = loadLease(options.agentDir);

	if (config.role === "mirror" && !config.peer.host) {
		return {
			configured: true,
			role: "standby",
			primary: false,
			note: "mirror peer 未配置（先 ton mirror pair / 设置 mirror.peer.host）",
			lease,
		};
	}

	const probe = options.probe ?? probePeerSsh;
	const needsProbe = config.role === "mirror" || (isLeaseValid(lease, options.now) && lease?.holder === "mirror");
	let peerReachable = true;
	if (needsProbe) peerReachable = await probe(config.peer);

	const state = loadRoleState(options.agentDir);
	let peerDownSince = state.peerDownSince;
	if (needsProbe) {
		if (peerReachable) {
			if (peerDownSince !== undefined) {
				peerDownSince = undefined;
				saveRoleState(options.agentDir, {});
			}
		} else if (peerDownSince === undefined) {
			peerDownSince = options.now;
			saveRoleState(options.agentDir, { peerDownSince });
		}
	}

	// autoFailback=false：mirror 接管后即使 host 回来也不交还。
	if (
		config.role === "mirror" &&
		peerReachable &&
		!failover.autoFailback &&
		isLeaseValid(lease, options.now) &&
		lease?.holder === "mirror"
	) {
		return { configured: true, role: "primary", primary: true, note: "autoFailback off，mirror 保持 primary", lease };
	}

	const decision = decideRole({
		localRole: config.role,
		peerReachable,
		peerDownSince,
		lease,
		now: options.now,
		downAfterMs,
		ttlMs,
	});
	if (decision.role === "primary" && decision.lease) {
		saveLease(options.agentDir, decision.lease);
	}
	return {
		configured: true,
		role: decision.role,
		primary: decision.role === "primary",
		note: decision.note,
		lease: decision.lease,
	};
}
