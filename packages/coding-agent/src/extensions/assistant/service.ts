import { hostname } from "node:os";
import { killProcessTree } from "../../utils/shell.ts";
import { ensureTickLeader } from "../fleet/leases.ts";
import { loadMemoryConfig } from "../memory/config.ts";
import {
	DAY,
	formatLocalIso,
	HOUR,
	inQuietHours,
	parseDuration,
	startOfLocalDay,
	toOutput,
	toStored,
} from "../time.ts";
import { type ActionResult, AGENT_HEARTBEAT_STALE_MS, runAction, runningAgent } from "./actions.ts";
import { type CodingAgentInfo, resolveCodingAgent } from "./agents.ts";
import {
	type ApprovalRule,
	addApprovalRule,
	approvalRuleDraftFromItem,
	recordApprovalRuleUse,
} from "./approval-rules.ts";
import { spawnDetachedAuto } from "./auto.ts";
import { clearAutoRunHandle, readAutoRunHandle } from "./auto-run.ts";
import { type ChatQuestionResolution, postItemResult, reconcileOpenQuestions, resolveItemQuestions } from "./chat.ts";
import { DOWNRANK_WINDOW_DAYS, downrankedStreams } from "./downrank.ts";
import { duplicateInFlight, duplicateSummary } from "./duplicates.ts";
import { recordExperience } from "./experience.ts";
import {
	AUTO_BLOCKED_FOLLOWUP_DELAYS_MS,
	AUTO_BLOCKED_FOLLOWUP_LIMIT,
	type AutoFollowupPlan,
	autoFollowupCount,
	parseFollowUpTime,
	recordAutoFollowup,
} from "./followup.ts";
import { ghRunList } from "./github-runs.ts";
import { autoSettleHandledWechatItems } from "./handled-elsewhere.ts";
import { acquireNamedLock, inspectWorkspaceLock } from "./locks.ts";
import { runMaintenance } from "./maintenance.ts";
import { maintenanceHealth } from "./maintenance-health.ts";
import type { McpCaller } from "./mcp.ts";
import { requestMomentRefresh } from "./moment.ts";
import { runMoodCheck } from "./mood.ts";
import { occurrenceSummaries } from "./occurrences.ts";
import { autoKindOf } from "./policy/auto.ts";
import { portraitMoodCooldownDue, refreshPortrait } from "./portrait.ts";
import { markPortraitRefreshFailed, portraitRetryBlocked } from "./portrait-flags.ts";
import { profileStatus } from "./profile/analyze.ts";
import { resolveWorkspace } from "./repo-match.ts";
import { AssistantRuntime } from "./runtime.ts";
import { readPrefs } from "./settings.ts";
import type { ShuiMaintenanceRunner } from "./shui-maintenance.ts";
import type { ShuiTaskAgentRunner } from "./shui-task-agent.ts";
import { callResolve } from "./sources/contract.ts";
import { cachedResolvableServers, type Discovery, discoverSources, sourceServers } from "./sources/discover.ts";
import { runSources } from "./sources/index.ts";
import { KB_SERVER } from "./sources/kb.ts";
import { MEMORY_SERVER, resolveMemoryWriter } from "./sources/memory.ts";
import { zentaoBaseFromUrl } from "./sources/zentao.ts";
import {
	activitySummaryEvents,
	eventWithTwins,
	latestBeatInWindow,
	latestVerifiedInWindow,
	listActivityFeed,
	nextLaunchBoundary,
	visibleActivityAnchors,
} from "./store/activity.ts";
import { flowItemsByRef } from "./store/flow.ts";
import {
	latestAutoHandleEvent,
	latestBeatAt,
	latestLaunchEvent,
	latestLaunchedEvent,
	latestLaunchedEventId,
} from "./store/launch.ts";
import { maxEventId, moodEventsSince } from "./store/mood.ts";
import { latestPendingApprovalNote } from "./store/notes.ts";
import { ackStatesSince, mutedKindsSince, notificationsPerDay } from "./store/stats.ts";
import type { Actor, AssistantStore, EventRow, RunRow } from "./store.ts";
import { addSuppression, ruleFromDismissal } from "./suppress.ts";
import { EXIT_DEGRADED, EXIT_SKIPPED, type MockTriage, pausedUntil, runTick, setPause } from "./tick.ts";
import { adaptiveTickMinutesForStore } from "./tick-cadence.ts";
import { buildWorkTrace } from "./trace-work.ts";
import {
	type AckState,
	type ActionKind,
	AGENT_NOTE_STATUSES,
	type AgentNoteStatus,
	type AssistantSettings,
	CLOSED_STATES,
	type ItemRow,
	type ItemState,
	type ItemView,
	type SourceSnapshot,
	type TickOutput,
} from "./types.ts";
import { isRecord, str } from "./util.ts";
import { normalizeVerificationChecks, verificationFollowupText } from "./verify.ts";
import { isFlowUpdateItem, parsePayload, toView } from "./view.ts";

export interface ServiceOptions {
	agentDir: string;
	cwd: string;
	/** Tests inject these. */
	runtime?: AssistantRuntime;
	store?: AssistantStore;
	agentRunner?: ShuiTaskAgentRunner;
	mcp?: McpCaller;
	launch?: (command: string, args: string[]) => void;
	/** Tests inject this; production starts the detached auto-item runner. */
	spawnAuto?: (itemId: string) => void;
	/** Tests inject a fixed registry so agent availability does not depend on the host PATH. */
	agents?: CodingAgentInfo[];
	/** Tests inject the mood maintenance turn; production runs Shui's maintenance agent. */
	moodAgentTurn?: ShuiMaintenanceRunner;
}

/** A dispatched agent run (the attempt count), regardless of whether it later succeeded. */
function isLaunchedAutoEvent(event: EventRow): boolean {
	if (event.action !== "auto_handle" && event.action !== "act_open_zentao") return false;
	if (!event.detail) return false;
	try {
		return (JSON.parse(event.detail) as { result?: string }).result === "launched";
	} catch {
		return false;
	}
}

/** A wrapper that never got the workspace lock; it must not consume an attempt. */
function isQueuedNote(event: EventRow): boolean {
	if (event.action !== "agent_note" || !event.detail) return false;
	try {
		return (JSON.parse(event.detail) as { queued?: boolean }).queued === true;
	} catch {
		return false;
	}
}

/** One tick never starts more automatic actions than this; the rest wait for the next tick. */
const MOOD_CHECK_AT = "mood_check_at";
const MOOD_EVENT_ID = "mood_event_id";
const MOOD_FAILURE_KEY = "mood_failures";
/** Do not ask the local mood model more often than this. */
const MOOD_CHECK_GAP_MS = 10 * 60_000;
const MOOD_RETRY_DELAY_MS = 15 * 60_000;
const MOOD_MAX_FAILURES = 3;

function moodRetryPending(store: AssistantStore, now: Date): boolean {
	const raw = store.getCursor(MOOD_FAILURE_KEY);
	if (!raw) return false;
	try {
		const parsed = JSON.parse(raw) as { next_at?: unknown };
		return typeof parsed.next_at === "number" && parsed.next_at > now.getTime();
	} catch {
		return false;
	}
}

function markMoodFailed(store: AssistantStore, now: Date): { failures: number; gaveUp: boolean } {
	let failures = 0;
	try {
		const parsed = JSON.parse(store.getCursor(MOOD_FAILURE_KEY) ?? "{}") as { count?: unknown };
		if (typeof parsed.count === "number" && Number.isSafeInteger(parsed.count) && parsed.count >= 0) {
			failures = parsed.count;
		}
	} catch {
		// Corrupt retry state starts a fresh retry budget.
	}
	failures += 1;
	if (failures >= MOOD_MAX_FAILURES) {
		store.deleteCursor(MOOD_FAILURE_KEY);
		return { failures, gaveUp: true };
	}
	store.setCursor(
		MOOD_FAILURE_KEY,
		JSON.stringify({ count: failures, next_at: now.getTime() + MOOD_RETRY_DELAY_MS }),
		now,
	);
	return { failures, gaveUp: false };
}
const AUTO_HANDLE_PER_TICK = 3;
/** Wall-clock budget for the automatic pass, so a slow model cannot stall the tick. */
const AUTO_HANDLE_BUDGET_MS = 25_000;
/** Drafts use a tighter model timeout than triage for the same reason. */
const AUTO_DRAFT_TIMEOUT_MS = 20_000;
/** Values `result` (and `kind`) take in `auto_handle` / `act_*` event details. */
const ACTIVITY_RESULTS = ["draft", "launched", "manual", "failed", "skipped"] as const;
const AGENT_NOTE_MAX_CHARS = 2000;
/**
 * A run row without `finished_at` younger than this is the tick that is writing right now and must
 * not be deleted. Older unfinished rows are leftovers of a crash or `kill -9` and can go.
 */
const RUN_LIVE_MS = 10 * 60_000;
/** One `delete` (or batch `ack`) command handles at most this many ids. */
const BULK_MAX_IDS = 200;

export class AssistantError extends Error {
	readonly exitCode: number;
	constructor(message: string, exitCode = 1) {
		super(message);
		this.name = "AssistantError";
		this.exitCode = exitCode;
	}
}

/** The inbox lists every open item; snoozed/muted ones stay here and only stop bubbling. */
const INBOX_STATES: readonly ItemState[] = ["reported", "working", "later", "muted", "ignored"];

export interface AckOptions {
	state: AckState;
	/** Duration text (`2h`, `3d`, `tomorrow`); defaults from settings. */
	for?: string;
	reason?: string;
	actor: Actor;
	now: Date;
}

export class AssistantService {
	readonly agentDir: string;
	readonly cwd: string;
	readonly runtime: AssistantRuntime;
	readonly store: AssistantStore;
	private readonly spawnAuto: (itemId: string) => void;
	private launch: ((command: string, args: string[]) => void) | undefined;
	private readonly agents: CodingAgentInfo[] | undefined;
	private readonly moodAgentTurn: ShuiMaintenanceRunner | undefined;

	constructor(options: ServiceOptions) {
		this.agentDir = options.agentDir;
		this.cwd = options.cwd;
		this.runtime =
			options.runtime ??
			new AssistantRuntime({
				agentDir: options.agentDir,
				cwd: options.cwd,
				...(options.store ? { store: options.store } : {}),
				...(options.mcp ? { mcp: options.mcp } : {}),
				...(options.agentRunner ? { agentRunner: options.agentRunner } : {}),
			});
		this.store = this.runtime.store;
		this.launch = options.launch;
		this.agents = options.agents;
		this.moodAgentTurn = options.moodAgentTurn;
		this.spawnAuto = options.spawnAuto ?? ((itemId: string) => spawnDetachedAuto(this.agentDir, itemId));
	}

	/** Current settings snapshot; edits apply on the next read without restarting the process. */
	get settings(): AssistantSettings {
		return this.runtime.settings;
	}

	get settingsErrors(): string[] {
		return this.runtime.settingsErrors;
	}

	mcp(): McpCaller {
		return this.runtime.mcp();
	}

	/** Zentao UI base from the zentao MCP server's own endpoint; there is no separate setting. */
	private zentaoBase(server: string): string | undefined {
		return zentaoBaseFromUrl(this.mcp().serverUrl?.(server));
	}

	getAgentRunner(): ShuiTaskAgentRunner {
		return this.runtime.agentRunnerFor();
	}

	async close(): Promise<void> {
		await this.runtime.close();
	}

	requireItem(ref: string): ItemRow {
		const item = this.store.resolveItemId(ref);
		if (!item) throw new AssistantError(`no item "${ref}"`);
		return item;
	}

