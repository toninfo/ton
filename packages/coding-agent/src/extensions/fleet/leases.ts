/**
 * 双机职责租约：tickLeader + 每个来源的 owner。
 * 存在共享仓库 `fleet/leases.json`；Git 可达即可，两台机器不需要互相直连。
 * 租约只用 TTL + epoch 防双主，不做强一致 quorum。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { loadMemoryConfig } from "../memory/config.ts";
import { commitAndPush, ensureRepo, pullRepo } from "../memory/git-sync.ts";
import { getMemoryRepoDir } from "../memory/paths.ts";

export interface LeaseEntry {
	node: string;
	epoch: number;
	expiresAt: number;
	updatedAt: number;
}

export interface FleetLeases {
	schema: 1;
	tick?: LeaseEntry;
	sources: Record<string, LeaseEntry>;
}

/** tick 只在 assistant 心跳（15 分钟）时续租，TTL 必须覆盖两个心跳。 */
export const TICK_LEASE_TTL_MS = 30 * 60_000;
/** 采集器每轮都会续租来源；TTL 短一些，故障时对端能更快接管。 */
export const SOURCE_LEASE_TTL_MS = 10 * 60_000;

export function nodeId(): string {
	return hostname().trim() || "unknown";
}

function repoDir(agentDir: string): string | undefined {
	const config = loadMemoryConfig(agentDir);
	return config.repo ? getMemoryRepoDir(agentDir) : undefined;
}

function leaseFile(agentDir: string): string | undefined {
	const dir = repoDir(agentDir);
	return dir ? join(dir, "fleet", "leases.json") : undefined;
}

function localCache(agentDir: string): string {
	return join(agentDir, "fleet", "leases.json");
}

function emptyLeases(): FleetLeases {
	return { schema: 1, sources: {} };
}

export function readLeases(agentDir: string): FleetLeases {
	const file = leaseFile(agentDir);
	const fallback = localCache(agentDir);
	for (const path of [file, fallback]) {
		if (!path || !existsSync(path)) continue;
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as FleetLeases;
			if (raw && raw.schema === 1 && raw.sources) return raw;
		} catch {
			/* try next */
		}
	}
	return emptyLeases();
}

function cacheLeases(agentDir: string, leases: FleetLeases): void {
	const file = localCache(agentDir);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(leases, null, 2)}\n`, "utf8");
}

async function writeLeases(agentDir: string, leases: FleetLeases): Promise<void> {
	cacheLeases(agentDir, leases);
	const file = leaseFile(agentDir);
	if (!file) return;
	const repo = loadMemoryConfig(agentDir).repo;
	if (!repo) return;
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(leases, null, 2)}\n`, "utf8");
	await commitAndPush(getMemoryRepoDir(agentDir), repo, ["fleet/leases.json"], `fleet: leases (${nodeId()})`);
}

/** 拉取共享租约；没有记忆仓库时返回本地缓存。 */
export async function pullLeases(agentDir: string): Promise<FleetLeases> {
	const repo = loadMemoryConfig(agentDir).repo;
	if (!repo) return readLeases(agentDir);
	try {
		await ensureRepo(getMemoryRepoDir(agentDir), repo);
		await pullRepo(getMemoryRepoDir(agentDir), repo);
		const leases = readLeases(agentDir);
		cacheLeases(agentDir, leases);
		return leases;
	} catch {
		return readLeases(agentDir);
	}
}

function valid(entry: LeaseEntry | undefined, now: number): entry is LeaseEntry {
	return Boolean(entry && entry.expiresAt > now);
}

export interface TickLeadership {
	leader: boolean;
	lease?: LeaseEntry;
	note: string;
}

