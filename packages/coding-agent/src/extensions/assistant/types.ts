/**
 * Shared types of the proactive assistant (`ton assistant`).
 *
 * Every item belongs to one `server` (an MCP server name, or ton's own `ton` / `ton-kb`) and one
 * `stream` inside it, plus an `item_key` that is stable for the item's lifetime. Contract:
 * docs/assistant/CONTRACT.md.
 */

import type { CodingAgentChoice } from "./agents.ts";

export type Urgency = "P0" | "P1" | "P2" | "P3";
export const URGENCIES: readonly Urgency[] = ["P0", "P1", "P2", "P3"];

/**
 * `new`: waiting for triage (fresh, or deferred by quiet hours / truncation).
 * `reported`: accepted; in the inbox. `notified_at` says whether it was shown in a bubble.
 */
export type ItemState =
	| "new"
	| "dropped"
	/** Triage said "not worth interrupting"; the item stays open but never bubbles. */
	| "ignored"
	| "reported"
	| "working"
	| "later"
	| "muted"
	| "done"
	| "expired"
	/** Tombstone: the user deleted the card; the row stays so `(server, stream, item_key)` dedupe cannot recreate it. */
	| "deleted";
export const OPEN_STATES: readonly ItemState[] = ["new", "reported", "working", "later", "muted", "ignored"];
export const ACTIVE_STATES: readonly ItemState[] = ["new", "reported", "working", "later", "ignored"];
export const CLOSED_STATES: readonly ItemState[] = ["done", "dropped", "expired"];
export const ACK_STATES = ["later", "muted", "done", "working", "reported"] as const;
export type AckState = (typeof ACK_STATES)[number];

/** Automatic closures. User-facing ones (`done`, `not_mine`, ...) are free-form strings too. */
export type CloseReason = "resolved" | "expired" | "recovered" | "migrated";

export type Suggested = "draft_reply" | "open" | "none";
export const SUGGESTED: readonly Suggested[] = ["draft_reply", "open", "none"];

export type ActionKind = "reply_draft" | "open_zentao" | "open" | "agent";

/**
 * What a coding agent reports back after working on an item (`ton assistant note`).
 * `verifying` means the work is pushed but the external signal (CI, deployment) has not concluded;
 * `waiting_user` means the agent needs a decision or information only the user can supply.
 */
export type AgentNoteStatus = "progress" | "done" | "blocked" | "failed" | "verifying" | "waiting_user";
export const AGENT_NOTE_STATUSES: readonly AgentNoteStatus[] = [
	"progress",
	"done",
	"blocked",
	"failed",
	"verifying",
	"waiting_user",
];

/** Morning/evening chat brief configuration (`settings.briefing`). */
export interface BriefSettings {
	enabled: boolean;
	/** Local HH:mm; the period stays due for 4 hours from here. */
	morning: string;
	/** Local HH:mm; the period stays due for 4 hours, capped at local midnight. */
	evening: string;
}

/** One normalized source item, before dedupe against the store. */
export interface Candidate {
	/** Unique within one tick: s1, s2, ... */
	id: string;
	/** MCP server name, `ton-kb`, or `ton`. */
	server: string;
	stream: string;
	/** Stable for the item's lifetime; a new key means a new item. */
	itemKey: string;
	title: string;
	context: string;
	urgencyHint: Urgency;
	/** ISO time the underlying event happened (message ts, last change, due time). */
	observedAt: string;
	suggested: Suggested;
	/** Snapshot of the source data; stored locally, only a summary goes to the model. */
	payload: Record<string, unknown>;
	/** Skip triage and report directly (system items). */
	direct?: boolean;
}

/** One stream's coverage in a source snapshot (contract §4). */
export interface ScopeEntry {
	stream: string;
	complete: boolean;
	fresh: boolean;
	reason?: string;
}

export type SourceKind = "contract" | "zentao" | "kb" | "memory" | "wechat" | "mail" | "system";

/** Write-back for user-initiated closures (contract §14); absent when the server does not offer it. */
export interface ResolveWriter {
	write(stream: string, id: string, action: "done" | "cancel"): Promise<{ ok: boolean; message?: string }>;
}

/** One source consulted this tick. A failed source keeps its items open. */
export interface SourceSnapshot {
	server: string;
	kind: SourceKind;
	ok: boolean;
	error?: string;
	/** Authentication failed (token expired); becomes a system item right away. */
	authError?: boolean;
	ms: number;
	/** Streams the source vouches for this tick (contract). Empty on failure. */
	scope: ScopeEntry[];
	candidates: Candidate[];
	/** Non-fatal contract violations worth surfacing (undeclared stream, dropped item, ...). */
	warnings?: string[];
	resolve?: ResolveWriter;
	/**
	 * No backend is configured for this source (no server in mcp.json). Not a failure: no health
	 * streak, no degraded exit code, and open items of the source stay open.
	 */
	skipped?: boolean;
}