	/** Everything except `trace` and `delete` refuses a deleted card: there is nothing to act on. */
	private requireMutableItem(ref: string): ItemRow {
		const item = this.requireItem(ref);
		if (item.state === "deleted") throw new AssistantError(`item "${ref}" was deleted`);
		return item;
	}

	/** Mark the pending inbox as seen (called when the user opens the inbox page). */
	markInboxRead(now: Date): void {
		this.store.markInboxRead(now);
	}

	inbox(query?: string): { schema: 1; items: ItemView[]; counts: Record<string, number> } {
		const resolvable = new Set([...cachedResolvableServers(this.agentDir), MEMORY_SERVER]);
		const q = query?.trim().toLowerCase();
		const all = this.store.listByStates(INBOX_STATES);
		// Notifications with a task ref are flow updates: they belong on the bubble card, not as
		// separate inbox rows. Standalone notifications (no ref) stay in the inbox.
		const visible = all.filter((item) => !isFlowUpdateItem(item));
		const items = visible
			.map((item) => ({ ...toView(item), resolvable: resolvable.has(item.server) }))
			.filter(
				(item) =>
					!q ||
					item.id.toLowerCase().includes(q) ||
					[item.title, item.why, item.context, item.source_label].some((text) =>
						(text ?? "").toLowerCase().includes(q),
					),
			);
		const duplicateRows = this.store.listDuplicatesFor(items.map((item) => item.id));
		const verificationFailed = this.store.latestVerificationFailures(items.map((item) => item.id));
		const occurrences = occurrenceSummaries(this.store, new Date());
		const merged = items.map((item) => {
			const rows = duplicateRows.get(item.id);
			const summary = rows && rows.length > 0 ? duplicateSummary(rows) : undefined;
			const failure = verificationFailed.get(item.id);
			const failed = Boolean(failure) && item.needs_answer;
			const stream = occurrences.get(item.id);
			if (!summary && !failed && !stream) return item;
			return {
				...item,
				...(failed ? { verification_failed: true } : {}),
				...(failed && failure?.checks.length ? { verification_checks: failure.checks } : {}),
				...(summary ? { duplicate_count: summary.count, duplicate_latest: summary.latest } : {}),
				...(stream ? { occurrence_count: stream.count, occurrence_previous_at: stream.previousAt } : {}),
			};
		});
		return { schema: 1, items: merged, counts: this.store.visibleCounts() };
	}

	history(limit: number, offset = 0, query?: string): ItemView[] {
		return this.store.listHistory(limit, offset, query).map(toView);
	}

