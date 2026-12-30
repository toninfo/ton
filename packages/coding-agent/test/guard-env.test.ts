import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DANGER_GUARD_ONCE_ENV,
	sanitizeGuardProcessEnv,
	sanitizeTonProcessEnv,
	stripGuardEnv,
} from "../src/core/guard-env.ts";

const GUARD_BIN = "/home/u/.ton/agent/assistant/guards/bin";
const GUARD_SHELL = "/home/u/.ton/agent/assistant/guards/shell/bash";

describe("guard environment cleanup", () => {
	it("strips guard PATH shims, shell wrapper and markers while keeping other env", () => {
		const clean = stripGuardEnv({
			PATH: [GUARD_BIN, "/usr/local/bin", GUARD_BIN, "/usr/bin", "/bin"].join(delimiter),
			SHELL: GUARD_SHELL,
			SHUI_REAL_SHELL: "/bin/bash",
			TON_DANGER_GUARD: "1",
			TON_GUARD_BIN: GUARD_BIN,
			TON_GUARD_SHELL: GUARD_SHELL,
			TON_CODING_AGENT_DIR: "/home/u/.ton/agent",
			HOME: "/home/u",
		});
		expect(clean.PATH).toBe(["/usr/local/bin", "/usr/bin", "/bin"].join(delimiter));
		expect(clean.SHELL).toBe("/bin/bash");
		expect(clean.TON_DANGER_GUARD).toBeUndefined();
		expect(clean.SHUI_REAL_SHELL).toBeUndefined();
		expect(clean.TON_GUARD_BIN).toBeUndefined();
		expect(clean.TON_GUARD_SHELL).toBeUndefined();
		expect(clean.TON_CODING_AGENT_DIR).toBe("/home/u/.ton/agent");
		expect(clean.HOME).toBe("/home/u");
	});

	it("uses explicit markers for custom guard directories", () => {
		const custom = "/tmp/custom-guard/bin";
		const clean = stripGuardEnv({
			PATH: [custom, "/usr/bin"].join(delimiter),
			TON_GUARD_BIN: custom,
		});
		expect(clean.PATH).toBe("/usr/bin");
		expect(clean.TON_GUARD_BIN).toBeUndefined();
	});

	it("falls back to the platform shell when no real shell is recorded", () => {
		const clean = stripGuardEnv({ SHELL: GUARD_SHELL, TON_GUARD_SHELL: GUARD_SHELL });
		expect(clean.SHELL).toBe(process.platform === "win32" ? "cmd.exe" : "/bin/bash");
	});

	it("sanitizes process.env in place and is idempotent", () => {
		const env: NodeJS.ProcessEnv = {
			PATH: [GUARD_BIN, "/usr/bin"].join(delimiter),
			TON_DANGER_GUARD: "1",
		};
		expect(sanitizeGuardProcessEnv(env)).toBe(true);
		expect(env.PATH).toBe("/usr/bin");
		expect(env.TON_DANGER_GUARD).toBeUndefined();
		expect(sanitizeGuardProcessEnv(env)).toBe(false);
	});

	it("keeps a usable PATH when only guard shims were present", () => {
		const clean = stripGuardEnv({ PATH: GUARD_BIN });
		expect(clean.PATH).toBeTruthy();
		expect(clean.PATH?.split(delimiter)).not.toContain(GUARD_BIN);
		if (process.platform !== "win32") expect(clean.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
	});

	it("enables the danger guard only for a marked ton process, not inherited env", () => {
		const inherited: NodeJS.ProcessEnv = {
			PATH: [GUARD_BIN, "/usr/bin"].join(delimiter),
			TON_DANGER_GUARD: "1",
			TON_GUARD_BIN: GUARD_BIN,
		};
		expect(sanitizeTonProcessEnv(inherited)).toBe(false);
		expect(inherited.TON_DANGER_GUARD).toBeUndefined();
		expect(inherited.PATH).toBe("/usr/bin");

		const marked: NodeJS.ProcessEnv = {
			...inherited,
			TON_DANGER_GUARD: "1",
			[DANGER_GUARD_ONCE_ENV]: "1",
		};
		expect(sanitizeTonProcessEnv(marked)).toBe(true);
		expect(marked.TON_DANGER_GUARD).toBeUndefined();
		expect(marked[DANGER_GUARD_ONCE_ENV]).toBeUndefined();
	});
});
