import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { agentInvocation } from "../src/extensions/assistant/agents.ts";
import { prepareExternalAgentGuard } from "../src/extensions/assistant/external-guards.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const dirs: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function fakeTonBin(): string {
	const dir = tempDir("ton-guard-cli-");
	const path = join(dir, "fake-cli.mjs");
	writeFileSync(path, `import ${JSON.stringify(new URL("../src/cli.ts", import.meta.url).href)};\n`);
	return path;
}

function runCli(args: string[], input = "", env: NodeJS.ProcessEnv = process.env) {
	return spawnSync(process.execPath, [CLI, ...args], {
		input,
		encoding: "utf8",
		env,
		timeout: 30_000,
	});
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("external agent CIFS guards", () => {
	it("blocks the incident commands through Claude/Codex hook JSON", () => {
		const grep = runCli(
			["guard-shell"],
			JSON.stringify({
				tool_name: "Bash",
				tool_input: { command: "grep -rn upstream servicelist -A8 /data/opennews/nginx/" },
				cwd: "/home/silen",
			}),
		);
		expect(grep.status).toBe(2);
		expect(grep.stderr).toContain("CIFS 安全拦截");

		const find = runCli(
			["guard-shell"],
			JSON.stringify({
				tool_name: "Bash",
				tool_input: { command: "find / -maxdepth 6 -name ai.conf" },
			}),
		);
		expect(find.status).toBe(2);
		expect(find.stderr).toContain("CIFS 安全拦截");

		const grepTool = runCli(
			["guard-shell"],
			JSON.stringify({ tool_name: "Grep", tool_input: { pattern: "x", path: "/data/remote/files" } }),
		);
		expect(grepTool.status).toBe(2);
		expect(grepTool.stderr).toContain("CIFS 安全拦截");

		const safe = runCli(["guard-shell"], JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo ok" } }));
		expect(safe.status).toBe(0);
	});

	it("uses the Cursor allow/deny JSON protocol", () => {
		const blocked = runCli(
			["guard-shell", "--cursor"],
			JSON.stringify({ tool_name: "Shell", tool_input: { command: "find / -name ai.conf" } }),
		);
		expect(blocked.status).toBe(0);
		expect(JSON.parse(blocked.stdout)).toMatchObject({ permission: "deny" });
		expect(JSON.parse(blocked.stdout).user_message).toContain("CIFS 安全拦截");

		const allowed = runCli(
			["guard-shell", "--cursor"],
			JSON.stringify({ tool_name: "Shell", tool_input: { command: "echo ok" } }),
		);
		expect(allowed.status).toBe(0);
		expect(JSON.parse(allowed.stdout)).toEqual({ permission: "allow" });
	});

	it.skipIf(process.platform === "win32")("guards $SHELL wrapper and PATH shims", () => {
		const agentDir = tempDir("ton-guard-dir-");
		const bin = fakeTonBin();
		const env = { ...process.env, TON_BIN: bin, SHELL: "/bin/bash" };
		const setup = prepareExternalAgentGuard("codex", agentDir, env);
		const childEnv = { ...process.env, ...setup.env };

		const wrapped = spawnSync(setup.env.SHELL, ["-lc", "grep -rn x /data/opennews/nginx/"], {
			env: childEnv,
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(wrapped.status).toBe(2);
		expect(wrapped.stderr).toContain("CIFS 安全拦截");

		const wrappedSafe = spawnSync(setup.env.SHELL, ["-lc", "echo wrapped-ok"], {
			env: childEnv,
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(wrappedSafe.status).toBe(0);
		expect(wrappedSafe.stdout).toContain("wrapped-ok");

		const shim = spawnSync("/bin/bash", ["-c", "grep -rn x /data/opennews/nginx/"], {
			env: childEnv,
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(shim.status).toBe(2);
		expect(shim.stderr).toContain("CIFS 安全拦截");
	});

	it("blocks catastrophic commands for Full Auto work agents and only lifts it for approved tasks", () => {
		const dangerEnv = { ...process.env, TON_DANGER_GUARD: "1" };
		const rm = runCli(
			["guard-shell"],
			JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /var/tmp/old" } }),
			dangerEnv,
		);
		expect(rm.status).toBe(2);
		expect(rm.stderr).toContain("需要用户确认");
		const reboot = runCli(
			["guard-shell", "--cursor"],
			JSON.stringify({ tool_name: "Shell", tool_input: { command: "sudo reboot" } }),
			dangerEnv,
		);
		expect(reboot.status).toBe(0);
		expect(JSON.parse(reboot.stdout)).toMatchObject({ permission: "deny" });
		const safe = runCli(
			["guard-shell"],
			JSON.stringify({ tool_name: "Bash", tool_input: { command: "df -h" } }),
			dangerEnv,
		);
		expect(safe.status).toBe(0);

		const agentDir = tempDir("ton-danger-guard-");
		const bin = fakeTonBin();
		const env = { ...process.env, TON_BIN: bin, SHELL: "/bin/bash" };
		expect(prepareExternalAgentGuard("claude", agentDir, env, true, true).env.TON_DANGER_GUARD).toBe("1");
		// Explicit empty value masks any leaked TON_DANGER_GUARD in a merged parent env.
		expect(prepareExternalAgentGuard("claude", agentDir, env, true, false).env.TON_DANGER_GUARD).toBe("");
	});

	it("wires scoped guards into every external agent invocation", () => {
		const agentDir = tempDir("ton-agent-guard-");
		const bin = fakeTonBin();
		const env = { ...process.env, TON_BIN: bin, SHELL: "/bin/bash" };

		const claude = agentInvocation("claude", "do it", { agentDir, env });
		const settingsIndex = claude.args.indexOf("--settings");
		expect(settingsIndex).toBeGreaterThanOrEqual(0);
		const settingsPath = claude.args[settingsIndex + 1];
		expect(settingsPath.startsWith(join(agentDir, "assistant", "guards"))).toBe(true);
		const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
		expect(settings.hooks.PreToolUse.map((entry: { matcher: string }) => entry.matcher)).toEqual([
			"Bash",
			"Grep",
			"Glob",
		]);
		expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain("guard-shell");
		expect(claude.args.at(-1)).toBe("do it");
		expect(claude.env?.PATH?.startsWith(join(agentDir, "assistant", "guards", "bin"))).toBe(true);
		expect(claude.env?.SHELL).toBe(join(agentDir, "assistant", "guards", "shell", "bash"));
		expect(statSync(claude.env?.SHELL ?? "").mode & 0o111).toBeGreaterThan(0);

		const codex = agentInvocation("codex", "do it", { agentDir, env });
		expect(codex.args).not.toContain("--dangerously-bypass-hook-trust");
		expect(codex.args.at(-1)).toBe("do it");
		expect(codex.env?.SHELL).toBe(claude.env?.SHELL);

		const cursor = agentInvocation("cursor", "do it", { agentDir, env });
		const pluginIndex = cursor.args.indexOf("--plugin-dir");
		expect(pluginIndex).toBeGreaterThanOrEqual(0);
		const pluginDir = cursor.args[pluginIndex + 1];
		const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks", "hooks.json"), "utf8"));
		expect(hooks.hooks.preToolUse[0].matcher).toBe("Shell");
		expect(hooks.hooks.preToolUse[0].command).toContain("guard-shell --cursor");
		expect(hooks.hooks.preToolUse[0].failClosed).toBe(true);

		const opencode = agentInvocation("opencode", "do it", { agentDir, env });
		expect(opencode.args).toEqual(["run", "--auto", "do it"]);
		const configPath = opencode.env?.OPENCODE_CONFIG;
		expect(configPath && existsSync(configPath)).toBe(true);
		const config = JSON.parse(readFileSync(configPath ?? "", "utf8"));
		expect(config.plugin[0]).toMatch(/^file:\/\//);
		expect(existsSync(fileURLToPath(config.plugin[0]))).toBe(true);

		// Without agentDir the legacy invocation shape is preserved.
		expect(agentInvocation("cursor", "do it", { env }).args).toEqual(["-p", "--force", "do it"]);
	});

	it("does not stack guard env across nested invocations or leak danger guard", () => {
		const agentDir = tempDir("ton-guard-nested-");
		const bin = fakeTonBin();
		const env = { ...process.env, TON_BIN: bin, SHELL: "/bin/bash" };
		const outer = prepareExternalAgentGuard("claude", agentDir, env, true, true);
		expect(outer.env.TON_DANGER_GUARD).toBe("1");

		const nestedEnv = { ...env, ...outer.env };
		const inner = prepareExternalAgentGuard("claude", agentDir, nestedEnv, false, true);
		expect(inner.env.TON_DANGER_GUARD).toBe("");
		const guardBin = join(agentDir, "assistant", "guards", "bin");
		const entries = (inner.env.PATH ?? "").split(delimiter);
		expect(entries[0]).toBe(guardBin);
		expect(entries.filter((entry) => entry === guardBin)).toHaveLength(1);
		expect(inner.env.SHUI_REAL_SHELL).toBe("/bin/bash");

		// A guard shell path inherited as $SHELL must not be recorded as the real shell.
		const guardShell = join(agentDir, "assistant", "guards", "shell", "bash");
		const recursive = prepareExternalAgentGuard("codex", agentDir, { ...env, SHELL: guardShell }, false, true);
		expect(recursive.env.SHUI_REAL_SHELL).toBe("/bin/bash");
	});

	it("marks ton work agents with a one-shot danger guard marker instead of inherited env", () => {
		const agentDir = tempDir("ton-guard-ton-");
		const bin = fakeTonBin();
		const env = { ...process.env, TON_BIN: bin, SHELL: "/bin/bash" };
		const guarded = agentInvocation("ton", "do it", { agentDir, env, fullAuto: true, dangerGuard: true });
		expect(guarded.env).toEqual({ TON_DANGER_GUARD_ONCE: "1" });
		const leaked = agentInvocation("ton", "do it", { agentDir, env, fullAuto: false });
		expect(leaked.env).toBeUndefined();
	});
});
