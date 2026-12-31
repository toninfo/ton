/**
 * Trace normalization: turn an item's raw event stream into per-attempt work records the desktop
 * can render as "dispatch → execution → completion". Also reads bounded tails of the auto/verify
 * logs, so reviewing a coding agent's work does not require opening files by hand.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { toOutput } from "../time.ts";
import { getAutoLogPath } from "./auto.ts";
import type { EventRow } from "./store.ts";
import type { AssistantSettings, ItemRow } from "./types.ts";
import { isRecord, str } from "./util.ts";
import { verifyLogPath } from "./verify.ts";

const MAX_LOG_BYTES = 64 * 1024;
const MAX_LOG_LINES = 500;

export interface LogTail {
	path: string;
	exists: boolean;
	bytes: number;
	lines: number;
	truncated: boolean;
	text: string;
}

/** Read at most the last `maxLines` lines / `maxBytes` bytes. Never throws. */
export function readLogTail(path: string, maxLines = 120, maxBytes = MAX_LOG_BYTES): LogTail {
	const empty: LogTail = { path, exists: false, bytes: 0, lines: 0, truncated: false, text: "" };
	let size: number;
	try {
		const stat = statSync(path);
		if (!stat.isFile()) return empty;
		size = stat.size;
	} catch {
		return empty;
	}
	if (size === 0) return { ...empty, exists: true };
	const limit = Math.max(1, Math.min(maxBytes, MAX_LOG_BYTES));
	const start = Math.max(0, size - limit);
	let buffer: Buffer;
	try {
		const fd = openSync(path, "r");
		try {
			buffer = Buffer.alloc(size - start);
			readSync(fd, buffer, 0, buffer.length, start);
		} finally {
			closeSync(fd);
		}
	} catch {
		return empty;
	}
	let text = buffer.toString("utf8");
	if (start > 0) {
		// Drop the partial first line.
		const newline = text.indexOf("\n");
		if (newline >= 0) text = text.slice(newline + 1);
	}
	let lines = text.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines = lines.slice(0, -1);
	const truncated = start > 0 || lines.length > maxLines;
	if (lines.length > maxLines) lines = lines.slice(-maxLines);
	return {
		path,
		exists: true,
		bytes: size,
		lines: lines.length,
		truncated,
		text: lines.join("\n"),
	};
}

function parseDetail(detail: string | null): Record<string, unknown> {
	if (!detail) return {};
	try {
		const value = JSON.parse(detail) as unknown;
		return isRecord(value) ? value : {};
	} catch {
		return {};
	}
}

interface NoteView {
	id: number;
	ts: string;
	status: string;
	message: string;
	evidence: string | null;
	wrapper: boolean;
	verified: boolean;
	queued: boolean;
}

function noteView(event: EventRow): NoteView | null {
	const detail = parseDetail(event.detail);
	const status = str(detail.status);
	const message = str(detail.message);
	if (!message) return null;
	return {
		id: event.id,
		ts: toOutput(event.ts) ?? event.ts,
		status,
		message,
		evidence: str(detail.evidence) || null,
		wrapper: detail.wrapper === true,
		verified: detail.verified === true,
		queued: detail.queued === true,
	};
}

function isAnchor(event: EventRow): boolean {
	// A launch is the unit of work. Older builds may have a manual twin; both are attempts, and
	// the desktop groups by item anyway.
	return event.action === "auto_handle" || event.action === "act_open_zentao";
}