export interface ItemRow {
	id: string;
	server: string;
	stream: string;
	item_key: string;
	title: string;
	why: string;
	context: string | null;
	urgency: Urgency;
	state: ItemState;
	suggested: Suggested | null;
	/** Triage decision: draft a reply, take local work, or only report. */
	auto_kind: "agent" | "draft" | null;
	/** Waiting for the user to approve a high-risk action (one-shot). */
	needs_approval: number;
	/** Waiting for a free-text answer from the user. */
	needs_answer: number;
	payload: string;
	first_seen_at: string;
	last_seen_at: string;
	reported_at: string | null;
	notified_at: string | null;
	snooze_until: string | null;
	muted_until: string | null;
	closed_at: string | null;
	close_reason: string | null;
	batch_id: string | null;
}

/** Item as printed by `--json` (schema v1). */
export interface ItemView {
	id: string;
	server: string;
	stream: string;
	/** Human label for the origin (微信 / 禅道 / 知识源 / server name), display only. */
	source_label: string;
	/** Payload origin (`zentao`, `github-actions`, ...), empty for contract items. */
	origin: string;
	/** For `ton/notify` items: who sent it (`auto`, `schedule`, `collector`, ...). */
	notify_by: string;
	/** For `ton/notify` items: the task/item this notification follows, if any. */
	ref: string;
	/** For `ton/notify` items: progress | approval | question | done | notice. */
	notify_kind: string;
	/** For flow notifications: the referenced task title, fixed across updates. */
	flow_title: string;
	ref_needs_approval: boolean;
	ref_needs_answer: boolean;
	/** `act`: the primary button runs `act` (draft/open/terminal); `done`: it acknowledges. */
	primary: "act" | "done";
	/** Notification-like item: only acknowledge/delete make sense, no snooze or mute. */
	simple: boolean;
	urgency: Urgency;
	state: ItemState;
	title: string;
	why: string;
	context: string;
	suggested: Suggested;
	actions: string[];
	anchor_label: string;
	observed_at: string;
	first_seen_at: string;
	reported_at: string | null;
	notified_at: string | null;
	snooze_until: string | null;
	muted_until: string | null;
	closed_at: string | null;
	close_reason: string | null;
	/** 原始内容摘录（微信消息、任务正文、邮件片段），「看原文」用。 */
	excerpt: string;
	/** 原文文件路径（知识源/邮件），有就能直接打开。 */
	source_path: string;
	/** The source implements ton_assistant_resolve, so "not mine" can cancel it upstream. */
	resolvable: boolean;
	/** The user explicitly allowed autonomous execution (including task-scoped publishing). */
	auto_agent: boolean;
	/** Waiting for a one-shot approval of a high-risk action. */
	needs_approval: boolean;
	/** Waiting for the user to answer the agent's question. */
	needs_answer: boolean;
	/** Newest note is a failed verification; the UI offers continue / accept / close. */
	verification_failed?: boolean;
	/** Structured per-item verification results from the newest failed verification. */
	verification_checks?: Array<{ item: string; status: string; reason?: string }>;
	/** Number of occurrences merged into this card (self included); omitted when 1. */
	duplicate_count?: number;
	/** Latest merged duplicate's context/title, for the inbox card. */
	duplicate_latest?: string;
	/** Same-source event stream count and previous occurrence time. */
	occurrence_count?: number;
	occurrence_previous_at?: string | null;
}

export interface ProbeSummary {
	ok: boolean;
	candidates?: number;
	error?: string;
	warning?: string;
	ms: number;
	skipped?: boolean;
}

export interface TickOutput {
	schema: 1;
	run_id: number;
	started_at: string;
	finished_at: string;
	trigger: string;
	probes: Record<string, ProbeSummary>;
	model_calls: number;
	decision: "report" | "silent";
	reason: string;
	batch: { id: string; items: ItemView[] } | null;
	degraded: string[];
	exit_code: number;
	/** Open inbox items (reported + working) after this tick, for the tray badge. */
	pending: number;
}

export interface QuietHours {
	start: string;
	end: string;
}

/**
 * A known checkout. `remotes` are GitHub URLs or `owner/repo`; `keywords` are a low-confidence hint
 * for items that do not name a repo. A workspace is never assumed just because the path exists.
 */
export interface WorkspaceConfig {
	name?: string;
	path: string;
	remotes: string[];
	keywords: string[];
}

/** Where an auto-handled task may push: CI repairs only, every auto task, or never. */
export type AutoPushMode = "ci" | "all" | "off";

