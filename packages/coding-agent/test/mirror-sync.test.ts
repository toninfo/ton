import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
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

	it("strips external-agent guard env before spawning rsync", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "ton-mirror-env-"));
		const guardBin = "/home/u/.ton/agent/assistant/guards/bin";
		const guardShell = "/home/u/.ton/agent/assistant/guards/shell/bash";
		const basePath = process.env.PATH ?? "/usr/bin";
		const polluted: NodeJS.ProcessEnv = {
			PATH: [guardBin, guardBin, basePath].join(delimiter),
			SHELL: guardShell,
			SHUI_REAL_SHELL: "/bin/bash",
			TON_DANGER_GUARD: "1",
			TON_GUARD_BIN: guardBin,
			TON_GUARD_SHELL: guardShell,
			TON_CODING_AGENT_DIR: "/home/u/.ton/agent",
		};
		const seen: NodeJS.ProcessEnv[] = [];
		const result = await runMirrorSync(agentDir, "/local/archive", config(), {
			env: polluted,
			run: async (_args, env) => {
				seen.push(env);
			},
		});
		expect(result.ok).toBe(true);
		expect(seen).toHaveLength(2);
		for (const env of seen) {
			const entries = (env.PATH ?? "").split(delimiter);
			expect(entries).not.toContain(guardBin);
			expect(env.SHELL).toBe("/bin/bash");
			expect(env.TON_DANGER_GUARD).toBeUndefined();
			expect(env.TON_GUARD_BIN).toBeUndefined();
			expect(env.TON_CODING_AGENT_DIR).toBe("/home/u/.ton/agent");
		}
	});
});