/** Same precedence as the activity badge, so the feed and the trace never disagree. */
function attemptStatus(options: {
	result: string;
	notes: NoteView[];
	item: ItemRow | undefined;
	lastBeat: number;
	settings: AssistantSettings;
	now: Date;
	anchorTs: string;
}): string | null {
	const { result, notes, item, lastBeat, settings, now, anchorTs } = options;
	const noteStatus = notes.length > 0 ? notes[notes.length - 1].status : "";
	const closed = item && ["done", "expired", "dropped", "deleted"].includes(item.state);
	if (closed) return item.state === "done" ? "done" : "closed";
	if (noteStatus) return noteStatus;
	if (result === "failed") return "failed";
	if (result !== "launched") return null;
	const age = now.getTime() - Date.parse(anchorTs);
	const timeoutMs = settings.agentTimeoutHours * 60 * 60_000;
	if (settings.agentTimeoutHours > 0 && Number.isFinite(age) && age > timeoutMs) return "timeout";
	if (lastBeat > 0 && now.getTime() - lastBeat <= 15 * 60_000) return "running";
	return "launched";
}

/** Build the `work` block returned by `ton assistant trace`. */
export function buildWorkTrace(options: {
	events: readonly EventRow[];
	item: ItemRow;
	settings: AssistantSettings;
	agentDir: string;
	now: Date;
	tail: number;
}): Record<string, unknown> {
	const { events, item, settings, agentDir, now, tail } = options;
	const anchors = events.filter(isAnchor);
	const attempts: Record<string, unknown>[] = [];
	for (let i = 0; i < anchors.length; i += 1) {
		const anchor = anchors[i];
		const next = anchors[i + 1];
		const round = events.filter((event) => event.id > anchor.id && (next === undefined || event.id < next.id));
		const notes = round.flatMap((event) => {
			const view = event.action === "agent_note" ? noteView(event) : null;
			return view ? [view] : [];
		});
		const beats = round.filter((event) => event.action === "agent_beat");
		const answers = round
			.filter((event) => event.action === "answer")
			.flatMap((event) => {
				const text = str(parseDetail(event.detail).text);
				return text ? [{ ts: toOutput(event.ts), text }] : [];
			});
		const verified = round.filter((event) => event.action === "agent_verified").at(-1);
		let verification: Record<string, unknown> | null = null;
		if (verified) {
			const detail = parseDetail(verified.detail);
			verification = {
				verdict: str(detail.verdict),
				reason: str(detail.reason),
				ts: toOutput(verified.ts),
				...(Array.isArray(detail.checks) ? { checks: detail.checks } : {}),
			};
		}
		const detail = parseDetail(anchor.detail);
		const trigger = anchor.action === "act_open_zentao" ? "manual" : "auto";
		const kind = trigger === "auto" && str(detail.kind) === "draft" ? "draft" : "agent";
		const result = str(detail.result) || "manual";
		const status =
			kind === "draft"
				? result === "failed"
					? "failed"
					: result
				: attemptStatus({
						result,
						notes,
						item,
						lastBeat: beats.length > 0 ? Date.parse(beats[beats.length - 1].ts) : 0,
						settings,
						now,
						anchorTs: anchor.ts,
					});
		attempts.push({
			event_id: anchor.id,
			ts: toOutput(anchor.ts),
			run_id: anchor.run_id,
			trigger,
			kind,
			result,
			ok: detail.ok !== false && result !== "failed",
			status,
			message: str(detail.message),
			text: kind === "draft" ? str(detail.text) || null : null,
			skip_reason: str(detail.skip_reason) || null,
			failure_kind: str(detail.failure_kind) || null,
			notes,
			answers,
			beats: {
				count: beats.length,
				last_ts: beats.length > 0 ? toOutput(beats[beats.length - 1].ts) : null,
			},
			verification,
		});
	}
	const latest = attempts[attempts.length - 1];
	const work: Record<string, unknown> = {
		item_id: item.id,
		kind: latest?.kind ?? (str(parseDetail(events.at(-1)?.detail ?? null).kind) === "draft" ? "draft" : "agent"),
		trigger: latest?.trigger ?? "auto",
		status: latest?.status ?? null,
		attempts,
	};
	if (tail > 0) {
		const lines = Math.max(1, Math.min(tail, MAX_LOG_LINES));
		work.logs = {
			auto: readLogTail(getAutoLogPath(agentDir, item.id), lines),
			verify: readLogTail(verifyLogPath(agentDir, item.id), lines),
		};
	}
	return work;
}
