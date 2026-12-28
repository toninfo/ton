/** Shared state and options for one tick pipeline run. */

import { formatLocalIso } from "../../time.ts";
import type { AssistantModels } from "../models.ts";
import type { ShuiTaskAgentRunner } from "../shui-task-agent.ts";
import type { AssistantStore } from "../store.ts";
import type { TriageDecision } from "../triage.ts";
import type { AssistantSettings, ProbeSummary, SourceSnapshot } from "../types.ts";

export const EXIT_OK = 0;
export const EXIT_FATAL = 1;
export const EXIT_DEGRADED = 2;
export const EXIT_SKIPPED = 3;

export const PAUSED_KEY = "paused_until";

/** Triage replaced by a fixed answer (`--mock`). `accept_all` reports every candidate as is. */
export type MockTriage = "accept_all" | TriageDecision;

export interface TickOptions {
	agentDir: string;
	store: AssistantStore;
	settings: AssistantSettings;
	now: Date;
	trigger: string;
	/** Ignore pause, quiet hours, minimum gap, daily cap and cooldown. */
	force?: boolean;
	/** Runs every source for this tick; tests and `--mock` supply snapshots directly. */
	probe: () => Promise<SourceSnapshot[]>;
	/** Precomputed snapshots (`--mock`); replaces `probe` when present. */
	snapshots?: SourceSnapshot[];
	/** 调用方已判定本机不是 tick leader；直接跳过。 */
	skipReason?: string;
	/** 已由 fleet 租约判定单活；不再使用旧的 mirror SSH 角色门。 */
	fleetManaged?: boolean;
	/** Tests inject a fake task-agent turn; production runs a one-shot pi AgentSession per triage call. */
	agentRunner?: ShuiTaskAgentRunner;
	/** Runtime config snapshot; tests and `--mock` may omit it and read models.json directly. */
	models?: () => AssistantModels;
	mockTriage?: MockTriage;
}

export interface TickContext {
	options: TickOptions;
	store: AssistantStore;
	settings: AssistantSettings;
	now: Date;
	runId: number;
	startedAt: string;
	/** Per-source probe summary, written to the run row and the output. */
	probes: Record<string, ProbeSummary>;
	degraded: string[];
	modelCalls: number;
	truncated: boolean;
	fallback: boolean;
	reason: string;
	errorText: string | null;
}

export function createTickContext(options: TickOptions, runId: number): TickContext {
	return {
		options,
		store: options.store,
		settings: options.settings,
		now: options.now,
		runId,
		startedAt: formatLocalIso(options.now),
		probes: {},
		degraded: [],
		modelCalls: 0,
		truncated: false,
		fallback: false,
		reason: "",
		errorText: null,
	};
}
