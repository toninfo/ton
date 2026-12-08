import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MirrorConfig } from "../src/extensions/mirror/config.ts";
import { planMirrorSync, runMirrorSync } from "../src/extensions/mirror/sync.ts";

function config(overrides: Partial<MirrorConfig> = {}): MirrorConfig {
	return {
		role: "host",
		slots: { wechat: "host", email: "mirror", notes: "both" },
		peer: { host: "192.0.2.10", user: "ton", remoteArchiveRoot: "/archive" },
		sync: { transport: "auto", intervalSeconds: 60, exclude: [".state/**", "*.db"] },
		notify: { enabled: true },
		failover: { ttlSeconds: 180, downAfterSeconds: 180, autoFailback: true },
		...overrides,
	};
}

describe("mirror sync planning", () => {
	it("pushes owned slots and pulls peer slots", () => {
		const plan = planMirrorSync(config(), "/local/archive");
		const wechat = plan.find((item) => item.slot === "wechat");
		const email = plan.find((item) => item.slot === "email");
		expect(wechat?.direction).toBe("push");
		expect(wechat?.args).toContain("/local/archive/wechat/");
		expect(wechat?.args).toContain("ton@192.0.2.10:/archive/wechat/");
		expect(wechat?.args).toContain("--exclude");
		expect(email?.direction).toBe("pull");
		expect(email?.args).toContain("ton@192.0.2.10:/archive/email/");
		const notes = plan.find((item) => item.slot === "notes");
		expect(notes?.direction).toBe("skip");
	});

	it("passes ssh options and remote paths", () => {
		const plan = planMirrorSync(
			config({ peer: { host: "win", user: "me", port: 2222, sshKey: "/k", remoteArchiveRoot: "D:/archive" } }),
			"/local",
		);
		const args = plan[0]?.args ?? [];
		expect(args.join(" ")).toContain("-i /k -p 2222");
		expect(args.join(" ")).toContain("BatchMode=yes");
		expect(args.join(" ")).toContain("me@win:D:/archive/wechat/");
	});

	it("does nothing without a peer", () => {
		expect(planMirrorSync(config({ peer: { host: "", remoteArchiveRoot: "" } }), "/x")).toHaveLength(0);
	});
});

describe("mirror sync run", () => {
	it("runs planned rsync commands and writes status", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "ton-mirror-"));
		const calls: string[][] = [];
		const result = await runMirrorSync(agentDir, "/local/archive", config(), {
			run: async (args) => {
				calls.push(args);
			},
		});
		expect(result.ok).toBe(true);
		expect(calls).toHaveLength(2);
		expect(existsSync(join(agentDir, "mirror", "status.json"))).toBe(true);
	});

	it("reports failures without throwing", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "ton-mirror-fail-"));
		const result = await runMirrorSync(agentDir, "/local/archive", config(), {
			run: async () => {
				throw new Error("rsync missing");
			},
		});
		expect(result.ok).toBe(false);
		expect(result.results.filter((item) => item.direction !== "skip").every((item) => item.ok === false)).toBe(true);
	});
});
