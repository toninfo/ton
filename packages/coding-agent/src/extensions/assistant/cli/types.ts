import type { AssistantService } from "../service.ts";

export interface AssistantCommandOptions {
	cwd: string;
	agentDir: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
	/** Tests inject these. */
	service?: AssistantService;
}

/** The printer every command writes through: JSON when `--json` is set, the human text otherwise. */
export type CommandOutput = (value: unknown, human: () => string) => void;