	/** Recent notification history for one task/flow, newest last. */
	flow(ref: string, limit = 20): Record<string, unknown> {
		const task = this.store.resolveItemId(ref);
		const flowRef = task?.id ?? ref;
		const rows = flowItemsByRef(this.store.db, flowRef, Math.max(1, Math.min(limit, 50)));
		const entries = rows.reverse().map((row) => {
			let payload: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(row.payload) as unknown;
				if (isRecord(parsed)) payload = parsed;
			} catch {
				// Keep the fallback body.
			}
			return {
				id: row.id,
				title: row.title,
				body: str(payload.body) || row.why,
				kind: str(payload.kind) || "notice",
				ts: toOutput(row.first_seen_at) ?? row.first_seen_at,
			};
		});
		return {
			schema: 1,
			ref: flowRef,
			flow_title: task?.title ?? "",
			needs_approval: task?.needs_approval === 1,
			needs_answer: task?.needs_answer === 1,
			entries,
		};
	}

	/**
	 * One probe/triage round: the same work the desktop shell runs on its timer, the daemon's loop,
	 * the TUI `/tick` and `--mock`. Tests and mock fixtures may inject snapshots/triage; the post
	 * stages (verify/auto/mood/reconcile) still run so every caller exercises the same pipeline.
	 */
	async tick(
		trigger: string,
		now: Date,
		options: { force?: boolean; snapshots?: SourceSnapshot[]; mockTriage?: MockTriage } = {},
	): Promise<TickOutput> {
		const lock = await acquireNamedLock(this.agentDir, "tick", { trigger }, 0, 10 * 60_000);
		if (!lock) return this.skippedTick(trigger, now, "another tick is running");
		try {
			let skipReason: string | undefined;
			const fleetManaged = Boolean(loadMemoryConfig(this.agentDir).repo);
			if (this.settings.enabled && fleetManaged) {
				const leadership = await ensureTickLeader(this.agentDir, now.getTime());
				if (!leadership.leader) skipReason = `standby: ${leadership.note}`;
			}
			const mcp = this.mcp();
			let discovery: Promise<Discovery> | undefined;
			const getDiscovery = () => {
				if (!discovery) discovery = discoverSources(this.agentDir, mcp, this.settings.maxProbeMs);
				return discovery;
			};
			const output = await runTick({
				agentDir: this.agentDir,
				store: this.store,
				settings: this.settings,
				now,
				trigger,
				force: options.force,
				probe: async () => runSources(mcp, await getDiscovery(), this.settings, this.agentDir, now),
				agentRunner: this.getAgentRunner(),
				models: () => this.runtime.models(),
				...(options.snapshots ? { snapshots: options.snapshots } : {}),
				...(options.mockTriage ? { mockTriage: options.mockTriage } : {}),
				skipReason,
				fleetManaged,
			});
			const runStage = async (stage: string, run: () => void | Promise<void>): Promise<void> => {
				try {
					await run();
				} catch (error) {
					output.degraded.push(stage);
					if (output.exit_code === 0) output.exit_code = EXIT_DEGRADED;
					this.store.event({
						now,
						actor: "system",
						action: "tick_stage_error",
						runId: output.run_id,
						detail: { stage, error: error instanceof Error ? error.message : String(error) },
					});
				}
			};
			await runStage("verify", async () => {
				await this.verifyPending(now);
			});
			await runStage("auto", async () => {
				output.model_calls += await this.autoHandle(output, now);
			});
			await runStage("mood", async () => {
				output.model_calls += await this.updateMood(output, now);
			});
			await runStage("reconcile", async () => {
				await this.reconcileLaunches(now);
			});
			await runStage("chat", async () => {
				await this.reconcileChatQuestions(now);
			});
			await runStage("maintenance", () => {
				runMaintenance(this.store, now, { agentDir: this.agentDir });
			});
			await runStage("resolvable", () => {
				if (!output.batch) return;
				const resolvable = cachedResolvableServers(this.agentDir);
				output.batch.items = output.batch.items.map((item) => ({
					...item,
					resolvable: resolvable.has(item.server),
				}));
			});
			return output;
		} finally {
			lock.release();
		}
	}

	private skippedTick(trigger: string, now: Date, reason: string): TickOutput {
		const stamp = formatLocalIso(now);
		return {
			schema: 1,
			run_id: 0,
			started_at: stamp,
			finished_at: stamp,
			trigger,
			probes: {},
			model_calls: 0,
			decision: "silent",
			reason,
			batch: null,
			degraded: [],
			exit_code: EXIT_SKIPPED,
			pending: this.store.visibleCounts().pending,
		};
	}

	/**
	 * Immediate self updates: the daily review still owns the full self model, but an emotional
	 * event (a new message, a user correction, a failed agent run) should also refresh the
	 * narrative and portrait sooner. Shui's maintenance agent writes only mood/narrative.
	 */
	private async updateMood(output: TickOutput, now: Date): Promise<number> {
		const models = this.runtime.models();
		if (moodRetryPending(this.store, now)) return 0;
		const lastAt = this.store.getCursor(MOOD_CHECK_AT);
		if (lastAt && now.getTime() - Date.parse(lastAt) < MOOD_CHECK_GAP_MS) return 0;
		const cursor = this.store.getCursor(MOOD_EVENT_ID);
		const maxRow = maxEventId(this.store.db);
		if (cursor === undefined) {
			// Do not react to the historical backlog on first run.
			this.store.setCursor(MOOD_EVENT_ID, String(maxRow?.id ?? 0), now);
			this.store.setCursor(MOOD_CHECK_AT, now.toISOString(), now);
			this.store.deleteCursor(MOOD_FAILURE_KEY);
			return 0;
		}
		const events = moodEventsSince(this.store.db, Number(cursor));
		if (events.length === 0) {
			this.store.setCursor(MOOD_CHECK_AT, now.toISOString(), now);
			this.store.deleteCursor(MOOD_FAILURE_KEY);
			return 0;
		}
		const batchMaxId = Math.max(...events.map((event) => event.id));
		const lines = events.slice(0, 12).map((event) => {
			const detail = (event.detail ?? "").replace(/\s+/g, " ").slice(0, 180);
			return `- ${event.actor}/${event.action}${detail ? `: ${detail}` : ""}`;
		});
		const context = [
			output.batch?.items.length
				? `这一轮提醒：\n${output.batch.items.map((item) => `- ${item.title}${item.why ? ` — ${item.why}` : ""}`).join("\n")}`
				: "",
			output.reason ? `判断：${output.reason}` : "",
		]
			.filter(Boolean)
			.join("\n");
		const result = await runMoodCheck({
			agentDir: this.agentDir,
			now,
			events: lines,
			context,
			timeoutMs: 45_000,
			...(this.moodAgentTurn ? { agentTurn: this.moodAgentTurn } : {}),
		});
		if (!result.ok) {
			const retry = markMoodFailed(this.store, now);
			if (retry.gaveUp) {
				this.store.setCursor(MOOD_EVENT_ID, String(batchMaxId), now);
				this.store.setCursor(MOOD_CHECK_AT, now.toISOString(), now);
			}
			return result.calls;
		}
		this.store.deleteCursor(MOOD_FAILURE_KEY);
		this.store.setCursor(MOOD_EVENT_ID, String(batchMaxId), now);
		this.store.setCursor(MOOD_CHECK_AT, now.toISOString(), now);
		const moodChanged = Boolean(result.mood) && result.mood !== result.previousMood;
		if (result.narrativeChanged) {
			this.store.event({
				now,
				actor: "system",
				action: "self_update",
				runId: output.run_id,
				detail: { mood: result.mood ?? "", reason: result.reason ?? "" },
			});
		}
		// Mood updates stay responsive; the tool usually queues the future moment itself. Keep this
		// fallback for custom/injected mood turns that only return the result.
		if ((moodChanged || result.narrativeChanged) && result.momentRefresh && !result.momentScheduled) {
			requestMomentRefresh(this.agentDir, {
				now,
				reason: "mood",
				...(result.momentAfterMinutes !== undefined ? { afterMinutes: result.momentAfterMinutes } : {}),
			});
		}
		if (!moodChanged || !result.mood) return result.calls;
		this.store.event({
			now,
			actor: "system",
			action: "mood_change",
			runId: output.run_id,
			detail: { from: result.previousMood ?? "", to: result.mood, reason: result.reason ?? "" },
		});
		if (!models.portrait.auto) return result.calls;
		// A mood change no longer forces a full avatar redraw on every tick; the daily fallback
		// still refreshes the portrait, and explicit shui_look requests bypass this cooldown.
		if (portraitRetryBlocked(this.agentDir, now)) return result.calls;
		if (!portraitMoodCooldownDue(this.agentDir, now)) return result.calls;
		const portrait = await refreshPortrait(this.agentDir, { now, reason: "mood", mood: result.mood });
		const retry = portrait.ok
			? undefined
			: markPortraitRefreshFailed(this.agentDir, portrait.error ?? "未知错误", now);
		this.store.event({
			now,
			actor: "system",
			action: portrait.ok ? "portrait_refresh" : "portrait_error",
			runId: output.run_id,
			detail: {
				mood: result.mood,
				url: portrait.url ?? "",
				error: portrait.error ?? "",
				...(retry ? { retry } : {}),
			},
		});
		return result.calls;
	}

	/**
	 * User 2026-12-28: all incoming requests go through one generic auto flow. Triage marks items
	 * the assistant can confidently handle as `agent`; that agent investigates and completes or
	 * replies end-to-end (including low-risk internal mail), or stops to ask when unsure. `draft`
	 * remains only for replies the user must personally handle.
	 *
	 * Returns the model calls it made, so the tick output and run row stay accurate.
	 */
	async autoHandle(output: TickOutput, now: Date): Promise<number> {
		if (!this.settings.autoHandle) return 0;
		let used = 0;
		const deadline = Date.now() + AUTO_HANDLE_BUDGET_MS;
		const settings = {
			...this.settings,
			maxTriageMs: Math.min(this.settings.maxTriageMs, AUTO_DRAFT_TIMEOUT_MS),
		};
		let handled = 0;
		for (const item of this.autoTargets(output)) {
			if (handled >= AUTO_HANDLE_PER_TICK || Date.now() > deadline) break;
			const kind = autoKindOf(item);
			if (kind === "none") continue;
			const payload = parsePayload(item);
			const observed = str(payload.observedAt) || item.first_seen_at;
			// Reopened rows keep their identity, but the previous occurrence's attempts, notes and
			// dedupe records must not hold this occurrence back.
			const allEvents = this.store.eventsForItem(item.id);
			let occurrenceStart = 0;
			for (let index = allEvents.length - 1; index >= 0; index -= 1) {
				if (allEvents[index]?.action === "reopen") {
					occurrenceStart = index + 1;
					break;
				}
			}
			const events = allEvents.slice(occurrenceStart);
			const launches = events.filter(isLaunchedAutoEvent);
			const queued = events.filter(isQueuedNote).length;
			const lastLaunch = launches.at(-1);
			const lastNote = lastLaunch ? this.store.notesForItem(item.id, lastLaunch.id).at(-1) : undefined;
			const lastNoteDetail = lastNote ? parseDetail(lastNote.detail) : {};
			const noteStatus = lastNote ? str(lastNoteDetail.status) : undefined;
			if (kind === "agent") {
				// A running agent, a queued verification, and a question for the user each own the
				// item until they resolve; only `failed` (or a crashed run reclaimed by the tick)
				// may be retried.
				if (item.state === "working") continue;
				if (duplicateInFlight(this.store, item)) continue;
				let autoFollowup = false;
				if (noteStatus === "blocked" || noteStatus === "waiting_user" || noteStatus === "verifying") {
					const followup = events.filter((event) => event.action === "auto_followup").at(-1);
					const detail = followup ? parseDetail(followup.detail) : {};
					const dueAt = Date.parse(str(detail.at));
					const reason = str(detail.reason);
					const afterLaunch = Boolean(followup && (!lastLaunch || followup.id > lastLaunch.id));
					const matches =
						reason === "verification"
							? lastNoteDetail.verified === true
							: reason === "blocked" && noteStatus === "blocked";
					const due = afterLaunch && matches && Number.isFinite(dueAt) && dueAt <= now.getTime();
					if (!due) continue;
					autoFollowup = true;
				}
				// CI gets one extra retry; a Zentao item opens a terminal for the user, so it is
				// dispatched once rather than reopening windows on every wrapper failure.
				const maxAttempts = payload.origin === "github-actions" ? 3 : payload.origin === "zentao" ? 1 : 2;
				// A launch that never got the workspace lock was queued, not attempted. A due
				// automatic follow-up has its own bounded count (scheduled on the note), so it can
				// continue past the ordinary attempt cap.
				if (!autoFollowup && Math.max(0, launches.length - queued) >= maxAttempts) continue;
				const workspace = resolveWorkspace(this.settings, payload, `${item.title}\n${item.context ?? ""}`);
				if (workspace && inspectWorkspaceLock(this.agentDir, workspace.path)) continue;
			}
			if (
				kind === "draft" &&
				events.some((event) => event.action === "auto_handle" && autoDraftObserved(event) === observed)
			) {
				continue;
			}
			// Contract items triage marked `agent`: let a detached ton prompt do or prepare the local
			// work. Zentao keeps its specialised terminal dispatch below.
			const genericAgent =
				item.auto_kind === "agent" || payload.origin === "github-actions" || payload.allow_publish === true;
			if (kind === "agent" && genericAgent && payload.origin !== "zentao") {
				try {
					this.spawnAuto(item.id);
					this.store.transaction(() => {
						this.store.event({
							now,
							actor: "system",
							action: "auto_handle",
							itemId: item.id,
							runId: output.run_id,
							detail: {
								kind,
								ok: true,
								observed,
								result: "launched",
								message: "已交给本地代理完成或准备",
							},
						});
						this.store.setState(item.id, { to: "working", now, actor: "system", reason: "auto_handle" });
					});
					handled++;
				} catch (error) {
					this.store.event({
						now,
						actor: "system",
						action: "auto_handle",
						itemId: item.id,
						runId: output.run_id,
						detail: { kind, ok: false, observed, result: "failed", message: String(error) },
					});
				}
				continue;
			}
			let calls = 0;
			let result: ActionResult;
			try {
				result = await runAction(item, kind === "agent" ? "open_zentao" : "reply_draft", {
					store: this.store,
					settings,
					now,
					agentDir: this.agentDir,
					zentaoBase: this.zentaoBase(item.server),
					auto: true,
					agentRunner: async (turnOptions) => {
						calls++;
						return this.getAgentRunner()(turnOptions);
					},
					launch: this.launch,
					agents: this.agents,
				});
			} catch (error) {
				// A model or host failure must not take the whole tick down; record it and move on.
				result = {
					ok: false,
					action: kind === "agent" ? "open_zentao" : "reply_draft",
					result: "failed",
					message: `自动处理异常：${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
					failure_kind: "model_error",
				};
			}
			if (calls > 0) {
				used += calls;
				this.store.addRunModelCalls(output.run_id, calls);
			}
			this.store.transaction(() => {
				this.store.event({
					now,
					actor: "system",
					action: "auto_handle",
					itemId: item.id,
					runId: output.run_id,
					detail: {
						kind,
						ok: result.ok,
						observed,
						result: result.result,
						message: result.message,
						...(kind === "draft" && result.text ? { text: result.text } : {}),
						...(result.skip_reason ? { skip_reason: result.skip_reason } : {}),
						...(result.failure_kind ? { failure_kind: result.failure_kind } : {}),
						...(result.context
							? {
									context_messages: result.context.messages,
									context_chars: result.context.chars,
									context_sources: result.context.sources,
								}
							: {}),
					},
				});
				// "manual" means the prompt was only copied (no launch); keep the card actionable.
				if (kind === "agent" && result.ok && result.result === "launched") {
					this.store.setState(item.id, { to: "working", now, actor: "system", reason: "auto_handle" });
				}
			});
			// A skip is a local decision, not a completed unit of work. Leave the item reported so
			// the user still sees it, and do not consume the per-tick quota.
			if (result.result === "skipped") continue;
			if (!result.ok) continue;
			handled++;
		}
		return used;
	}

	/** Items this tick accepted: the reported batch plus inbox-only items recorded against the run. */
	private autoTargets(output: TickOutput): ItemRow[] {
		const ids = output.batch ? output.batch.items.map((view) => view.id) : [];
		for (const event of this.store.eventsForRun(output.run_id)) {
			if (!event.item_id) continue;
			if (event.action === "triage_accept" || event.action === "inbox_only") ids.push(event.item_id);
		}
		// Backlog: every reported item with an automatic action is eligible; the dispatch rules below
		// enforce attempt limits, user questions and running work, so enabling autoHandle gradually
		// covers the existing inbox instead of only items seen in this tick.
		for (const item of this.store.listByStates(["reported"])) {
			if (autoKindOf(item) === "none") continue;
			ids.push(item.id);
		}
		// Triage may decide a task is not worth interrupting the user, but an explicit
		// `auto-approved` task still has to be executed. Keep it out of the inbox and run it.
		for (const item of this.store.listByStates(["ignored"])) {
			if (parsePayload(item).allow_publish !== true) continue;
			ids.push(item.id);
		}
		const seen = new Set<string>();
		const items: ItemRow[] = [];
		for (const id of ids) {
			if (seen.has(id)) continue;
			seen.add(id);
			const item = this.store.getItem(id);
			if (
				item &&
				(item.state === "reported" ||
					item.state === "working" ||
					(item.state === "ignored" && parsePayload(item).allow_publish === true))
			) {
				items.push(item);
			}
		}
		return items;
	}

	/** What ton can do for this item without a click. `none` means only report it. */
	async ack(ref: string, options: AckOptions): Promise<{ item: ItemView; changed: boolean; note?: string }> {
		const item = this.requireMutableItem(ref);
		const applied = this.applyAck(item, options);
		if (!applied.changed) return { item: toView(applied.item), changed: false };
		if (options.reason === "not_mine") this.rememberNotMine(item, options.now);
		let note = applied.note;
		// 已处理回写 done；「不是我的事」回写 cancel。没有写回工具的来源保持静默。
		if (options.state === "done" && options.reason !== "false_positive") {
			const action = options.reason === "not_mine" ? "cancel" : "done";
			note = (await this.resolveItem(item, action, options.now, options.actor)).note;
		}
		await this.reconcileChatQuestions(options.now);
		return { item: toView(applied.item), changed: true, note };
	}

	/**
	 * Batch ack behind the panel's selection toolbar. Each id resolves on its own: unknown, deleted,
	 * already-in-that-state and duplicate ids land in `skipped` instead of aborting the batch, so one
	 * bad card cannot make the whole selection fail. Write-back discovery runs once for the batch,
	 * not once per item.
	 */
	async ackMany(
		refs: readonly string[],
		options: AckOptions,
	): Promise<{ acked: ItemView[]; skipped: { id: string; reason: string }[]; notes: string[] }> {
		if (refs.length > BULK_MAX_IDS) throw new AssistantError(`ack at most ${BULK_MAX_IDS} ids at once`);
		const acked: ItemView[] = [];
		const skipped: { id: string; reason: string }[] = [];
		const notes = new Set<string>();
		const seen = new Set<string>();
		const writtenBack: ItemRow[] = [];
		for (const ref of refs) {
			const item = this.store.resolveItemId(ref);
			if (!item) {
				skipped.push({ id: ref, reason: "unknown" });
				continue;
			}
			if (item.state === "deleted") {
				skipped.push({ id: item.id, reason: "deleted" });
				continue;
			}
			if (seen.has(item.id)) {
				skipped.push({ id: item.id, reason: "duplicate" });
				continue;
			}
			seen.add(item.id);
			const applied = this.applyAck(item, options);
			if (!applied.changed) {
				skipped.push({ id: item.id, reason: applied.reason ?? "unchanged" });
				continue;
			}
			acked.push(toView(applied.item));
			if (options.reason === "not_mine") this.rememberNotMine(item, options.now);
			if (options.state === "done" && options.reason !== "false_positive") writtenBack.push(item);
			else if (applied.note) notes.add(applied.note);
		}
		if (writtenBack.length > 0) {
			const discovery = await discoverSources(this.agentDir, this.mcp(), this.settings.maxProbeMs);
			const action = options.reason === "not_mine" ? "cancel" : "done";
			// Concurrent, because a slow source should cost one timeout for the batch rather than one
			// per item: the panel kills the command at 20 s and would report failure after the local
			// state changes already committed.
			const results = await Promise.all(
				writtenBack.map((item) => this.resolveItem(item, action, options.now, options.actor, discovery)),
			);
			for (const { note } of results) if (note) notes.add(note);
		}
		if (acked.length > 0) await this.reconcileChatQuestions(options.now);
		return { acked, skipped, notes: [...notes] };
	}

	/** Learn a `not_mine` dismissal as a suppression rule and a scoped experience entry. */
	private rememberNotMine(item: ItemRow, now: Date): void {
		const payload = parsePayload(item);
		const rule = ruleFromDismissal(item.server, item.title, payload);
		if (rule) {
			const added = addSuppression(this.agentDir, { ...rule, itemId: item.id });
			if (added) {
				this.store.event({
					now,
					actor: "system",
					action: "suppress",
					itemId: item.id,
					detail: { ruleId: added.id, source: added.source, repo: added.repo, peer: added.peer },
				});
			}
		}
		const refs =
			typeof payload.refs === "object" && payload.refs !== null
				? (payload.refs as Record<string, unknown>)
				: undefined;
		const peer =
			rule?.peer ??
			(typeof refs?.peer === "string" ? refs.peer : typeof refs?.session === "string" ? refs.session : undefined);
		try {
			recordExperience(this.agentDir, {
				text: peer
					? `来自 ${peer} 的消息默认不报（用户点过“不是我的事”）。`
					: `类似「${item.title}」的消息默认不报（用户点过“不是我的事”）。`,
				scope: { server: item.server, stream: item.stream, peer },
				evidence: [item.id, item.title],
				source: "not_mine",
				now,
			});
		} catch {
			// Learning must never fail the ack itself.
		}
	}

	/**
	 * The local half of an ack: validate the duration, apply the idempotence rule and write the state
	 * change. `ack` and `ackMany` share it; write-back stays with the callers because a batch scans
	 * the sources once for all items.
	 */
	private applyAck(
		item: ItemRow,
		options: AckOptions,
	): { item: ItemRow; changed: boolean; note?: string; reason?: "closed" | "waiting" } {
		const { now } = options;
		let until: Date | undefined;
		if (options.state === "later" || options.state === "muted") {
			const text =
				options.for ?? (options.state === "later" ? `${this.settings.snoozeHours}h` : `${this.settings.muteDays}d`);
			until = parseDuration(text, now);
			if (!until) throw new AssistantError(`invalid duration "${text}" (use 30m, 2h, 3d, today, tonight, tomorrow)`);
		}
		// Idempotent: repeating an ack without a new duration changes nothing.
		if (item.state === options.state && options.for === undefined) return { item, changed: false };
		// A stale card may still carry a 马上做 button after the item closed. Closed items are not
		// reopened by an ack; a new occurrence comes from the source and reopens them.
		if (CLOSED_STATES.includes(item.state)) return { item, changed: false, reason: "closed" };
		if (options.state === "working" && (item.needs_approval === 1 || item.needs_answer === 1)) {
			return { item, changed: false, reason: "waiting" };
		}
		const reason = options.reason ?? (options.state === "done" ? "user" : undefined);
		const updated = this.store.setState(item.id, {
			to: options.state,
			now,
			actor: options.actor,
			reason,
			until,
			action: "ack",
		});
		return { item: updated, changed: true };
	}

	/** Contract §14 write-back; a source refusing or timing out never blocks the local change. */
	private async resolveItem(
		item: ItemRow,
		action: "done" | "cancel",
		now: Date,
		actor: Actor,
		/** Batch callers pass the discovery they already scanned. */
		known?: Discovery,
	): Promise<{ ok: boolean; note: string }> {
		if (item.server === MEMORY_SERVER) {
			const result = await resolveMemoryWriter(this.agentDir).write(item.stream, item.item_key, action);
			this.store.event({
				now,
				actor: result.ok ? actor : "system",
				action: result.ok ? "resolve" : "resolve_failed",
				itemId: item.id,
				detail: {
					stream: item.stream,
					key: item.item_key,
					action,
					...(result.message ? { error: result.message } : {}),
				},
			});
			if (!result.ok) return { ok: false, note: `回写记忆失败：${result.message ?? ""}` };
			return { ok: true, note: action === "done" ? "已完成任务" : "已取消任务" };
		}
		const discovery = known ?? (await discoverSources(this.agentDir, this.mcp(), this.settings.maxProbeMs));
		const server = discovery.servers.find((entry) => entry.name === item.server);
		if (!server?.resolve) return { ok: true, note: "" };
		const result = await callResolve(this.mcp(), item.server, item.stream, item.item_key, action);
		this.store.event({
			now,
			actor: result.ok ? actor : "system",
			action: result.ok ? "resolve" : "resolve_failed",
			itemId: item.id,
			detail: {
				stream: item.stream,
				key: item.item_key,
				action,
				...(result.message ? { error: result.message } : {}),
			},
		});
		if (!result.ok) return { ok: false, note: `回写来源失败：${result.message ?? ""}` };
		return { ok: true, note: action === "done" ? "已回写来源" : "已通知来源取消" };
	}

	/**
	 * A launched agent that stops reporting is dead weight. The wrapper writes a heartbeat
	 * (`agent_beat`) every minute; if no heartbeat and no note arrive for
	 * `agentBeatTimeoutMinutes`, the tick writes a blocked note and hands the item back to the
	 * inbox so the dispatch rules can retry it (or the user can take over). A `progress` note is
	 * not liveness by itself: a hung process can have written one and then stopped.
	 */
	async reconcileLaunches(now: Date): Promise<number> {
		const minutes =
			this.settings.agentBeatTimeoutMinutes > 0
				? this.settings.agentBeatTimeoutMinutes
				: this.settings.agentTimeoutHours * 60;
		const timeoutMs = minutes * 60_000;
		if (!(timeoutMs > 0)) return 0;
		let flagged = 0;
		for (const item of this.store.listByStates(["working"])) {
			const launch = latestLaunchedEvent(this.store.db, item.id);
			if (!launch) continue;
			const lastNote = this.store.notesForItem(item.id, launch.id).at(-1);
			const noteStatus = lastNote ? str(parseDetail(lastNote.detail).status) : undefined;
			if (noteStatus === "done") continue;
			// A terminal note on a still-working row is an older wrapper's leftover: hand it back.
			if (noteStatus && noteStatus !== "progress") {
				this.store.setState(item.id, {
					to: "reported",
					now,
					actor: "system",
					reason: `agent_${noteStatus}`,
				});
				continue;
			}
			const beat = latestBeatAt(this.store.db, item.id, launch.id);
			const lastAlive = Math.max(
				Date.parse(launch.ts),
				beat?.at ? Date.parse(beat.at) : 0,
				lastNote ? Date.parse(lastNote.ts) : 0,
			);
			if (!Number.isFinite(lastAlive) || now.getTime() - lastAlive <= timeoutMs) continue;
			const age = Math.max(1, Math.round((now.getTime() - lastAlive) / 60_000));
			const timeoutMessage = `已 ${age} 分钟没有心跳或结果：编码代理可能已被关闭、卡住。已放回待办，可自动重试或由你接手。`;
			this.store.transaction(() => {
				this.store.event({
					now,
					actor: "system",
					action: "agent_note",
					itemId: item.id,
					runId: launch.run_id ?? undefined,
					detail: { status: "blocked", timeout: true, message: timeoutMessage },
				});
				this.store.setState(item.id, { to: "reported", now, actor: "system", reason: "agent_timeout" });
			});
			flagged += 1;
			await this.postChatItemResult(item, "blocked", timeoutMessage, undefined, now);
		}
		return flagged;
	}

	/**
	 * Close the loop after a push. `verifying` means the external signal decides, not the agent:
	 * every tick looks up the latest run of the item's workflow/branch. A success after the note
	 * closes the item; a failure makes it retryable; a run still in progress waits. Cancelled runs
	 * are ignored — CI commonly cancels a superseded run when a newer commit lands.
	 */
	async verifyPending(now: Date): Promise<number> {
		let changed = 0;
		for (const item of this.store.listByStates(["reported"])) {
			const payload = parsePayload(item);
			if (payload.origin !== "github-actions") continue;
			const repo = str(payload.repo);
			const workflow = str(payload.workflow);
			const branch = str(payload.branch);
			if (!repo || !workflow || !branch) continue;
			const launch = latestLaunchedEvent(this.store.db, item.id);
			if (!launch) continue;
			const lastNote = this.store.notesForItem(item.id, launch.id).at(-1);
			if (!lastNote || str(parseDetail(lastNote.detail).status) !== "verifying") continue;
			const noteAt = Date.parse(lastNote.ts);
			const launchedAt = Date.parse(launch.ts);
			const observedAt = Date.parse(str(payload.observedAt));
			// A run may already exist when the agent starts (the failure deferral case); use the
			// failure's own timestamp as the floor so that run still counts.
			const baseLaunch = Number.isFinite(launchedAt) ? launchedAt : observedAt;
			const since = Number.isFinite(observedAt) ? Math.min(baseLaunch, observedAt) : baseLaunch;
			const runs = ghRunList(repo, workflow, branch);
			if (!runs || runs.length === 0) continue;
			// Use the newest run created after this attempt started, skipping the run of the failed
			// commit itself. A run may be created just before the agent writes its `verifying` note,
			// which is why the floor is a timestamp, not the note time.
			const failedSha = str(payload.sha);
			const latest = runs.find((run) => {
				const created = run.createdAt ? Date.parse(run.createdAt) : Number.NaN;
				if (!Number.isFinite(created) || !Number.isFinite(since) || created < since) return false;
				return !failedSha || run.headSha !== failedSha;
			});
			if (!latest) {
				if (Number.isFinite(noteAt) && now.getTime() - noteAt > 2 * HOUR) {
					const message = "等待 CI 超过 2 小时，仍没有新提交的运行。";
					this.store.event({
						now,
						actor: "system",
						action: "agent_note",
						itemId: item.id,
						runId: launch.run_id ?? undefined,
						detail: { status: "blocked", message },
					});
					changed += 1;
					await this.postChatItemResult(item, "blocked", message, undefined, now);
				}
				continue;
			}
			if (latest.status !== "completed") {
				if (Number.isFinite(noteAt) && now.getTime() - noteAt > 2 * HOUR) {
					const message = `等待 CI 超过 2 小时仍未结束：${latest.url ?? ""}`;
					this.store.event({
						now,
						actor: "system",
						action: "agent_note",
						itemId: item.id,
						runId: launch.run_id ?? undefined,
						detail: { status: "blocked", message },
					});
					changed += 1;
					await this.postChatItemResult(item, "blocked", message, undefined, now);
				}
				continue;
			}
			if (latest.conclusion === "success") {
				const message = `CI 已通过：${workflow} @ ${branch}`;
				this.store.event({
					now,
					actor: "system",
					action: "agent_note",
					itemId: item.id,
					runId: launch.run_id ?? undefined,
					detail: { status: "done", message, evidence: latest.url ?? "" },
				});
				this.store.setState(item.id, { to: "done", now, actor: "system", reason: "ci_green" });
				changed += 1;
				await this.postChatItemResult(item, "done", message, latest.url || undefined, now);
				continue;
			}
			// `cancelled` is usually a superseded push, not a verdict; wait for the next run.
			if (latest.conclusion === "cancelled") continue;
			const failedMessage = `CI 仍未通过（${latest.conclusion ?? "unknown"}）：${latest.url ?? ""}`;
			this.store.event({
				now,
				actor: "system",
				action: "agent_note",
				itemId: item.id,
				runId: launch.run_id ?? undefined,
				detail: { status: "failed", message: failedMessage },
			});
			changed += 1;
			await this.postChatItemResult(item, "failed", failedMessage, undefined, now);
		}
		return changed;
	}

	/** Mirror a system-side terminal item result into chat; best-effort. */
	private async postChatItemResult(
		item: ItemRow,
		status: "done" | "failed" | "blocked",
		message: string,
		evidence: string | undefined,
		now: Date,
	): Promise<void> {
		if (parsePayload(item).origin === "shui-support") return;
		try {
			await postItemResult(this.agentDir, {
				itemId: item.id,
				itemTitle: item.title,
				status,
				message,
				...(evidence ? { evidence } : {}),
				now,
			});
		} catch {
			// Chat sync is best-effort; the inbox state is already recorded.
		}
	}

	/** Settle an item's open chat questions with an explicit outcome; best-effort. */
	private async settleItemQuestions(
		itemId: string,
		resolution: ChatQuestionResolution,
		now: Date,
		replyText?: string,
	): Promise<void> {
		try {
			await resolveItemQuestions(this.agentDir, {
				itemId,
				resolution,
				now,
				...(replyText ? { reply: { text: replyText } } : {}),
			});
		} catch {
			// Chat bookkeeping is best-effort; the item state is already committed.
		}
	}

	/**
	 * How an open chat question for this item should be settled now, if the item stopped waiting
	 * for a reply: approved/rejected (the user acted on an approval), deleted, or closed.
	 */
	chatQuestionResolution(ref: string, askedAt?: string): ChatQuestionResolution | undefined {
		const item = this.store.getItem(ref);
		if (!item) return "closed";
		if (item.state === "deleted") return "deleted";
		const closed = CLOSED_STATES.includes(item.state);
		const askedMs = askedAt ? Date.parse(askedAt) : Number.NaN;
		const events = this.store.eventsForItem(item.id);
		let reopenedAt = Number.NaN;
		for (const event of events) {
			if (event.action === "reopen") reopenedAt = Date.parse(event.ts);
		}
		let outcome: ChatQuestionResolution | undefined;
		for (let i = events.length - 1; i >= 0; i--) {
			const event = events[i];
			if (!event || (event.action !== "approval" && event.action !== "approval_rejected")) continue;
			const at = Date.parse(event.ts);
			if (Number.isFinite(askedMs) && Number.isFinite(at) && at < askedMs) break;
			outcome = event.action === "approval" ? "approved" : "rejected";
			break;
		}
		// A reopen starts a new occurrence; a question from the previous one is stale.
		const staleOccurrence = Number.isFinite(askedMs) && Number.isFinite(reopenedAt) && reopenedAt >= askedMs;
		if (!closed && !staleOccurrence && (item.needs_answer === 1 || item.needs_approval === 1)) return undefined;
		if (!outcome && !staleOccurrence && item.close_reason === "handled_elsewhere") return "handled";
		return outcome ?? "closed";
	}

	/** Settle chat questions whose inbox item no longer waits for a reply; best-effort. */
	async reconcileChatQuestions(now: Date): Promise<number> {
		try {
			await this.autoSettleHandledWechatItems(now);
			const result = await reconcileOpenQuestions(
				this.agentDir,
				(itemId, question) => this.chatQuestionResolution(itemId, question.at),
				now,
			);
			return result.updated;
		} catch {
			return 0;
		}
	}

	/** Close pending questions whose WeChat conversation already has the user's own reply. */
	async autoSettleHandledWechatItems(now: Date, onlyItemId?: string): Promise<number> {
		return autoSettleHandledWechatItems(this.agentDir, this.store, now, onlyItemId);
	}

	/**
	 * The user answered the agent's question. Record it and start a fresh attempt; the prompt
	 * builder includes the answer, so the agent continues instead of asking again.
	 */
	answer(ref: string, text: string, now: Date): { item: ItemView; answer: string; already?: boolean } {
		const item = this.requireMutableItem(ref);
		const answer = text.trim();
		if (!answer) throw new AssistantError("--text is required");
		if (CLOSED_STATES.includes(item.state)) {
			return { item: toView(item), answer, already: true };
		}
		this.store.transaction(() => {
			this.store.event({
				now,
				actor: "user",
				action: "answer",
				itemId: item.id,
				detail: { text: answer.slice(0, AGENT_NOTE_MAX_CHARS) },
			});
			this.store.setState(item.id, { to: "reported", now, actor: "user", reason: "user_answer" });
		});
		this.spawnAuto(item.id);
		this.store.transaction(() => {
			this.store.event({
				now,
				actor: "system",
				action: "auto_handle",
				itemId: item.id,
				detail: { kind: "agent", ok: true, result: "launched", message: "用户已回答，继续处理" },
			});
			this.store.updateItem(item.id, { needs_answer: 0 });
			this.store.setState(item.id, { to: "working", now, actor: "system", reason: "user_answer" });
		});
		return { item: toView(this.store.getItem(item.id) ?? item), answer };
	}
	/** Approve the one pending high-risk action and dispatch the item again. */
	async approve(
		ref: string,
		now: Date,
		actor: Actor = "user",
		options: { remember?: boolean; announceChat?: boolean } = {},
	): Promise<Record<string, unknown>> {
		const item = this.requireItem(ref);
		if (item.state === "deleted") throw new AssistantError("这条事项已删除，不能再执行。");
		const pending = latestPendingApprovalNote(this.store.db, item.id);
		if (!pending || item.needs_approval !== 1) {
			// A stale notification can outlive the approval it was created for. Treat the click as
			// "already handled" so the bubble can close instead of showing a failure.
			return { schema: 1, ok: true, already: true, message: "这条审批已经处理过了" };
		}
		const note = parseDetail(pending.detail);
		let remembered: ApprovalRule | undefined;
		if (options.remember) {
			remembered = addApprovalRule(this.agentDir, approvalRuleDraftFromItem(this.agentDir, item, note, actor), now);
		}
		this.store.transaction(() => {
			this.store.event({
				now,
				actor,
				action: "approval",
				itemId: item.id,
				detail: {
					scope: remembered ? "always" : "once",
					...(remembered ? { rule_id: remembered.id } : {}),
					note_id: pending.id,
					message: str(note.message),
					evidence: str(note.evidence),
				},
			});
			this.store.updateItem(item.id, {
				needs_approval: 0,
				needs_answer: 0,
				why: remembered ? "已确认，以后这类需求直接放行" : "已确认，继续执行",
			});
			this.store.setState(item.id, { to: "reported", now, actor: "system", reason: "approved" });
		});
		const decisionText = options.announceChat === false ? undefined : remembered ? "同意，以后这类直接放行" : "同意";
		await this.settleItemQuestions(item.id, "approved", now, decisionText);
		const result = await this.dispatchApproved(item.id, now, actor, "用户已确认高风险操作，继续执行");
		if (remembered) {
			return {
				...result,
				remembered_rule: {
					id: remembered.id,
					title: remembered.title,
					description: remembered.description,
				},
				message: "已确认，以后同类需求直接放行",
			};
		}
		return result;
	}

	/** Refuse the pending action; the item stays visible without re-dispatching. */
	async reject(
		ref: string,
		reason: string,
		now: Date,
		actor: Actor = "user",
		options: { announceChat?: boolean } = {},
	): Promise<Record<string, unknown>> {
		const item = this.requireItem(ref);
		if (item.needs_approval !== 1) {
			return { schema: 1, ok: true, already: true, message: "这条审批已经处理过了" };
		}
		const message = reason.trim() || "用户拒绝执行高风险操作";
		this.store.transaction(() => {
			this.store.event({
				now,
				actor,
				action: "approval_rejected",
				itemId: item.id,
				detail: { reason: message },
			});
			this.store.event({
				now,
				actor: "agent",
				action: "agent_note",
				itemId: item.id,
				detail: { status: "blocked", message: `用户拒绝：${message}` },
			});
			this.store.updateItem(item.id, { needs_approval: 0, needs_answer: 0, why: `已拒绝：${message}` });
			if (item.state === "working") {
				this.store.setState(item.id, { to: "reported", now, actor: "system", reason: "approval_rejected" });
			}
		});
		const decisionText =
			options.announceChat === false ? undefined : reason.trim() ? `拒绝：${reason.trim()}` : "拒绝";
		await this.settleItemQuestions(item.id, "rejected", now, decisionText);
		return { schema: 1, ok: true, item: toView(this.store.getItem(item.id) ?? item), message };
	}

	private async dispatchApproved(
		itemId: string,
		now: Date,
		actor: Actor,
		message: string,
	): Promise<Record<string, unknown>> {
		const item = this.store.getItem(itemId);
		if (!item) throw new AssistantError("事项已不存在");
		const payload = parsePayload(item);
		if (payload.origin === "zentao") {
			const result = await runAction(item, "open_zentao", {
				store: this.store,
				settings: this.settings,
				now,
				agentDir: this.agentDir,
				zentaoBase: this.zentaoBase(item.server),
				auto: true,
				agentRunner: this.getAgentRunner(),
				launch: this.launch,
				agents: this.agents,
			});
			this.store.transaction(() => {
				this.store.event({
					now,
					actor,
					action: "auto_handle",
					itemId: item.id,
					detail: { kind: "agent", ok: result.ok, result: result.result, message: result.message },
				});
				if (result.result === "launched") {
					this.store.setState(item.id, { to: "working", now, actor: "system", reason: "approved" });
				}
			});
			return {
				schema: 1,
				ok: result.ok,
				item: toView(this.store.getItem(item.id) ?? item),
				message: result.message,
			};
		}
		// Approval items (colleague requests in particular) were not marked as agent work at
		// creation. Record it now so a queued/failed launch can be retried by the tick or retry.
		this.store.updateItem(item.id, { auto_kind: "agent" });
		this.spawnAuto(item.id);
		this.store.transaction(() => {
			this.store.event({
				now,
				actor,
				action: "auto_handle",
				itemId: item.id,
				detail: { kind: "agent", ok: true, result: "launched", message },
			});
			this.store.setState(item.id, { to: "working", now, actor: "system", reason: "approved" });
		});
		return { schema: 1, ok: true, item: toView(this.store.getItem(item.id) ?? item), message };
	}

	/** Full Auto colleague request: hand it straight to the detached auto agent without approval. */
	async dispatchSupportAuto(
		itemId: string,
		now: Date,
		options: { message?: string; reason?: string } = {},
	): Promise<void> {
		const item = this.store.getItem(itemId);
		if (!item) throw new AssistantError("事项已不存在");
		this.spawnAuto(item.id);
		this.store.transaction(() => {
			this.store.event({
				now,
				actor: "system",
				action: "auto_handle",
				itemId: item.id,
				detail: {
					kind: "agent",
					ok: true,
					result: "launched",
					message: options.message ?? "全自主自动执行同事请求",
				},
			});
			this.store.setState(item.id, {
				to: "working",
				now,
				actor: "system",
				reason: options.reason ?? "support_full_auto",
			});
		});
	}

	/** Explicit rerun from the desktop: generic items go back through the detached auto runner. */
	async retry(ref: string, now: Date, actor: Actor = "user"): Promise<Record<string, unknown>> {
		const item = this.requireItem(ref);
		if (item.state === "deleted") {
			throw new AssistantError("这条事项已删除，不能再重新运行。");
		}
		const running = runningAgent(this.store, item.id, now);
		if (running) {
			throw new AssistantError(`这个任务已经在运行（${running.minutes} 分钟前启动），没有再重复派发。`);
		}
		const payload = parsePayload(item);
		const observed = str(payload.observedAt) || item.first_seen_at;
		if (payload.origin === "zentao") {
			const result = await runAction(item, "open_zentao", {
				store: this.store,
				settings: this.settings,
				now,
				agentDir: this.agentDir,
				zentaoBase: this.zentaoBase(item.server),
				auto: true,
				agentRunner: this.getAgentRunner(),
				launch: this.launch,
				agents: this.agents,
			});
			this.store.event({
				now,
				actor,
				action: "auto_handle",
				itemId: item.id,
				detail: { kind: "agent", ok: result.ok, observed, result: result.result, message: result.message },
			});
			if (result.result === "launched") {
				this.store.setState(item.id, { to: "working", now, actor: "system", reason: "retry" });
			}
			return {
				schema: 1,
				ok: result.ok,
				item: toView(this.store.getItem(item.id) ?? item),
				message: result.message,
				result: result.result,
			};
		}
		if (autoKindOf(item) !== "agent") {
			throw new AssistantError("这条事项不是编码代理任务，不能重新运行。");
		}
		try {
			this.spawnAuto(item.id);
		} catch (error) {
			return {
				schema: 1,
				ok: false,
				item: toView(item),
				message: `重新运行失败：${error instanceof Error ? error.message : String(error)}`,
				result: "failed",
			};
		}
		this.store.transaction(() => {
			this.store.event({
				now,
				actor,
				action: "auto_handle",
				itemId: item.id,
				detail: { kind: "agent", ok: true, observed, result: "launched", message: "用户手动重新运行" },
			});
			this.store.setState(item.id, { to: "working", now, actor: "system", reason: "retry" });
		});
		return {
			schema: 1,
			ok: true,
			item: toView(this.store.getItem(item.id) ?? item),
			message: "已重新交给编码代理",
			result: "launched",
		};
	}

	/** Stop a running work agent for an item; logs and partial results stay on disk. */
	async stop(ref: string, now: Date, actor: Actor = "user"): Promise<Record<string, unknown>> {
		const item = this.requireItem(ref);
		if (item.state === "deleted") throw new AssistantError("这条事项已删除，不能再停止。");
		const handle = readAutoRunHandle(this.agentDir, item.id);
		const alive = (pid: number | undefined): boolean => {
			if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
			try {
				process.kill(pid, 0);
				return true;
			} catch (error) {
				return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
			}
		};
		const started = handle ? Date.parse(handle.started_at) : Number.NaN;
		const freshHandle =
			handle && Number.isFinite(started) && now.getTime() - started <= 3 * 60 * 60_000 ? handle : undefined;
		let killed = false;
		if (freshHandle) {
			if (alive(freshHandle.pid)) {
				try {
					killProcessTree(freshHandle.pid);
					killed = true;
				} catch {
					// The wrapper may already be gone.
				}
			}
			if (alive(freshHandle.child_pid)) {
				try {
					killProcessTree(freshHandle.child_pid!);
					killed = true;
				} catch {
					// The child may already be gone.
				}
			}
			clearAutoRunHandle(this.agentDir, item.id, freshHandle.pid);
		}
		const running = runningAgent(this.store, item.id, now);
		const active = Boolean(freshHandle) || Boolean(running) || item.state === "working";
		if (!active) return { schema: 1, ok: true, already: true, message: "这个任务当前没有在运行。" };
		if (CLOSED_STATES.includes(item.state)) {
			return { schema: 1, ok: true, already: true, message: "任务已经结束。" };
		}
		if (!freshHandle && parsePayload(item).origin === "zentao") {
			return { schema: 1, ok: false, message: "这条任务在外部终端里运行，请关闭对应终端窗口。" };
		}
		this.store.transaction(() => {
			this.store.event({
				now,
				actor,
				action: "auto_cancelled",
				itemId: item.id,
				detail: { message: "用户手动停止任务" },
			});
			this.store.event({
				now,
				actor: "agent",
				action: "agent_note",
				itemId: item.id,
				detail: {
					status: "blocked",
					cancelled: true,
					message: "已手动停止：日志和已完成的中间结果已保留。",
				},
			});
			this.store.updateItem(item.id, { needs_answer: 0, needs_approval: 0 });
			this.store.setState(item.id, { to: "reported", now, actor: "system", reason: "user_cancelled" });
		});
		await this.reconcileChatQuestions(now);
		return { schema: 1, ok: true, stopped: true, killed, message: "已停止这次运行，日志和中间结果已保留。" };
	}

	/** Continue, accept or close an item after a failed verification. */
	async resolveVerification(
		ref: string,
		decision: "continue" | "accept" | "close",
		now: Date,
		actor: Actor = "user",
	): Promise<Record<string, unknown>> {
		const item = this.requireMutableItem(ref);
		if (CLOSED_STATES.includes(item.state)) {
			return { schema: 1, ok: true, already: true, message: "这条事项已经处理过了。" };
		}
		const row = this.store.db
			.prepare("SELECT detail FROM events WHERE item_id = ? AND action = 'agent_note' ORDER BY id DESC LIMIT 1")
			.get(item.id) as { detail?: string | null } | undefined;
		const detail = row ? parseDetail(row.detail ?? null) : {};
		if (detail.verified !== true || (detail.status !== "blocked" && detail.status !== "waiting_user")) {
			throw new AssistantError("当前没有待处理的验收结论。");
		}
		const reason =
			str(detail.reason).trim() ||
			str(detail.message)
				.replace(/^验收未通过(?: \d+\/\d+)?：/, "")
				.trim();
		if (decision === "continue") {
			if (runningAgent(this.store, item.id, now)) {
				return { schema: 1, ok: true, already: true, message: "工作代理已经在处理。" };
			}
			this.store.event({
				now,
				actor,
				action: "verify_decision",
				itemId: item.id,
				detail: { decision, reason: reason.slice(0, 500) },
			});
			await this.settleItemQuestions(item.id, "handled", now, "继续补缺项");
			const answer = verificationFollowupText(reason, normalizeVerificationChecks(detail.checks));
			const answered = this.answer(item.id, answer, now);
			return {
				schema: 1,
				ok: true,
				decision,
				message: "已让工作代理继续补齐缺项。",
				item: answered.item,
			};
		}
		const decisionText = decision === "accept" ? "接受已完成部分" : "关闭";
		this.store.event({
			now,
			actor,
			action: "verify_decision",
			itemId: item.id,
			detail: { decision, reason: reason.slice(0, 500) },
		});
		await this.settleItemQuestions(item.id, decision === "close" ? "closed" : "handled", now, decisionText);
		const acked = await this.ack(item.id, {
			state: "done",
			reason: decision === "accept" ? "accepted_partial" : "verification_closed",
			actor,
			now,
		});
		return {
			schema: 1,
			ok: true,
			decision,
			message: decision === "accept" ? "已接受当前完成部分。" : "已关闭这条验收事项。",
			item: acked.item,
			...(acked.note ? { note: acked.note } : {}),
		};
	}

	async act(ref: string, action: ActionKind | undefined, now: Date, hint?: string): Promise<ActionResult> {
		const item = this.requireMutableItem(ref);
		return runAction(
			item,
			action,
			{
				store: this.store,
				settings: this.settings,
				now,
				agentDir: this.agentDir,
				zentaoBase: this.zentaoBase(item.server),
				agentRunner: this.getAgentRunner(),
				launch: this.launch,
				spawnAuto: this.spawnAuto,
			},
			hint,
		);
	}

	/**
	 * A coding agent's writeback, called from its terminal when the work is done. Recorded as an
	 * `agent_note` event and shown in the activity feed. An explicit `done` from the agent closes
	 * the inbox card; the terminal wrapper's exit-code note (`wrapper: true`) only fills gaps and
	 * never closes it.
	 */
	note(
		ref: string,
		input: {
			status: AgentNoteStatus;
			message: string;
			evidence?: string;
			wrapper?: boolean;
			approval?: boolean;
			usedRules?: string[];
			followUp?: string;
		},
		now: Date,
	): {
		schema: 1;
		ok: true;
		item: ItemView;
		status: AgentNoteStatus;
		message: string;
		evidence?: string;
		used_rules?: string[];
		eventId?: number;
		follow_up_at?: string;
		follow_up_attempt?: number;
		follow_up_exhausted?: boolean;
	} {
		const item = this.requireMutableItem(ref);
		const message = input.message.trim().slice(0, AGENT_NOTE_MAX_CHARS);
		if (!message) throw new AssistantError("--message is required");
		if (
			input.status === "waiting_user" &&
			(message.length < 3 || /^(?:x|test|测试|n\/?a|todo|\.+|\?+)$/i.test(message))
		) {
			throw new AssistantError("waiting_user 需要写清楚要请用户回答什么，不能是空内容或占位符");
		}
		const evidence = input.evidence?.trim().slice(0, AGENT_NOTE_MAX_CHARS);
		const usedRules = [
			...new Set((input.usedRules ?? []).map((id) => id.trim()).filter((id) => id.length > 0 && id.length <= 80)),
		].slice(0, 8);
		let explicitFollowUp: Date | undefined;
		if (input.followUp?.trim() && input.status === "blocked" && input.wrapper !== true) {
			explicitFollowUp = parseFollowUpTime(input.followUp, now);
			if (!explicitFollowUp) throw new AssistantError(`--follow-up 时间格式不对：${input.followUp}`);
		}
		// An auto-run "done" needs proof: the commands/tests that ran, a commit sha, or a URL. A
		// bare claim is what turns an agent into an optimistic colleague nobody can trust.
		if (
			input.status === "done" &&
			input.wrapper !== true &&
			!evidence &&
			process.env.TON_AUTO_ITEM &&
			(item.id === process.env.TON_AUTO_ITEM || item.id.endsWith(process.env.TON_AUTO_ITEM))
		) {
			throw new AssistantError(
				"自动任务标记 done 需要 --evidence：写明跑了什么测试/构建、commit sha 或 CI/结果 URL",
			);
		}
		// The terminal wrapper only fills gaps. When the agent itself already reported a terminal
		// result for this launch, closing the window later (exit 129) must not overwrite it with a
		// failure note — the work was done, the window just went away.
		if (input.wrapper) {
			const launch = latestLaunchedEventId(this.store.db, item.id);
			const last = launch ? this.store.notesForItem(item.id, launch.id).at(-1) : undefined;
			const detail = last ? parseDetail(last.detail) : {};
			const status = str(detail.status);
			const reported = str(detail.message);
			if (
				reported &&
				(status === "done" || status === "failed" || status === "blocked" || status === "waiting_user")
			) {
				return { schema: 1, ok: true, item: toView(item), status: status as AgentNoteStatus, message: reported };
			}
		}
		// Keep the run link when the agent was launched by an automatic pass.
		const launched = latestAutoHandleEvent(this.store.db, item.id);
		const waitingApproval = input.status === "waiting_user" && input.approval === true;
		const waitingAnswer = input.status === "waiting_user" && !waitingApproval;
		// A late writeback for a task the user already closed must not put a pending question or
		// approval badge on a closed card (or leak into its next occurrence).
		const active = !CLOSED_STATES.includes(item.state) && item.state !== "deleted";
		let followUpPlan: AutoFollowupPlan | undefined;
		let followUpExhausted = false;
		if (active && input.status === "blocked" && input.wrapper !== true) {
			const prior = autoFollowupCount(this.store, item.id, "blocked");
			if (prior < AUTO_BLOCKED_FOLLOWUP_LIMIT) {
				const delay =
					AUTO_BLOCKED_FOLLOWUP_DELAYS_MS[Math.min(prior, AUTO_BLOCKED_FOLLOWUP_DELAYS_MS.length - 1)] ?? 2 * HOUR;
				followUpPlan = {
					reason: "blocked",
					at: explicitFollowUp ?? new Date(now.getTime() + delay),
					attempt: prior + 1,
					max: AUTO_BLOCKED_FOLLOWUP_LIMIT,
				};
			} else {
				followUpExhausted = true;
			}
		}
		let eventId = 0;
		this.store.transaction(() => {
			eventId = this.store.event({
				now,
				actor: "agent",
				action: "agent_note",
				itemId: item.id,
				runId: launched?.run_id ?? undefined,
				detail: {
					status: input.status,
					message,
					...(evidence ? { evidence } : {}),
					...(waitingApproval ? { approval: true } : {}),
					...(usedRules.length ? { used_rules: usedRules } : {}),
				},
			});
			this.store.updateItem(item.id, {
				needs_approval: active && waitingApproval ? 1 : 0,
				needs_answer: active && waitingAnswer ? 1 : 0,
				...(waitingApproval ? { why: evidence ? `${message} · ${evidence}` : message } : {}),
			});
			// `done` closes the card. Everything else hands the item back to the inbox: `progress`
			// stays working; `blocked`/`waiting_user`/`verifying` wait on a person or an external
			// signal; `failed` becomes retryable. Without this, a failed run sits at "working".
			if (input.wrapper !== true && item.state !== "done" && item.state !== "deleted") {
				if (input.status === "done") {
					this.store.setState(item.id, { to: "done", now, actor: "agent", reason: "agent_done" });
				} else if (input.status === "progress") {
					if (item.state !== "working") {
						this.store.setState(item.id, { to: "working", now, actor: "agent", reason: "agent_progress" });
					}
				} else if (item.state === "working") {
					this.store.setState(item.id, {
						to: "reported",
						now,
						actor: "agent",
						reason: `agent_${input.status}`,
					});
				}
			}
			if (followUpPlan) {
				recordAutoFollowup(this.store, item.id, followUpPlan, now, launched?.run_id ?? undefined);
			}
		});
		for (const ruleId of usedRules) recordApprovalRuleUse(this.agentDir, ruleId, now);
		return {
			schema: 1,
			ok: true,
			item: toView(this.store.getItem(item.id) ?? item),
			status: input.status,
			message,
			...(evidence ? { evidence } : {}),
			...(usedRules.length ? { used_rules: usedRules } : {}),
			...(followUpPlan
				? { follow_up_at: followUpPlan.at.toISOString(), follow_up_attempt: followUpPlan.attempt }
				: {}),
			...(followUpExhausted ? { follow_up_exhausted: true } : {}),
			eventId,
		};
	}

	/**
	 * Liveness ping from the terminal wrapper (`ton assistant beat <id>`) while the coding agent
	 * process is still running. Not a note: no result, not shown in the feed; `activity` only uses it
	 * to tell "运行中" from a stale "已启动" (the wrapper keeps beating even with the window closed).
	 */
	beat(ref: string, now: Date): { schema: 1; ok: true; item: ItemView } {
		const item = this.requireMutableItem(ref);
		const launched = latestLaunchEvent(this.store.db, item.id);
		this.store.event({
			now,
			actor: "agent",
			action: "agent_beat",
			itemId: item.id,
			runId: launched?.run_id ?? undefined,
		});
		return { schema: 1, ok: true, item: toView(item) };
	}

	pause(text: string, now: Date): Date {
		const until = parseDuration(text, now);
		if (!until) throw new AssistantError(`invalid duration "${text}"`);
		setPause(this.store, until, now);
		return until;
	}

	resume(now: Date): void {
		setPause(this.store, undefined, now);
	}

	async status(now: Date): Promise<Record<string, unknown>> {
		const paused = pausedUntil(this.store, now);
		const [last] = this.store.listRuns(1);
		const discovery = await discoverSources(this.agentDir, this.mcp(), this.settings.maxProbeMs);
		const health: Record<string, unknown> = {};
		const names = [...sourceServers(discovery).map((server) => server.name), KB_SERVER, MEMORY_SERVER];
		for (const name of names) {
			const streak = this.store.getCursor(`probe_fail:${name}`);
			const parsed = streak ? (JSON.parse(streak) as { count: number; since: string }) : undefined;
			health[name] = {
				enabled: true,
				failing: parsed ? parsed.count : 0,
				since: parsed ? toOutput(parsed.since) : null,
			};
		}
		const triage = this.store.getCursor("triage_fail");
		const lastProbes = last?.probes ? (JSON.parse(last.probes) as Record<string, unknown>) : {};
		const agent = resolveCodingAgent(this.settings.codingAgent);
		return {
			schema: 1,
			now: formatLocalIso(now),
			/** State is per-machine; two desktops each tick and notify on their own. */
			machine: hostname(),
			enabled: this.settings.enabled,
			auto_handle: this.settings.autoHandle,
			full_auto: this.settings.fullAuto,
			coding_agent: this.settings.codingAgent,
			coding_agent_resolved: agent.id,
			coding_agent_label: agent.label,
			coding_agent_available: agent.info.available,
			paused_until: paused ? formatLocalIso(paused) : null,
			quiet_now: inQuietHours(now, this.settings.quietHours),
			quiet_hours: this.settings.quietHours,
			counts: this.store.visibleCounts(),
			notified_today: this.store.countNotifiedToday(now),
			daily_cap: this.settings.dailyCap,
			last_run: last ? runView(last) : null,
			last_probes: lastProbes,
			health,
			triage_failing: triage ? (JSON.parse(triage) as { count: number }).count : 0,
			maintenance_health: maintenanceHealth(this.agentDir, this.store, now),
			settings_errors: this.settingsErrors,
			profile: profileStatus({
				agentDir: this.agentDir,
				settings: this.settings,
				store: this.store,
				now,
				historyLimit: 0,
			}),
			desktop: {
				tickMinutes: adaptiveTickMinutesForStore(this.store),
				maxCardsPerWindow: this.settings.maxCardsPerWindow,
				...this.settings.desktop,
			},
		};
	}

	runs(
		limit: number,
		offset = 0,
		includeEmpty = false,
	): { runs: Record<string, unknown>[]; empty: { total: number; last_at: string | null } } {
		return {
			runs: this.store
				.listRuns(limit, offset, includeEmpty)
				.map((run) => ({ ...runView(run), events: this.store.eventsForRun(run.id).map(eventView) })),
			empty: this.store.emptyRunSummary(),
		};
	}

	/**
	 * What ton did on its own lately: every `auto_handle` entry (Zentao handed to the coding agent,
	 * WeChat/mail drafts) plus manual coding-agent launches (`act_open_zentao`), where the writeback
	 * is just as meaningful. Notes attach to the newest entry of their item only, so a later draft
	 * or relaunch never inherits notes from an earlier round.
	 */
	activity(
		now: Date,
		limit: number,
		before?: number,
		query?: string,
		filters: { kind?: "agent" | "draft"; trigger?: "auto" | "manual"; hours?: number } = {},
	): Record<string, unknown> {
		// Older builds let autoHandle's runAction write both `auto_handle` and `act_open_zentao` at
		// the same timestamp, which listed every automatic launch twice. Hide the redundant manual
		// row; real clicks happen at a different time and stay visible. Entries the user deleted
		// (`hidden`) leave the feed, but hidden auto_handle rows still suppress their same-ts twin.
		const cursor = before ?? null;
		const rawQuery = query?.trim() || null;
		const like = rawQuery ? `%${rawQuery}%` : null;
		const cutoff =
			filters.hours && filters.hours > 0 ? toStored(new Date(now.getTime() - filters.hours * HOUR)) : null;
		const rows = listActivityFeed(this.store.db, {
			before: cursor,
			cutoff,
			kind: filters.kind,
			trigger: filters.trigger,
			like,
			query: rawQuery,
			limit: Math.max(1, Math.min(limit, 100)),
		});
		const entries = rows.map((row) => this.activityEntry(row, now));

		// 24h summary counts distinct work items, not events: retries raise `attempts` but not
		// `total`. The latest visible auto anchor per item decides its bucket. Skips are their own
		// bucket on purpose: a draft that was not attempted is not a failure.
		const summaryCutoff = toStored(new Date(now.getTime() - DAY));
		const summaryRows = activitySummaryEvents(this.store.db, summaryCutoff);
		const attempts = new Map<string, number>();
		const latest = new Map<string, EventRow>();
		for (const row of summaryRows) {
			const detail = parseDetail(row.detail);
			const kind = str(detail.kind) === "draft" ? "draft" : "agent";
			const key = `${row.item_id ?? `event:${row.id}`}:${kind}`;
			attempts.set(key, (attempts.get(key) ?? 0) + 1);
			latest.set(key, row);
		}
		const summary = {
			agent: { total: 0, ok: 0, failed: 0, attempts: 0 },
			draft: { total: 0, ok: 0, failed: 0, skipped: 0, attempts: 0 },
		};
		for (const [key, row] of latest) {
			const entry = this.activityEntry(row, now);
			const count = attempts.get(key) ?? 1;
			if (entry.kind === "draft") {
				summary.draft.attempts += count;
				if (entry.result === "skipped") {
					summary.draft.skipped += 1;
					continue;
				}
				summary.draft.total += 1;
				if (entry.ok) summary.draft.ok += 1;
				else summary.draft.failed += 1;
			} else {
				summary.agent.attempts += count;
				summary.agent.total += 1;
				const failed = entry.status === "failed" || entry.status === "timeout" || entry.result === "failed";
				if (failed) summary.agent.failed += 1;
				else summary.agent.ok += 1;
			}
		}
		const paused = pausedUntil(this.store, now);
		const [last] = this.store.listRuns(1);
		return {
			schema: 1,
			now: formatLocalIso(now),
			settings: {
				enabled: this.settings.enabled,
				auto_handle: this.settings.autoHandle,
				full_auto: this.settings.fullAuto,
				coding_agent: this.settings.codingAgent,
				coding_agent_label: resolveCodingAgent(this.settings.codingAgent).label,
				agent_timeout_hours: this.settings.agentTimeoutHours,
				tick_minutes: adaptiveTickMinutesForStore(this.store),
				paused_until: paused ? formatLocalIso(paused) : null,
			},
			last_run: last ? runView(last) : null,
			filters: { kind: filters.kind ?? null, trigger: filters.trigger ?? null, hours: filters.hours ?? null },
			summary_24h: summary,
			entries,
		};
	}

	/** One activity card: an auto/manual launch or a draft round, shared by the feed and summary. */
	private activityEntry(row: EventRow, now: Date): Record<string, unknown> {
		const detail = parseDetail(row.detail);
		const trigger = row.action === "act_open_zentao" ? "manual" : "auto";
		const kind = trigger === "auto" && str(detail.kind) === "draft" ? "draft" : "agent";
		const raw = str(detail.result);
		let result = (ACTIVITY_RESULTS as readonly string[]).includes(raw)
			? (raw as (typeof ACTIVITY_RESULTS)[number])
			: detail.ok === false
				? "failed"
				: "manual";
		let skipReason = str(detail.skip_reason) || null;
		// Older rows counted "no conversation or email to draft" as a failure. It was really a
		// skip: reclassify on read so the 24h tile does not keep shaming a decision never made.
		if (
			kind === "draft" &&
			result === "failed" &&
			!skipReason &&
			str(detail.message).includes("没有可起草的会话或邮件")
		) {
			result = "skipped";
			skipReason = "no_reply_payload";
		}
		let notes: EventRow[] = [];
		let lastBeat = 0;
		let beforeId: number | undefined;
		let verification: Record<string, unknown> | null = null;
		if (kind === "agent" && row.item_id) {
			// Notes and beats belong to the round between this launch and the next one. Bounding
			// them keeps a hidden entry's feedback out of the previous entry and stops repeated
			// notes when the same item is paged twice.
			const next = nextLaunchBoundary(this.store.db, row.item_id, row.id);
			beforeId = next?.id ?? undefined;
			notes = this.store.notesForItem(row.item_id, row.id, beforeId);
			if (notes.length === 0) {
				const beat = latestBeatInWindow(this.store.db, row.item_id, row.id, beforeId);
				lastBeat = beat ? Date.parse(beat.ts) : 0;
			}
			const verified = latestVerifiedInWindow(this.store.db, row.item_id, row.id, beforeId);
			if (verified) {
				const verdict = parseDetail(verified.detail);
				verification = {
					verdict: str(verdict.verdict),
					reason: str(verdict.reason),
					ts: toOutput(verified.ts),
				};
			}
		}
		const item = row.item_id ? this.store.getItem(row.item_id) : undefined;
		const noteViews = notes.flatMap((note) => {
			const view = noteView(note);
			return view ? [view] : [];
		});
		// Follow-up state of a launch, for the badge: a later close wins over an earlier waiting
		// note; otherwise the newest writeback, then a live heartbeat, then the timeout rule that
		// reconcileLaunches will turn into a blocked note on the next tick.
		let status: string | null = null;
		if (kind === "agent") {
			const noteStatus = noteViews.length > 0 ? str(noteViews[noteViews.length - 1].status) : "";
			const age = now.getTime() - Date.parse(row.ts);
			const timeoutMs = this.settings.agentTimeoutHours * HOUR;
			const closed = item && ["done", "expired", "dropped", "deleted"].includes(item.state);
			if (closed) status = item.state === "done" ? "done" : "closed";
			else if (noteStatus) status = noteStatus;
			else if (result === "failed") status = "failed";
			else if (result === "launched") {
				if (this.settings.agentTimeoutHours > 0 && Number.isFinite(age) && age > timeoutMs) status = "timeout";
				else if (lastBeat > 0 && now.getTime() - lastBeat <= AGENT_HEARTBEAT_STALE_MS) status = "running";
				else status = "launched";
			}
		}
		return {
			event_id: row.id,
			ts: toOutput(row.ts),
			run_id: row.run_id,
			trigger,
			kind,
			ok: detail.ok !== false && result !== "failed",
			result,
			status,
			message: str(detail.message),
			// The agent prompt is not useful here; drafts are, so they can be copied.
			text: kind === "draft" ? str(detail.text) || null : null,
			skip_reason: skipReason,
			failure_kind: str(detail.failure_kind) || null,
			verification,
			can_rerun:
				kind === "agent" &&
				Boolean(item) &&
				item?.state !== "deleted" &&
				!["running", "launched", "progress", "verifying"].includes(status ?? ""),
			item: item ? toView(item) : null,
			notes: noteViews,
		};
	}

	/**
	 * Delete cards from inbox, quiet or history. Deletion is a tombstone: the row stays so the next
	 * tick's `(server, stream, item_key)` dedupe cannot recreate the card. A live launch is refused
	 * and reported in `skipped`; the rest are deleted.
	 */
	deleteItems(
		refs: readonly string[],
		now: Date,
		actor: Actor,
	): { deleted: string[]; skipped: { id: string; reason: string }[] } {
		if (refs.length > BULK_MAX_IDS) throw new AssistantError(`delete at most ${BULK_MAX_IDS} ids at once`);
		const deleted: string[] = [];
		const skipped: { id: string; reason: string }[] = [];
		for (const ref of refs) {
			const item = this.store.resolveItemId(ref);
			if (!item) {
				skipped.push({ id: ref, reason: "unknown" });
				continue;
			}
			if (item.state === "deleted") {
				skipped.push({ id: item.id, reason: "deleted" });
				continue;
			}
			if (runningAgent(this.store, item.id, now)) {
				skipped.push({ id: item.id, reason: "agent_running" });
				continue;
			}
			this.store.deleteItem(item.id, now, actor);
			// The feed is the work history of this item; once the item itself is gone, keeping
			// its cards invites clicks on a tombstone (e.g. 重新运行). Hide the visible anchors,
			// but keep the raw events for trace and de-duplication.
			const anchors = visibleActivityAnchors(this.store.db, item.id);
			if (anchors.length > 0)
				this.deleteActivityEvents(
					anchors.map((row) => row.id),
					now,
					actor,
				);
			deleted.push(item.id);
		}
		return { deleted, skipped };
	}

	/**
	 * Hide feed entries. The events stay: notes, beats, `reconcileLaunches` and autoHandle dedupe
	 * still read them, so hiding cannot trigger a second dispatch. Only entries the feed would show
	 * are accepted, and the live newest launch of an item is refused.
	 */
	deleteActivityEvents(
		ids: readonly number[],
		now: Date,
		actor: Actor,
	): { deleted: number[]; skipped: { id: number; reason: string }[] } {
		if (ids.length > BULK_MAX_IDS) throw new AssistantError(`delete at most ${BULK_MAX_IDS} ids at once`);
		const deleted: number[] = [];
		const skipped: { id: number; reason: string }[] = [];
		for (const id of ids) {
			const row = eventWithTwins(this.store.db, id);
			if (!row) {
				skipped.push({ id, reason: "unknown" });
				continue;
			}
			if (row.hidden !== 0) {
				skipped.push({ id, reason: "deleted" });
				continue;
			}
			// The same filter the feed query uses: a legacy duplicate manual row is not an entry.
			if (row.action !== "auto_handle" && !(row.action === "act_open_zentao" && row.twins === 0)) {
				skipped.push({ id, reason: "not_entry" });
				continue;
			}
			if (row.item_id) {
				const newest = latestLaunchedEventId(this.store.db, row.item_id);
				if (newest?.id === id && runningAgent(this.store, row.item_id, now)) {
					skipped.push({ id, reason: "agent_running" });
					continue;
				}
			}
			this.store.hideEvent(id);
			this.store.event({
				now,
				actor,
				action: "activity_hide",
				itemId: row.item_id ?? undefined,
				detail: { event: id },
			});
			deleted.push(id);
		}
		return { deleted, skipped };
	}

	/** Hard delete run rows. An unfinished run younger than the live window is the tick writing now. */
	deleteRuns(ids: readonly number[], now: Date): { deleted: number[]; skipped: { id: number; reason: string }[] } {
		if (ids.length > BULK_MAX_IDS) throw new AssistantError(`delete at most ${BULK_MAX_IDS} ids at once`);
		const deleted: number[] = [];
		const skipped: { id: number; reason: string }[] = [];
		for (const id of ids) {
			const run = this.store.getRun(id);
			if (!run) {
				skipped.push({ id, reason: "unknown" });
				continue;
			}
			if (run.finished_at === null && now.getTime() - Date.parse(run.started_at) < RUN_LIVE_MS) {
				skipped.push({ id, reason: "running" });
				continue;
			}
			this.store.deleteRun(id);
			deleted.push(id);
		}
		return { deleted, skipped };
	}

	/** Everything known about one item: which tick created it, which probe, which rule decided. */
	trace(ref: string, options: { tail?: number } = {}): Record<string, unknown> {
		const item = this.requireItem(ref);
		const events = this.store.eventsForItem(item.id);
		const runIds = [...new Set(events.flatMap((event) => (event.run_id === null ? [] : [event.run_id])))];
		return {
			schema: 1,
			item: toView(item),
			server: item.server,
			stream: item.stream,
			item_key: item.item_key,
			payload: JSON.parse(item.payload) as unknown,
			events: events.map(eventView),
			work: buildWorkTrace({
				events,
				item,
				settings: this.settings,
				agentDir: this.agentDir,
				now: new Date(),
				tail: options.tail ?? 0,
			}),
			runs: runIds.flatMap((id) => {
				const run = this.store.getRun(id);
				return run ? [runView(run)] : [];
			}),
		};
	}

	/** Weekly numbers: bubbles per day, how the user answered, which kinds get muted. */
	stats(now: Date, days: number): Record<string, unknown> {
		const since = new Date(startOfLocalDay(now).getTime() - (days - 1) * DAY);
		const at = toStored(since);
		const perDay = notificationsPerDay(this.store.db, at);
		const acks = ackStatesSince(this.store.db, at);
		const mutedKinds = mutedKindsSince(this.store.db, at);
		const downranked = downrankedStreams(
			this.store.streamSignals(new Date(now.getTime() - DOWNRANK_WINDOW_DAYS * DAY)),
		);
		const notified = perDay.reduce((sum, row) => sum + row.n, 0);
		const muted = acks.find((row) => row.state === "muted")?.n ?? 0;
		const muteRate = notified > 0 ? muted / notified : 0;
		const suggestions: string[] = [];
		if (this.settings.dailyCap > 0 && notified / days > this.settings.dailyCap)
			suggestions.push("每天提醒偏多，考虑调低 dailyCap 或在 prefs.md 里排除常被静音的类型");
		if (muteRate >= 0.3) suggestions.push(`静音率 ${Math.round(muteRate * 100)}%，偏高`);
		for (const row of mutedKinds.slice(0, 3)) {
			if (row.n >= 3) suggestions.push(`「${row.kind}」本周被静音 ${row.n} 次，考虑在 prefs.md 里写明不报`);
		}
		return {
			schema: 1,
			since: formatLocalIso(since),
			days,
			notified,
			per_day: perDay,
			acks: Object.fromEntries(acks.map((row) => [row.state, row.n])),
			muted_kinds: mutedKinds,
			mute_rate: Math.round(muteRate * 100) / 100,
			downranked,
			suggestions,
		};
	}

	prefs(): string {
		return readPrefs(this.agentDir);
	}
}

/** Event detail as a record; malformed or missing detail reads as empty. */
function parseDetail(detail: string | null): Record<string, unknown> {
	if (!detail) return {};
	try {
		const parsed = JSON.parse(detail) as unknown;
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

/** A well-formed `agent_note`; anything else (old or hand-written rows) is skipped. */
function noteView(event: EventRow): Record<string, unknown> | null {
	const detail = parseDetail(event.detail);
	const status = str(detail.status);
	const message = str(detail.message);
	if (!message || !(AGENT_NOTE_STATUSES as readonly string[]).includes(status)) return null;
	return {
		id: event.id,
		ts: toOutput(event.ts),
		status,
		message,
		evidence: str(detail.evidence) || null,
		wrapper: detail.wrapper === true,
		verified: detail.verified === true,
		queued: detail.queued === true,
		approval: detail.approval === true,
	};
}

function autoDraftObserved(event: EventRow): string | undefined {
	if (!event.detail) return undefined;
	try {
		const detail = JSON.parse(event.detail) as { observed?: unknown };
		return typeof detail.observed === "string" ? detail.observed : undefined;
	} catch {
		return undefined;
	}
}

function runView(run: RunRow): Record<string, unknown> {
	const started = new Date(run.started_at);
	const finished = run.finished_at ? new Date(run.finished_at) : undefined;
	return {
		id: run.id,
		started_at: formatLocalIso(started),
		finished_at: finished ? formatLocalIso(finished) : null,
		ms: finished ? Math.max(0, finished.getTime() - started.getTime()) : null,
		trigger: run.trigger,
		probes: run.probes ? (JSON.parse(run.probes) as unknown) : null,
		candidates: run.candidates,
		model_calls: run.model_calls,
		decision: run.decision,
		reason: run.reason,
		batch_id: run.batch_id,
		error: run.error,
		truncated: run.truncated === 1,
		fallback: run.fallback === 1,
		exit_code: run.exit_code,
	};
}

function eventView(event: EventRow): Record<string, unknown> {
	let detail: unknown = event.detail;
	if (event.detail) {
		try {
			detail = JSON.parse(event.detail);
		} catch {
			// Plain text detail.
		}
	}
	return {
		id: event.id,
		ts: toOutput(event.ts),
		run_id: event.run_id,
		item_id: event.item_id,
		actor: event.actor,
		action: event.action,
		detail,
	};
}
