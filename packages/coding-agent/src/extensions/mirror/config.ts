import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type MirrorRole = "host" | "mirror";
export type SlotOwner = "host" | "mirror" | "both";

export interface MirrorFailover {
	/** 租约 TTL；续约间隔应小于它。 */
	ttlSeconds: number;
	/** peer 连续不可达多久后 mirror 才接管。 */
	downAfterSeconds: number;
	/** host 恢复后自动交还；false 时 mirror 一直保持 primary。 */
	autoFailback: boolean;
}

export interface MirrorConfig {
	role: MirrorRole;
	slots: Record<string, SlotOwner>;
	peer: { host: string; user?: string; port?: number; sshKey?: string; remoteArchiveRoot: string };
	sync: {
		transport: "auto" | "rsync";
		intervalSeconds: number;
		exclude: string[] /** rsync 可执行文件/命令；Windows cwRsync 用绝对路径 */;
		rsync?: string;
		/** 当前节点主动发起同步（漫游节点 true，固定锚点 false），避免两端同时写同一目标。 */
		initiator?: boolean;
	};
	notify: { enabled: boolean };
	failover: MirrorFailover;
}

const DEFAULTS: MirrorConfig = {
	role: "host",
	slots: {},
	peer: { host: "", remoteArchiveRoot: "" },
	sync: {
		transport: "auto",
		intervalSeconds: 60,
		exclude: [".state/**", "*.db", "*.db-wal", "*.db-shm"],
		initiator: false,
	},
	notify: { enabled: true },
	failover: { ttlSeconds: 180, downAfterSeconds: 180, autoFailback: true },
};

export function getMirrorDir(agentDir: string): string {
	return join(agentDir, "mirror");
}

export function getMirrorConfigPath(agentDir: string): string {
	return join(getMirrorDir(agentDir), "config.json");
}

export function getMirrorStatusPath(agentDir: string): string {
	return join(getMirrorDir(agentDir), "status.json");
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadMirrorConfig(agentDir: string): MirrorConfig {
	const path = getMirrorConfigPath(agentDir);
	if (!existsSync(path)) return { ...DEFAULTS, slots: {} };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isObject(raw)) return { ...DEFAULTS, slots: {} };
		const peer = isObject(raw.peer) ? raw.peer : {};
		const sync = isObject(raw.sync) ? raw.sync : {};
		const notify = isObject(raw.notify) ? raw.notify : {};
		const failover = isObject(raw.failover) ? raw.failover : {};
		const slots: Record<string, SlotOwner> = {};
		if (isObject(raw.slots)) {
			for (const [slot, owner] of Object.entries(raw.slots)) {
				if (owner === "host" || owner === "mirror" || owner === "both") slots[slot] = owner;
			}
		}
		return {
			role: raw.role === "mirror" ? "mirror" : "host",
			slots,
			peer: {
				host: typeof peer.host === "string" ? peer.host : "",
				user: typeof peer.user === "string" ? peer.user : undefined,
				port: typeof peer.port === "number" ? peer.port : undefined,
				sshKey: typeof peer.sshKey === "string" ? peer.sshKey : undefined,
				remoteArchiveRoot: typeof peer.remoteArchiveRoot === "string" ? peer.remoteArchiveRoot : "",
			},
			sync: {
				transport: sync.transport === "rsync" ? "rsync" : "auto",
				intervalSeconds:
					typeof sync.intervalSeconds === "number" && sync.intervalSeconds >= 5
						? Math.floor(sync.intervalSeconds)
						: DEFAULTS.sync.intervalSeconds,
				exclude: Array.isArray(sync.exclude)
					? sync.exclude.filter((item): item is string => typeof item === "string")
					: [...DEFAULTS.sync.exclude],
				rsync: typeof sync.rsync === "string" && sync.rsync.trim() ? sync.rsync.trim() : undefined,
				initiator: sync.initiator === true,
			},
			notify: { enabled: notify.enabled !== false },
			failover: {
				ttlSeconds:
					typeof failover.ttlSeconds === "number" && failover.ttlSeconds >= 30
						? Math.floor(failover.ttlSeconds)
						: DEFAULTS.failover.ttlSeconds,
				downAfterSeconds:
					typeof failover.downAfterSeconds === "number" && failover.downAfterSeconds >= 30
						? Math.floor(failover.downAfterSeconds)
						: DEFAULTS.failover.downAfterSeconds,
				autoFailback: failover.autoFailback !== false,
			},
		};
	} catch {
		return { ...DEFAULTS, slots: {} };
	}
}

export function saveMirrorConfig(agentDir: string, config: MirrorConfig): void {
	const dir = getMirrorDir(agentDir);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
