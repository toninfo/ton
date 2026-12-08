import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyProfile, buildProfile, initMirrorConfig } from "../src/extensions/mirror/profile.ts";

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-mirror-profile-"));
}

describe("mirror profile", () => {
	it("builds a mirror profile with notify disabled", () => {
		const profile = buildProfile({
			role: "host",
			slots: { wechat: "host", email: "mirror" },
			peer: { host: "h", remoteArchiveRoot: "/a" },
			sync: { transport: "auto", intervalSeconds: 60, exclude: [".state/**"] },
			notify: { enabled: true },
			failover: { ttlSeconds: 180, downAfterSeconds: 180, autoFailback: true },
		});
		expect(profile.role).toBe("mirror");
		expect(profile.notify.enabled).toBe(false);
		expect(profile.slots.wechat).toBe("host");
	});

	it("applies a profile on the mirror and preserves peer config", () => {
		const agentDir = tempAgentDir();
		initMirrorConfig(agentDir, "mirror");
		const profile = buildProfile({
			role: "host",
			slots: { wechat: "host" },
			peer: { host: "host", remoteArchiveRoot: "/a" },
			sync: { transport: "auto", intervalSeconds: 60, exclude: [".state/**"] },
			notify: { enabled: true },
			failover: { ttlSeconds: 180, downAfterSeconds: 180, autoFailback: true },
		});
		expect(applyProfile(agentDir, profile).ok).toBe(true);
		const saved = JSON.parse(readFileSync(join(agentDir, "mirror", "config.json"), "utf8")) as {
			role: string;
			slots: Record<string, string>;
			notify: { enabled: boolean };
		};
		expect(saved.role).toBe("mirror");
		expect(saved.slots.wechat).toBe("host");
		expect(saved.notify.enabled).toBe(false);
	});

	it("rejects unknown fields and wrong roles", () => {
		const agentDir = tempAgentDir();
		initMirrorConfig(agentDir, "mirror");
		expect(applyProfile(agentDir, { schema: 1, role: "mirror", slots: {}, exec: "rm -rf" }).ok).toBe(false);
		expect(applyProfile(agentDir, { schema: 1, role: "host", slots: {} }).ok).toBe(false);
	});
});
