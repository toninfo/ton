/** Per-message feedback processing state shown beside chat replies. */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "./fs-atomic.ts";
import { acquireNamedLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";
import { isRecord, str } from "./util.ts";

export type FeedbackStatusState = "pending" | "done" | "failed";

export interface FeedbackStatusRecord {
	id: string;
	message_id?: string;
	at: string;
	updated_at: string;
	reason: string;
	status: FeedbackStatusState;
	attempts: number;
	summary?: string;
	error?: string;
}

export interface FeedbackStatusFile {
	schema: 1;
	records: FeedbackStatusRecord[];
}

const MAX_RECORDS = 150;
const STATUS_LOCK = "feedback-status";
const STATUS_LOCK_WAIT_MS = 2_000;
const STATUS_LOCK_MAX_AGE_MS = 30_000;

export function feedbackStatusPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "feedback-status.json");
}

function parseRecord(raw: unknown): FeedbackStatusRecord | undefined {
	if (!isRecord(raw)) return undefined;
	const id = str(raw.id).trim();
	const at = str(raw.at);
	if (!id || !at) return undefined;
	const status: FeedbackStatusState = raw.status === "done" || raw.status === "failed" ? raw.status : "pending";
	const messageId = str(raw.message_id).trim();
	return {
		id,
		...(messageId ? { message_id: messageId } : {}),
		at,
		updated_at: str(raw.updated_at) || at,
		reason: str(raw.reason).slice(0, 1000),
		status,
		attempts:
			typeof raw.attempts === "number" && Number.isFinite(raw.attempts) ? Math.max(0, Math.floor(raw.attempts)) : 0,
		...(str(raw.summary).trim() ? { summary: str(raw.summary).trim().slice(0, 300) } : {}),
		...(str(raw.error).trim() ? { error: str(raw.error).trim().slice(0, 500) } : {}),
	};
}

export function loadFeedbackStatuses(agentDir: string): FeedbackStatusRecord[] {
	const path = feedbackStatusPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const raw = isRecord(parsed) && Array.isArray(parsed.records) ? parsed.records : [];
		return raw
			.map(parseRecord)
			.filter((record): record is FeedbackStatusRecord => record !== undefined)
			.slice(-MAX_RECORDS);
	} catch {
		return [];
	}
}

function saveFeedbackStatuses(agentDir: string, records: FeedbackStatusRecord[]): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWriteFile(
		feedbackStatusPath(agentDir),
		`${JSON.stringify({ schema: 1, records: records.slice(-MAX_RECORDS) }, null, 2)}\n`,
	);
}

async function mutateStatuses(agentDir: string, mutate: (records: FeedbackStatusRecord[]) => void): Promise<void> {
	const lock = await acquireNamedLock(
		agentDir,
		STATUS_LOCK,
		{ owner: "feedback-status" },
		STATUS_LOCK_WAIT_MS,
		STATUS_LOCK_MAX_AGE_MS,
	);
	if (!lock) return;
	try {
		const records = loadFeedbackStatuses(agentDir);
		mutate(records);
		saveFeedbackStatuses(agentDir, records);
	} finally {
		lock.release();
	}
}

/** Create (or replace) the pending record for a submitted feedback item. */
export async function recordFeedbackStatus(
	agentDir: string,
	input: { id: string; messageId?: string; at: string; reason: string },
): Promise<FeedbackStatusRecord> {
	const record: FeedbackStatusRecord = {
		id: input.id,
		...(input.messageId?.trim() ? { message_id: input.messageId.trim() } : {}),
		at: input.at,
		updated_at: input.at,
		reason: input.reason.slice(0, 1000),
		status: "pending",
		attempts: 0,
	};
	await mutateStatuses(agentDir, (records) => {
		const index = records.findIndex((entry) => entry.id === record.id);
		if (index >= 0) records[index] = record;
		else records.push(record);
	});
	return record;
}

/** Update a feedback record after a review attempt; empty summary/error clears the field. */
export async function updateFeedbackStatus(
	agentDir: string,
	id: string,
	patch: { status?: FeedbackStatusState; attempts?: number; summary?: string; error?: string },
	now = new Date(),
): Promise<void> {
	await mutateStatuses(agentDir, (records) => {
		const record = records.find((entry) => entry.id === id);
		if (!record) return;
		if (patch.status) record.status = patch.status;
		if (patch.attempts !== undefined) record.attempts = Math.max(0, Math.floor(patch.attempts));
		if (patch.summary !== undefined) {
			if (patch.summary.trim()) record.summary = patch.summary.trim().slice(0, 300);
			else delete record.summary;
		}
		if (patch.error !== undefined) {
			if (patch.error.trim()) record.error = patch.error.trim().slice(0, 500);
			else delete record.error;
		}
		record.updated_at = now.toISOString();
	});
}

/** Latest feedback record for each chat message. */
export function latestFeedbackStatuses(agentDir: string): Map<string, FeedbackStatusRecord> {
	const latest = new Map<string, FeedbackStatusRecord>();
	for (const record of loadFeedbackStatuses(agentDir)) {
		if (!record.message_id) continue;
		const existing = latest.get(record.message_id);
		if (!existing || record.updated_at >= existing.updated_at) latest.set(record.message_id, record);
	}
	return latest;
}
