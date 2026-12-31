/**
 * Short-window duplicate convergence.
 *
 * Sources occasionally expose the same thing under two different stable keys (two rows for one
 * mail thread, two memory tasks with the same title). Ingesting both as separate open items makes
 * Shui notify twice and dispatch two work agents for the same job. A duplicate is the same
 * server/stream, the same normalized title AND content, and an observed time within a short
 * window. Title-only matching is too loose: archived WeChat days share a date title, email
 * replies share a subject, and several memory tasks share a generated title. The first item stays
 * canonical; later keys are recorded as aliases and shown as a count on it.
 */

import type { AssistantStore, DuplicateRow } from "./store.ts";
import { type Candidate, type ItemRow, OPEN_STATES } from "./types.ts";

export const DUPLICATE_WINDOW_MS = 15 * 60_000;

const TITLE_PUNCTUATION = /[\s　·,，.。!！?？:：;；\-—_~`"'“”‘’()（）[\]【】{}<>《》/\\]/g;
const GENERIC_TITLE =
	/^(?:\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?|\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}:\d{2}(?::\d{2})?|\d+)$/;

function normalizeText(value: string): string {
	return value.trim().toLowerCase().replace(TITLE_PUNCTUATION, "");
}

export function duplicateTitleKey(title: string): string {
	return normalizeText(title);
}

/** Identity for duplicate convergence: meaningful title plus identical content. */
export function isGenericDuplicateTitle(title: string): boolean {
	return GENERIC_TITLE.test(title.trim());
}

export function duplicateContentKey(input: {
	title: string;
	context?: string | null;
	payload?: Record<string, unknown>;
}): string {
	const title = duplicateTitleKey(input.title);
	if (title.length < 4 || GENERIC_TITLE.test(input.title.trim())) return "";
	const why = typeof input.payload?.why === "string" ? input.payload.why : "";
	const body = normalizeText([input.context ?? "", why].filter(Boolean).join("\n"));
	if (body.length < 4) return "";
	return `${title}\u0000${body}`;
}

function parsePayload(item: Pick<ItemRow, "payload">): Record<string, unknown> {
	try {
		const parsed = JSON.parse(item.payload) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function candidateObservedMs(candidate: Pick<Candidate, "observedAt">, fallback: Date): number {
	const ms = Date.parse(candidate.observedAt);
	return Number.isFinite(ms) ? ms : fallback.getTime();
}

function itemObservedMs(item: ItemRow): number {
	const payload = parsePayload(item);
	const observed = typeof payload.observedAt === "string" ? Date.parse(payload.observedAt) : Number.NaN;
	if (Number.isFinite(observed)) return observed;
	const seen = Date.parse(item.first_seen_at);
	return Number.isFinite(seen) ? seen : 0;
}

function itemAsCandidate(item: ItemRow): Candidate {
	const payload = parsePayload(item);
	return {
		id: item.id,
		server: item.server,
		stream: item.stream,
		itemKey: item.item_key,
		title: item.title,
		context: item.context ?? "",
		urgencyHint: item.urgency,
		observedAt: new Date(itemObservedMs(item)).toISOString(),
		suggested: item.suggested ?? "none",
		payload,
	};
}

const STATE_RANK: Record<string, number> = {
	working: 0,
	reported: 1,
	later: 2,
	muted: 3,
	new: 4,
	ignored: 5,
};

function compareCanonical(a: ItemRow, b: ItemRow): number {
	const rank = (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9);
	if (rank !== 0) return rank;
	return a.first_seen_at.localeCompare(b.first_seen_at) || a.id.localeCompare(b.id);
}

function eligibleForDuplicate(item: { server: string; payload: Record<string, unknown> }): boolean {
	// `ton` server rows are deliberate system alerts/notifications with their own task refs.
	if (item.server === "ton") return false;
	return !item.payload.ref;
}

/** Find the best existing open item a new candidate should merge into. */
export function findOpenDuplicateCanonical(
	store: AssistantStore,
	candidate: Candidate,
	now = new Date(),
): ItemRow | undefined {
	if (!eligibleForDuplicate({ server: candidate.server, payload: candidate.payload })) return undefined;
	const key = duplicateContentKey(candidate);
	if (!key) return undefined;
	const observed = candidateObservedMs(candidate, now);
	const matches = store.listByStates(OPEN_STATES, { server: candidate.server, stream: candidate.stream }).filter(
		(item) =>
			duplicateContentKey({
				title: item.title,
				context: item.context,
				payload: parsePayload(item),
			}) === key &&
			Math.abs(itemObservedMs(item) - observed) <= DUPLICATE_WINDOW_MS &&
			!(candidate.urgencyHint === "P0" && item.state === "ignored"),
	);
	return matches.sort(compareCanonical)[0];
}

/** Record an alias; emits an event on the canonical item only the first time this key merges. */
export function recordDuplicateMerge(
	store: AssistantStore,
	canonical: ItemRow,
	candidate: Candidate,
	now: Date,
	runId?: number,
): void {
	const observedAt = new Date(candidateObservedMs(candidate, now)).toISOString();
	const prior = store.findDuplicate(candidate.server, candidate.stream, candidate.itemKey);
	store.recordDuplicate({
		server: candidate.server,
		stream: candidate.stream,
		itemKey: candidate.itemKey,
		canonicalId: canonical.id,
		title: candidate.title,
		context: candidate.context ?? "",
		observedAt,
		now,
	});
	if (candidate.urgencyHint < canonical.urgency) {
		store.updateItem(canonical.id, { urgency: candidate.urgencyHint });
	}
	if (prior?.canonical_id === canonical.id) return;
	store.event({
		now,
		actor: "system",
		action: "duplicate_merged",
		itemId: canonical.id,
		runId,
		detail: {
			server: candidate.server,
			stream: candidate.stream,
			key: candidate.itemKey,
			title: candidate.title,
			observedAt,
		},
	});
}

/**
 * Collapse duplicate open rows that were created before convergence existed. Every duplicate
 * keeps its row/events in history (`done` / `duplicate_merged`) and becomes an alias on the
 * canonical item so inbox counts and future ticks stay consistent.
 */
export function absorbExistingDuplicates(store: AssistantStore, now: Date, runId?: number): number {
	const rows = store
		.listByStates(OPEN_STATES)
		.filter((item) => eligibleForDuplicate({ server: item.server, payload: parsePayload(item) }))
		.map((item) => ({
			item,
			key: duplicateContentKey({
				title: item.title,
				context: item.context,
				payload: parsePayload(item),
			}),
			observed: itemObservedMs(item),
		}))
		.filter((entry) => entry.key)
		.sort(
			(a, b) =>
				`${a.item.server}\u0000${a.item.stream}\u0000${a.key}`.localeCompare(
					`${b.item.server}\u0000${b.item.stream}\u0000${b.key}`,
				) ||
				a.observed - b.observed ||
				a.item.id.localeCompare(b.item.id),
		);
	let absorbed = 0;
	for (let index = 0; index < rows.length; ) {
		const first = rows[index];
		if (!first) break;
		const group = [first];
		let next = index + 1;
		while (
			next < rows.length &&
			rows[next]?.item.server === first.item.server &&
			rows[next]?.item.stream === first.item.stream &&
			rows[next]?.key === first.key &&
			(rows[next]?.observed ?? 0) - first.observed <= DUPLICATE_WINDOW_MS
		) {
			const entry = rows[next];
			if (entry) group.push(entry);
			next += 1;
		}
		if (group.length > 1) {
			const canonical = group.map((entry) => entry.item).sort(compareCanonical)[0];
			if (canonical) {
				for (const { item: duplicate } of group) {
					if (duplicate.id === canonical.id) continue;
					if (duplicate.state === "working" || duplicate.needs_approval === 1 || duplicate.needs_answer === 1) {
						continue;
					}
					recordDuplicateMerge(store, canonical, itemAsCandidate(duplicate), now, runId);
					store.setState(duplicate.id, {
						to: "done",
						now,
						actor: "system",
						reason: "duplicate_merged",
						runId,
					});
					absorbed += 1;
				}
			}
		}
		index = next;
	}
	return absorbed;
}

/** Is another open item with the same source/title window already being worked? */
export function duplicateInFlight(store: AssistantStore, item: ItemRow): ItemRow | undefined {
	if (!eligibleForDuplicate({ server: item.server, payload: parsePayload(item) })) return undefined;
	const key = duplicateContentKey({ title: item.title, context: item.context, payload: parsePayload(item) });
	if (!key) return undefined;
	const observed = itemObservedMs(item);
	return store.listByStates(["working"], { server: item.server, stream: item.stream }).find(
		(other) =>
			other.id !== item.id &&
			duplicateContentKey({
				title: other.title,
				context: other.context,
				payload: parsePayload(other),
			}) === key &&
			Math.abs(itemObservedMs(other) - observed) <= DUPLICATE_WINDOW_MS,
	);
}

export function duplicateSummary(rows: readonly DuplicateRow[]): { count: number; latest: string } {
	const sorted = [...rows].sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
	const latest = sorted[0];
	return {
		count: rows.length + 1,
		latest: (latest?.context || latest?.title || "").trim().slice(0, 200),
	};
}
