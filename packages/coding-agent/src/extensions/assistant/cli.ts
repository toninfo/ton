/**
 * `ton assistant`: the proactive assistant's command line. The desktop shell and the TUI only use
 * these commands; this process is the only writer of state.db. Contract: docs/assistant/DESIGN.md §8.
 *
 * With `--json`, stdout carries one JSON line and nothing else; logs go to stderr.
 */

import chalk from "chalk";
import { dispatch } from "./cli/dispatch.ts";
import { HELP } from "./cli/help.ts";
import type { AssistantCommandOptions } from "./cli/types.ts";
import { AssistantError, AssistantService } from "./service.ts";
import { EXIT_FATAL } from "./tick.ts";

export type { AssistantCommandOptions } from "./cli/types.ts";

/** `ton doctor`: the same report as `ton assistant doctor`. */
export async function runDoctorCommand(args: string[], options: AssistantCommandOptions): Promise<number> {
	return runAssistantCommand(["doctor", ...args], options);
}

export async function runAssistantCommand(args: string[], options: AssistantCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [command, ...rest] = args;
	if (command === undefined || command === "help" || command === "--help" || command === "-h") {
		log(HELP);
		return 0;
	}
	const json = rest.includes("--json");
	let service: AssistantService | undefined;
	try {
		service = options.service ?? new AssistantService({ agentDir: options.agentDir, cwd: options.cwd });
		for (const message of service.settingsErrors) error(`settings.json: ${message}`);
		return await dispatch(command, rest, service, log, json);
	} catch (caught) {
		const message = caught instanceof Error ? caught.message : String(caught);
		if (json) log(JSON.stringify({ schema: 1, error: message }));
		error(chalk.red(`Error: ${message}`));
		return caught instanceof AssistantError ? caught.exitCode : EXIT_FATAL;
	} finally {
		if (!options.service) await service?.close();
	}
}