/** 只有持有 tick 租约的节点跑 assistant tick；同一节点续租不涨 epoch。 */
export async function ensureTickLeader(
	agentDir: string,
	now: number,
	ttlMs = TICK_LEASE_TTL_MS,
): Promise<TickLeadership> {
	const leases = await pullLeases(agentDir);
	const node = nodeId();
	const current = leases.tick;
	if (valid(current, now) && current.node !== node) {
		return { leader: false, lease: current, note: `${current.node} 持有 tick 租约` };
	}
	if (current && current.node === node && valid(current, now)) {
		if (current.expiresAt - now < ttlMs / 2) {
			current.updatedAt = now;
			current.expiresAt = now + ttlMs;
			await writeLeases(agentDir, leases).catch(() => undefined);
		}
		return { leader: true, lease: current, note: "本机持有 tick 租约" };
	}
	const lease: LeaseEntry = {
		node,
		epoch: (current?.epoch ?? 0) + 1,
		expiresAt: now + ttlMs,
		updatedAt: now,
	};
	leases.tick = lease;
	await writeLeases(agentDir, leases).catch(() => undefined);
	return { leader: true, lease, note: "已获取 tick 租约" };
}

export type SourceClaimResult =
	| { ok: true; lease: LeaseEntry; takenFrom?: string }
	| { ok: false; owner: string; lease?: LeaseEntry };

/** 来源只能有一个 owner；已被别的节点持有时拒绝。 */
export async function claimSource(
	agentDir: string,
	source: string,
	now: number,
	ttlMs = SOURCE_LEASE_TTL_MS,
): Promise<SourceClaimResult> {
	const leases = await pullLeases(agentDir);
	const node = nodeId();
	const current = leases.sources[source];
	if (valid(current, now) && current.node !== node) {
		return { ok: false, owner: current.node, lease: current };
	}
	const lease: LeaseEntry = {
		node,
		epoch: current?.node === node && valid(current, now) ? current.epoch : (current?.epoch ?? 0) + 1,
		expiresAt: now + ttlMs,
		updatedAt: now,
	};
	leases.sources[source] = lease;
	await writeLeases(agentDir, leases).catch(() => undefined);
	return { ok: true, lease };
}

/** 批量申请/续租；一次 pull、一次 commit，避免每个来源单独拉 Git。 */
export async function claimSources(
	agentDir: string,
	sources: readonly string[],
	now: number,
	ttlMs = SOURCE_LEASE_TTL_MS,
): Promise<Map<string, SourceClaimResult>> {
	const leases = await pullLeases(agentDir);
	const node = nodeId();
	const out = new Map<string, SourceClaimResult>();
	let changed = false;
	for (const source of sources) {
		const current = leases.sources[source];
		if (valid(current, now) && current.node !== node) {
			out.set(source, { ok: false, owner: current.node, lease: current });
			continue;
		}
		const mine = current?.node === node && valid(current, now);
		if (mine && current.expiresAt - now >= ttlMs / 2) {
			out.set(source, { ok: true, lease: current });
			continue;
		}
		const lease: LeaseEntry = {
			node,
			epoch: mine ? current.epoch : (current?.epoch ?? 0) + 1,
			expiresAt: now + ttlMs,
			updatedAt: now,
		};
		leases.sources[source] = lease;
		out.set(source, {
			ok: true,
			lease,
			takenFrom: current && current.node !== node ? current.node : undefined,
		});
		changed = true;
	}
	if (changed) await writeLeases(agentDir, leases).catch(() => undefined);
	return out;
}

/** 用户从另一节点显式接管：无视现有 owner，epoch+1 写入。 */
export async function takeSource(agentDir: string, source: string, now: number): Promise<LeaseEntry> {
	const leases = await pullLeases(agentDir);
	const current = leases.sources[source];
	const lease: LeaseEntry = {
		node: nodeId(),
		epoch: (current?.epoch ?? 0) + 1,
		expiresAt: now + SOURCE_LEASE_TTL_MS,
		updatedAt: now,
	};
	leases.sources[source] = lease;
	await writeLeases(agentDir, leases).catch(() => undefined);
	return lease;
}

export async function releaseSource(agentDir: string, source: string, now: number): Promise<void> {
	const leases = await pullLeases(agentDir);
	const current = leases.sources[source];
	if (!current || current.node !== nodeId()) return;
	delete leases.sources[source];
	await writeLeases(agentDir, leases).catch(() => undefined);
	void now;
}

/** 当前节点拥有、且租约有效的来源；没有租约条目的来源不算拥有。 */
export function ownedSources(leases: FleetLeases, now: number): Set<string> {
	const node = nodeId();
	const out = new Set<string>();
	for (const [source, lease] of Object.entries(leases.sources)) {
		if (lease.node === node && lease.expiresAt > now) out.add(source);
	}
	return out;
}
