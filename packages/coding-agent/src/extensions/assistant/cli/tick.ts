import { loadMockFixture } from "../mock.ts";
import type { AssistantService } from "../service.ts";
import { runTick } from "../tick.ts";
import { parse, parseNow, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";
import { formatTick } from "./view.ts";

export async function runTickCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		mock: "value",
		now: "value",
		force: "flag",
		trigger: "value",
	});
	const now = parseNow(parsed);
	const mockPath = text(parsed, "mock");
	const force = parsed.values.has("force");
	const trigger = text(parsed, "trigger") ?? (mockPath ? "mock" : "manual");
	if (mockPath === undefined) {
		const output = await service.tick(trigger, now, { force });
		out(output, () => formatTick(output, now));
		return output.exit_code;
	}
	// `--mock` replaces sources and triage: desktops and tests run without MCP or a model.
	const fixture = loadMockFixture(mockPath, now);
	const output = await runTick({
		agentDir: service.agentDir,
		store: service.store,
		settings: service.settings,
		now,
		trigger,
		force,
		probe: async () => [],
		snapshots: fixture.snapshots,
		completer: () => service.getCompleter(),
		mockTriage: fixture.triage,
	});
	out(output, () => formatTick(output, now));
	return output.exit_code;
}
