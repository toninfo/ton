import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { modelsPath } from "../src/extensions/assistant/models.ts";
import { getSettingsPath } from "../src/extensions/assistant/paths.ts";
import { AssistantRuntime } from "../src/extensions/assistant/runtime.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-runtime-"));
	dirs.push(dir);
	const runtime = new AssistantRuntime({ agentDir: dir, cwd: dir });
	return { dir, runtime };
}

describe("assistant runtime", () => {
	it("reloads settings when settings.json changes", () => {
		const { dir, runtime } = setup();
		// The constructor creates the default file.
		expect(runtime.settings.tickMinutes).toBe(15);
		writeFileSync(getSettingsPath(dir), JSON.stringify({ tickMinutes: 9 }));
		expect(runtime.settings.tickMinutes).toBe(9);
		runtime.close();
	});

	it("keeps the last good settings when an edit is invalid", () => {
		const { dir, runtime } = setup();
		expect(runtime.settings.tickMinutes).toBe(15);
		writeFileSync(getSettingsPath(dir), "{ broken");
		expect(runtime.settings.tickMinutes).toBe(15);
		expect(runtime.settingsErrors.join("\n")).toContain("settings.json");
		runtime.close();
	});

	it("reloads models when models.json changes", () => {
		const { dir, runtime } = setup();
		expect(runtime.models().portrait.auto).toBe(true);
		writeFileSync(modelsPath(dir), JSON.stringify({ portrait: { auto: false } }));
		expect(runtime.models().portrait.auto).toBe(false);
		runtime.close();
	});

	it("recreates the MCP caller when mcp.json changes", () => {
		const { dir, runtime } = setup();
		writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { alpha: { command: "true" } } }));
		const first = runtime.mcp();
		expect(first.enabledServers()).toEqual(["alpha"]);
		writeFileSync(
			join(dir, "mcp.json"),
			JSON.stringify({ mcpServers: { beta: { command: "true" }, gamma: { command: "true" } } }),
		);
		const second = runtime.mcp();
		expect(second).not.toBe(first);
		expect(second.enabledServers().sort()).toEqual(["beta", "gamma"]);
		runtime.close();
	});
});
