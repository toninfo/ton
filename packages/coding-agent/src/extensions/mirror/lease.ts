/**
 * 双机单活租约：host 优先；mirror 在 host 连续不可达超过宽限期且租约过期后接管。
 * 接管 epoch+1 做 fencing；host 回来后在下一个周期夺回。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getMirrorDir, type MirrorRole } from "./config.ts";

export interface Lease {
	holder: MirrorRole;
	epoch: number;
	expiresAt: number;
}

export function getLeasePath(agentDir: string): string {
	return join(getMirrorDir(agentDir), "lease.json");
}

export function loadLease(agentDir: string): Lease | undefined {
	const path = getLeasePath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!raw || typeof raw !== "object") return undefined;
		const record = raw as Record<string, unknown>;
		if (record.holder !== "host" && record.holder !== "mirror") return undefined;
		if (typeof record.epoch !== "number" || typeof record.expiresAt !== "number") return undefined;
		return { holder: record.holder, epoch: record.epoch, expiresAt: record.expiresAt };
	} catch {
		return undefined;
	}
}

export function saveLease(agentDir: string, lease: Lease): void {
	mkdirSync(getMirrorDir(agentDir), { recursive: true });
	const path = getLeasePath(agentDir);
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(lease, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

export function isLeaseValid(lease: Lease | undefined, now: number): boolean {
	return Boolean(lease && lease.expiresAt > now);
}

/** 同一 holder 在租约仍有效时只是续期（epoch 不变）；换人或上一租约已过期才加 epoch。 */
export function acquireLease(current: Lease | undefined, holder: MirrorRole, now: number, ttlMs: number): Lease {
	const renew = current?.holder === holder && current.expiresAt > now;
	return { holder, epoch: renew ? current.epoch : (current?.epoch ?? 0) + 1, expiresAt: now + ttlMs };
}

export interface RoleDecisionInput {
	localRole: MirrorRole;
	peerReachable: boolean;
	/** 首次观察到 peer 不可达的时间；可达时应重置为 undefined */
	peerDownSince?: number;
	lease: Lease | undefined;
	now: number;
	/** mirror 接管的宽限期 */
	downAfterMs: number;
	/** 租约 TTL */
	ttlMs: number;
}

export interface RoleDecision {
	role: "primary" | "standby";
	lease: Lease | undefined;
	note: string;
}

/** 纯函数：根据 peer 可达性、租约与角色决定本机是否跑 tick。 */
export function decideRole(input: RoleDecisionInput): RoleDecision {
	const valid = isLeaseValid(input.lease, input.now);
	if (input.localRole === "host") {
		if (valid && input.lease?.holder === "mirror" && !input.peerReachable) {
			return { role: "standby", lease: input.lease, note: "mirror 持有租约，host 让位" };
		}
		const lease = acquireLease(input.lease, "host", input.now, input.ttlMs);
		return { role: "primary", lease, note: "host 优先接管" };
	}
	if (input.peerReachable) {
		if (valid && input.lease?.holder === "mirror") {
			return { role: "standby", lease: input.lease, note: "host 可达，mirror 让位" };
		}
		return { role: "standby", lease: input.lease, note: "host 可达" };
	}
	const downFor = input.peerDownSince === undefined ? 0 : input.now - input.peerDownSince;
	if (downFor < input.downAfterMs) {
		return { role: "standby", lease: input.lease, note: "宽限期内等待 host" };
	}
	if (valid && input.lease?.holder === "host") {
		return { role: "standby", lease: input.lease, note: "host 租约仍有效" };
	}
	return {
		role: "primary",
		lease: acquireLease(input.lease, "mirror", input.now, input.ttlMs),
		note: "host 长时间不可达，mirror 接管",
	};
}
