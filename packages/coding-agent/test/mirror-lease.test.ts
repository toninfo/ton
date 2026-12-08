import { describe, expect, it } from "vitest";
import { acquireLease, decideRole, isLeaseValid, type Lease } from "../src/extensions/mirror/lease.ts";

const TTL = 180_000;
const GRACE = 180_000;

describe("mirror lease", () => {
	it("acquires with a new epoch and expires", () => {
		const first = acquireLease(undefined, "host", 1_000, TTL);
		expect(first.epoch).toBe(1);
		expect(first.expiresAt).toBe(1_000 + TTL);
		const second = acquireLease(first, "mirror", 2_000, TTL);
		expect(second.epoch).toBe(2);
		expect(isLeaseValid(first, 1_000)).toBe(true);
		expect(isLeaseValid(first, 1_000 + TTL)).toBe(false);
	});

	it("keeps host primary while its lease is valid", () => {
		const lease: Lease = { holder: "host", epoch: 3, expiresAt: 10_000 };
		const decision = decideRole({
			localRole: "host",
			peerReachable: true,
			lease,
			now: 5_000,
			downAfterMs: GRACE,
			ttlMs: TTL,
		});
		expect(decision.role).toBe("primary");
	});

	it("mirror waits during the grace period", () => {
		const decision = decideRole({
			localRole: "mirror",
			peerReachable: false,
			peerDownSince: 1_000,
			lease: undefined,
			now: 1_000 + GRACE - 1,
			downAfterMs: GRACE,
			ttlMs: TTL,
		});
		expect(decision.role).toBe("standby");
	});

	it("mirror takes over after the grace period when the lease expired", () => {
		const decision = decideRole({
			localRole: "mirror",
			peerReachable: false,
			peerDownSince: 1_000,
			lease: { holder: "host", epoch: 4, expiresAt: 2_000 },
			now: 1_000 + GRACE,
			downAfterMs: GRACE,
			ttlMs: TTL,
		});
		expect(decision.role).toBe("primary");
		expect(decision.lease?.holder).toBe("mirror");
		expect(decision.lease?.epoch).toBe(5);
	});

	it("steps down when the host is reachable again", () => {
		const decision = decideRole({
			localRole: "mirror",
			peerReachable: true,
			lease: { holder: "mirror", epoch: 6, expiresAt: 9_999 },
			now: 5_000,
			downAfterMs: GRACE,
			ttlMs: TTL,
		});
		expect(decision.role).toBe("standby");
	});

	it("host yields only while mirror holds a valid lease and is unreachable", () => {
		const decision = decideRole({
			localRole: "host",
			peerReachable: false,
			lease: { holder: "mirror", epoch: 7, expiresAt: 9_999 },
			now: 5_000,
			downAfterMs: GRACE,
			ttlMs: TTL,
		});
		expect(decision.role).toBe("standby");
	});
});
