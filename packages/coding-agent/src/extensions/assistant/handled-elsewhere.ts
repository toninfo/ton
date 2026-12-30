/** Settle pending questions whose source conversation shows the user already replied elsewhere. */

import { WECHAT_SERVER, wechatSelfReplyAfter } from "./sources/wechat.ts";
import type { AssistantStore, EventRow } from "./store.ts";
import type { ItemRow } from "./types.ts";
import { isRecord, str } from "./util.ts";

const OPEN_STATES = ["new", "reported", "working", "later", "muted", "ignored"] as const;

function parseJson(raw: string | null | undefined): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

/** When the current occurrence of this item started, plus the source observation time it came from. */
function triggerTime(item: ItemRow, events: readonly EventRow[]): number | undefined {
	let start = Date.parse(item.reported_at ?? item.first_seen_at);
	if (!Number.isFinite(start)) return undefined;
	for (const event of events) {
		if (event.action !== "reopen") continue;
		const at = Date.parse(event.ts);
		if (Number.isFinite(at) && at > start) start = at;
	}
	let trigger = start;
	for (const event of events) {
		if (event.action !== "auto_handle") continue;
		const at = Date.parse(event.ts);
		if (!Number.isFinite(at) || at < start - 1_000) continue;
		const observed = Date.parse(str(parseJson(event.detail).observed));
		if (Number.isFinite(observed) && observed < trigger) trigger = observed;
	}
	return trigger;
}

/**
 * For direct WeChat questions, if the user's own account sent a message after the triggering
 * incoming message, the pending question was already handled outside Ton. Close it locally
 * without dispatching work or writing back to the source.
 */
export function autoSettleHandledWechatItems(
	agentDir: string,
	store: AssistantStore,
	now: Date,
	onlyItemId?: string,
): number {
	const candidates = store
		.listByStates([...OPEN_STATES], { server: WECHAT_SERVER })
		.filter(
			(item) => item.needs_answer === 1 && item.needs_approval === 0 && (!onlyItemId || item.id === onlyItemId),
		);
	let settled = 0;
	for (const item of candidates) {
		const payload = parseJson(item.payload);
		const refs = isRecord(payload.refs) ? payload.refs : {};
		const session = str(refs.session);
		if (!session || str(refs.kind) !== "dm") continue;
		const trigger = triggerTime(item, store.eventsForItem(item.id));
		if (trigger === undefined) continue;
		const repliedAt = wechatSelfReplyAfter(agentDir, session, new Date(trigger).toISOString());
		if (!repliedAt) continue;
		store.transaction(() => {
			store.event({
				now,
				actor: "system",
				action: "handled_elsewhere",
				itemId: item.id,
				detail: { reason: "wechat_user_replied", at: repliedAt, session },
			});
			store.setState(item.id, { to: "done", now, actor: "system", reason: "handled_elsewhere" });
		});
		settled += 1;
	}
	return settled;
}
