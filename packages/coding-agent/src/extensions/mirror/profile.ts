/**
 * 双机配对：host 生成受限 profile（只含 slot 归属/同步参数/通知角色），通过 SSH 下发；
 * mirror 端 `apply-profile` 校验白名单后写本地配置，拒绝任意字段。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
	getMirrorConfigPath,
	getMirrorDir,
	type MirrorConfig,
	type MirrorFailover,
	type MirrorRole,
	type SlotOwner,
} from "./config.ts";

export interface MirrorProfile {
	schema: 1;
	role: "mirror";
	slots: Record<string, SlotOwner>;
	sync: { transport: "auto" | "rsync"; intervalSeconds: number; exclude: string[] };
	notify: { enabled: false };
	failover: MirrorFailover;
}

/** host 侧生成：强制 mirror 角色、关闭通知。 */
export function buildProfile(config: MirrorConfig): MirrorProfile {
	return {
		schema: 1,
		role: "mirror",
		slots: { ...config.slots },
		sync: {
			transport: config.sync.transport,
			intervalSeconds: config.sync.intervalSeconds,
			exclude: [...config.sync.exclude],
		},
		notify: { enabled: false },
		failover: { ...config.failover },
	};
}

const ALLOWED_KEYS = new Set(["schema", "role", "slots", "sync", "notify", "failover"]);

/** mirror 侧应用：只接受受限字段；peer 配置保留本地值。 */
export function applyProfile(agentDir: string, raw: unknown): { ok: boolean; error?: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "profile 必须是 JSON 对象" };
	const record = raw as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!ALLOWED_KEYS.has(key)) return { ok: false, error: `不允许的字段：${key}` };
	}
	if (record.schema !== 1) return { ok: false, error: "schema 必须是 1" };
	if (record.role !== "mirror") return { ok: false, error: "role 必须是 mirror" };
	const slotsRaw = record.slots;
	if (!slotsRaw || typeof slotsRaw !== "object" || Array.isArray(slotsRaw)) return { ok: false, error: "slots 非法" };
	const slots: Record<string, SlotOwner> = {};
	for (const [slot, owner] of Object.entries(slotsRaw as Record<string, unknown>)) {
		if (owner !== "host" && owner !== "mirror" && owner !== "both")
			return { ok: false, error: `slot ${slot} 归属非法` };
		slots[slot] = owner;
	}
	const syncRaw = record.sync && typeof record.sync === "object" ? (record.sync as Record<string, unknown>) : {};
	const exclude = Array.isArray(syncRaw.exclude)
		? syncRaw.exclude.filter((item): item is string => typeof item === "string")
		: [".state/**", "*.db", "*.db-wal", "*.db-shm"];
	const failoverRaw =
		record.failover && typeof record.failover === "object" ? (record.failover as Record<string, unknown>) : {};
	const path = getMirrorConfigPath(agentDir);
	if (!existsSync(path)) return { ok: false, error: "mirror 尚未 init（先 ton mirror init）" };
	const current = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	const currentFailover =
		current.failover && typeof current.failover === "object" ? (current.failover as Record<string, unknown>) : {};
	const failover: MirrorFailover = {
		ttlSeconds:
			typeof failoverRaw.ttlSeconds === "number" && failoverRaw.ttlSeconds >= 30
				? Math.floor(failoverRaw.ttlSeconds)
				: typeof currentFailover.ttlSeconds === "number"
					? currentFailover.ttlSeconds
					: 180,
		downAfterSeconds:
			typeof failoverRaw.downAfterSeconds === "number" && failoverRaw.downAfterSeconds >= 30
				? Math.floor(failoverRaw.downAfterSeconds)
				: typeof currentFailover.downAfterSeconds === "number"
					? currentFailover.downAfterSeconds
					: 180,
		autoFailback:
			typeof failoverRaw.autoFailback === "boolean"
				? failoverRaw.autoFailback
				: currentFailover.autoFailback !== false,
	};
	const merged: Record<string, unknown> = {
		...current,
		role: "mirror" satisfies MirrorRole,
		slots,
		sync: {
			...(current.sync && typeof current.sync === "object" ? current.sync : {}),
			transport: syncRaw.transport === "rsync" ? "rsync" : "auto",
			intervalSeconds:
				typeof syncRaw.intervalSeconds === "number" && syncRaw.intervalSeconds >= 5
					? Math.floor(syncRaw.intervalSeconds)
					: 60,
			exclude,
		},
		notify: { enabled: false },
		failover,
	};
	mkdirSync(getMirrorDir(agentDir), { recursive: true });
	writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
	return { ok: true };
}

/** 生成默认配置（`ton mirror init`）。 */
export function initMirrorConfig(agentDir: string, role: MirrorRole): void {
	mkdirSync(getMirrorDir(agentDir), { recursive: true });
	const path = getMirrorConfigPath(agentDir);
	if (existsSync(path)) return;
	const config = {
		role,
		slots: {},
		peer: { host: "", remoteArchiveRoot: "" },
		sync: { transport: "auto", intervalSeconds: 60, exclude: [".state/**", "*.db", "*.db-wal", "*.db-shm"] },
		notify: { enabled: role === "host" },
		failover: { ttlSeconds: 180, downAfterSeconds: 180, autoFailback: true },
	};
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
