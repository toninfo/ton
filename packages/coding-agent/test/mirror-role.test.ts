import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MirrorConfig, MirrorRole } from "../src/extensions/mirror/config.ts";
import { getMirrorConfigPath, getMirrorDir } from "../src/extensions/mirror/config.ts";
import { loadLease } from "../src/extensions/mirror/lease.ts";
import { loadRoleState, type PeerProbe, resolveTickRole } from "../src/extensions/mirror/role.ts";

const TTL_MS = 180_000;
const GRACE_MS = 180_000;

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-mirror-role-"));
}

function writeMirrorConfig(agentDir: string, role: MirrorRole, overrides: Partial<MirrorConfig> = {}): void {
	const config: MirrorConfig = {
		role,
		slots: {},
		peer: { host: "peer.local", remoteArchiveRoot: "/archive", user: "ton" },
		sync: { transport: "auto", intervalSeconds: 60, exclude: [".state/**"] },
		notify: { enabled: role === "host" },
		failover: { ttlSeconds: TTL_MS / 1000, downAfterSeconds: GRACE_MS / 1000, autoFailback: true },
		...overrides,
	};
	mkdirSync(getMirrorDir(agentDir), { recursive: true });
	writeFileSync(getMirrorConfigPath(agentDir), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function probeOf(reachable: () => boolean, calls?: string[]): PeerProbe {
	return async (target) => {
		calls?.push(target.host);
		return reachable();
	};
}

describe("mirror tick role", () => {
	it("stays primary when no mirror config exists", async () => {
		const agentDir = tempAgentDir();
		const decision = await resolveTickRole({ agentDir, now: 1_000, probe: probeOf(() => false) });
		expect(decision.configured).toBe(false);
		expect(decision.primary).toBe(true);
		expect(loadLease(agentDir)).toBeUndefined();
	});

	it("host is primary without probing and renews the same epoch", async () => {
		const agentDir = tempAgentDir();
		writeMirrorConfig(agentDir, "host");
		const calls: string[] = [];
		const first = await resolveTickRole({ agentDir, now: 1_000, probe: probeOf(() => true, calls) });
		expect(first.primary).toBe(true);
		expect(calls).toEqual([]);
		expect(loadLease(agentDir)).toEqual({ holder: "host", epoch: 1, expiresAt: 1_000 + TTL_MS });
		const second = await resolveTickRole({ agentDir, now: 2_000, probe: probeOf(() => true, calls) });
		expect(second.primary).toBe(true);
		expect(loadLease(agentDir)?.epoch).toBe(1);
		expect(loadLease(agentDir)?.expiresAt).toBe(2_000 + TTL_MS);
	});

	it("mirror stands by while the host answers", async () => {
		const agentDir = tempAgentDir();
		writeMirrorConfig(agentDir, "mirror");
		const decision = await resolveTickRole({ agentDir, now: 1_000, probe: probeOf(() => true) });
		expect(decision.primary).toBe(false);
		expect(decision.note).toContain("host 可达");
		expect(loadLease(agentDir)).toBeUndefined();
		expect(loadRoleState(agentDir).peerDownSince).toBeUndefined();
	});

	it("mirror waits out the grace period, then takes over", async () => {
		const agentDir = tempAgentDir();
		writeMirrorConfig(agentDir, "mirror");
		const first = await resolveTickRole({ agentDir, now: 1_000, probe: probeOf(() => false) });
		expect(first.primary).toBe(false);
		expect(loadRoleState(agentDir).peerDownSince).toBe(1_000);
		const inside = await resolveTickRole({ agentDir, now: 1_000 + GRACE_MS - 1, probe: probeOf(() => false) });
		expect(inside.primary).toBe(false);
		const takeover = await resolveTickRole({ agentDir, now: 1_000 + GRACE_MS, probe: probeOf(() => false) });
		expect(takeover.primary).toBe(true);
		expect(takeover.note).toContain("mirror 接管");
		expect(loadLease(agentDir)).toEqual({ holder: "mirror", epoch: 1, expiresAt: 1_000 + GRACE_MS + TTL_MS });
	});

	it("mirror hands back when the host returns and clears the down marker", async () => {
		const agentDir = tempAgentDir();
		writeMirrorConfig(agentDir, "mirror");
		await resolveTickRole({ agentDir, now: 1_000, probe: probeOf(() => false) });
		await resolveTickRole({ agentDir, now: 1_000 + GRACE_MS, probe: probeOf(() => false) });
		const back = await resolveTickRole({ agentDir, now: 1_000 + GRACE_MS + 1_000, probe: probeOf(() => true) });
		expect(back.primary).toBe(false);
		expect(loadRoleState(agentDir).peerDownSince).toBeUndefined();
	});

	it("keeps mirror primary when autoFailback is off", async () => {
		const agentDir = tempAgentDir();
		writeMirrorConfig(agentDir, "mirror", {
			failover: { ttlSeconds: TTL_MS / 1000, downAfterSeconds: GRACE_MS / 1000, autoFailback: false },
		});
		await resolveTickRole({ agentDir, now: 1_000, probe: probeOf(() => false) });
		await resolveTickRole({ agentDir, now: 1_000 + GRACE_MS, probe: probeOf(() => false) });
		const still = await resolveTickRole({ agentDir, now: 1_000 + GRACE_MS + 1_000, probe: probeOf(() => true) });
		expect(still.primary).toBe(true);
		expect(still.note).toContain("autoFailback");
	});

	it("host yields while a valid mirror lease exists but the mirror is unreachable", async () => {
		const agentDir = tempAgentDir();
		writeMirrorConfig(agentDir, "host");
		mkdirSync(getMirrorDir(agentDir), { recursive: true });
		writeFileSync(
			join(getMirrorDir(agentDir), "lease.json"),
			`${JSON.stringify({ holder: "mirror", epoch: 3, expiresAt: 10_000 })}\n`,
			"utf8",
		);
		const decision = await resolveTickRole({ agentDir, now: 5_000, probe: probeOf(() => false) });
		expect(decision.primary).toBe(false);
		expect(decision.note).toContain("让位");
		expect(existsSync(join(getMirrorDir(agentDir), "lease.json"))).toBe(true);
	});

	it("mirror without a configured peer stays standby", async () => {
		const agentDir = tempAgentDir();
		writeMirrorConfig(agentDir, "mirror", { peer: { host: "", remoteArchiveRoot: "" } });
		const decision = await resolveTickRole({ agentDir, now: 1_000, probe: probeOf(() => true) });
		expect(decision.primary).toBe(false);
		expect(decision.note).toContain("peer 未配置");
	});
});