export interface AssistantSettings {
	enabled: boolean;
	quietHours: QuietHours;
	dailyCap: number; // 0 表示不封顶
	minGapMinutes: number;
	cooldownHours: number;
	snoozeHours: number;
	muteDays: number;
	maxCardsPerWindow: number;
	expireDays: number;
	triageModel: string;
	/** Display/prompt name for the assistant; identity.md can still carry a fuller persona. */
	assistantName: string;
	/** Display/prompt name the user uses for the work Agent (default 翠花). */
	workAgentName: string;
	maxCandidates: number;
	maxProbeMs: number;
	maxTriageMs: number;
	/** Zentao is a public product: ton parses it itself once its MCP is detected. */
	zentao: {
		taskDueHours: number;
		bugNewHours: number;
	};
	knowledge: {
		/** Run enabled kb collectors in the background at most this often; 0 disables. */
		collectorSyncMinutes: number;
	};
	/** Local checkout roots used to match GitHub Actions failures to a repo. */
	repoRoots: string[];
	/** Explicit remote→path mappings and keyword hints, checked before walking `repoRoots`. */
	workspaces: WorkspaceConfig[];
	/** Roots scanned for SKILL.md procedures that may apply to an auto task. */
	skillRoots: string[];
	/**
	 * What counts as "my work". When `ownedRepos` is non-empty, GitHub Actions failures from other
	 * repos are not reported at all; empty means "any repo with a local checkout".
	 */
	identity: { ownedRepos: string[] };
	/** `ci`: only GitHub Actions repairs may commit and push; `all`; `off` (local edits only). */
	autoPush: AutoPushMode;
	/** A launched agent that stops beating for this long is considered dead and reclaimed. */
	agentBeatTimeoutMinutes: number;
	/** Send a bubble at start, key progress notes and outcome (`ton assistant notify --bubble`). */
	autoBubble: boolean;
	/** Terminal for "马上做" on zentao items; empty = $TERMINAL, then xfce4-terminal. */
	terminal: string;
	/**
	 * Agent that does autonomous work (generic autoHandle and Zentao). `auto` picks the first
	 * installed agent in `CODING_AGENT_ORDER`; an explicit id pins one agent.
	 */
	codingAgent: CodingAgentChoice;
	/**
	 * 2026-11-19 user direction: ZenTao is only one case — anything ton can do or prepare is done in
	 * the tick itself, no click needed. Zentao items go to the coding agent; replies and mail get a
	 * ready draft (never sent). One click is only needed to send or to change course.
	 */
	autoHandle: boolean;
	/**
	 * Full Auto: Shui's chat tools and background auto tasks execute without asking for approval.
	 * Explicit opt-in; read-only policy and approval flow still apply when off.
	 */
	fullAuto: boolean;
	/**
	 * A launched coding agent that never reports back (terminal closed, wrapper killed, machine
	 * rebooted) would leave its item at `working` forever. After this many hours without a note the
	 * tick writes one timeout note itself. 0 disables.
	 */
	agentTimeoutHours: number;
	/** Read by the desktop shell: when to hold bubbles back (items still reach the inbox). */
	desktop: { idleMinutes: number; suppressFullscreen: boolean; suppressLocked: boolean };
	/** Generic log sentinel: scan these files for new errors and let an agent fix them. */
	logWatch: {
		enabled: boolean;
		paths: string[];
	};
	/**
	 * Per-model daily token caps keyed by `provider/model` (the key usage stats group by).
	 * Absent uses the built-in default (recent daily average ×2); 0 means unlimited and overrides
	 * that default. Enforced before a model request is sent.
	 */
	usageLimits: Record<string, number>;
	/**
	 * Global daily cost cap in USD, counting every model call including external agents. When set
	 * (> 0) it takes precedence over `usageLimits`: cached tokens are cheap, so a token cap would
	 * reject calls that cost almost nothing. 0 means unlimited (token caps apply instead).
	 */
	dailyCostLimit: number;
	/** Automatic daily user-profile analysis (about the user, not Shui's persona). */
	profile: {
		/** Empty uses `triageModel`. */
		model: string;
		maxTokens: number;
		analysisTimeoutMs: number;
		dailyEvidenceChars: number;
		fullEvidenceChars: number;
		maxCallsPerRun: number;
		maxOpsPerRun: number;
		maxItemsPerSection: number;
		historyLimit: number;
		decayDays: number;
		minConfidence: number;
	};
	/** Daily review of existing inbox items by Ton's base agent (read-only), automatic every day. */
	review: {
		maxItems: number;
		timeoutSeconds: number;
		/** Close `done`/`obsolete` verdicts; false only records suggestions. */
		autoClose: boolean;
	};
	/**
	 * Morning/evening brief posted into the Shui chat by the tick leader. Each period becomes due
	 * at its local HH:mm and stays due for 4 hours (capped at midnight); at most one per period/day.
	 */
	briefing: BriefSettings;
}
