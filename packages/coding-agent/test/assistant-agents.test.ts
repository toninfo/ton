import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	agentInvocation,
	type CodingAgentInfo,
	codingAgentLabel,
	resolveCodingAgent,
} from "../src/extensions/assistant/agents.ts";
import { runAutoTask } from "../src/extensions/auto-task.ts";

function info(id: CodingAgentInfo["id"], available: boolean): CodingAgentInfo {
	return { id, label: id, binary: id, available, version: available ? "1.0.0" : undefined };
}

describe("coding agent registry", () => {
	it("auto picks the first available agent in priority order", () => {
		const agents = [
			info("claude", false),
			info("codex", false),
			info("ton", true),
			info("opencode", true),
			info("cursor", true),
		];
		expect(resolveCodingAgent("auto", { agents }).id).toBe("ton");
		expect(resolveCodingAgent("auto", { agents: agents.map((agent) => ({ ...agent, available: true })) }).id).toBe(
			"claude",
		);
	});

	it("keeps an explicit unavailable choice instead of silently falling back", () => {
		const resolved = resolveCodingAgent("cursor", { agents: [info("cursor", false), info("ton", true)] });
		expect(resolved.id).toBe("cursor");
		expect(resolved.info.available).toBe(false);
		expect(codingAgentLabel("codex", { agents: [info("codex", true)] })).toBe("codex");
	});

	it("builds unattended invocations for each supported agent", () => {
		const claude = agentInvocation("claude", "do it", { allowedTools: ["mcp__zentao__get_my_tasks"] });
		expect(claude.args).toContain("--permission-mode");
		expect(claude.args).toContain("--allowedTools=mcp__zentao__get_my_tasks");
		expect(claude.args.at(-1)).toBe("do it");

		expect(agentInvocation("codex", "do it").args).toEqual([
			"-a",
			"never",
			"-s",
			"workspace-write",
			"exec",
			"--skip-git-repo-check",
			"do it",
		]);
		expect(agentInvocation("opencode", "do it").args).toEqual(["run", "--auto", "do it"]);
		expect(agentInvocation("cursor", "do it").args).toEqual(["-p", "--force", "do it"]);
		expect(agentInvocation("ton", "do it").args.at(-1)).toBe("do it");
		const claudeFull = agentInvocation("claude", "do it", { fullAuto: true });
		expect(claudeFull.args[claudeFull.args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
		const codexFull = agentInvocation("codex", "do it", { fullAuto: true });
		expect(codexFull.args[codexFull.args.indexOf("-s") + 1]).toBe("danger-full-access");
	});

	it("restricts Claude auto tasks to ton + Jenkins MCP via strict config", () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-auto-mcp-"));
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(
			join(dir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					jenkins: { command: "node", args: ["/tmp/jenkins-server.mjs"] },
					zentao: { command: "npx", args: ["zentao"] },
				},
			}),
		);
		const invocation = agentInvocation("claude", "do it", { agentDir: dir, autoMcp: true });
		const flag = invocation.args.indexOf("--strict-mcp-config");
		expect(flag).toBeGreaterThanOrEqual(0);
		const configIndex = invocation.args.indexOf("--mcp-config");
		expect(configIndex).toBeGreaterThan(flag);
		const config = JSON.parse(readFileSync(invocation.args[configIndex + 1] ?? "", "utf8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(Object.keys(config.mcpServers).sort()).toEqual(["jenkins", "ton-knowledge"]);
		expect(config.mcpServers.jenkins).toMatchObject({ command: "node" });
		expect(invocation.args.at(-1)).toBe("do it");
	});

	it("runs an external command with the prompt on stdin", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-agent-run-"));
		const logPath = join(dir, "run.log");
		const result = await runAutoTask({
			name: "external",
			agentDir: dir,
			cwd: dir,
			prompt: "hello external",
			timeoutSeconds: 5,
			logPath,
			command: { file: "sh", args: ["-c", "cat"], promptMode: "stdin" },
		});
		expect(result.ok).toBe(true);
		expect(readFileSync(logPath, "utf8")).toContain("hello external");
	});
});
