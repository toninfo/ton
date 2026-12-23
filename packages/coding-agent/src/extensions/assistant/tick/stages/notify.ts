/**
 * Notification policy: choose which reported items bubble now, respecting quiet hours, the minimum
 * gap, the daily cap, repeat-key grouping and the card limit. Inbox-only and merged items still get
 * their timestamps/events so the next round does not reconsider them immediately.
 */

import { inQuietHours, MINUTE, toStored, ulid } from "../../../time.ts";
import type { ItemRow } from "../../types.ts";
import { isNotifyItem } from "../../view.ts";
import type { TickContext } from "../context.ts";
import { remindedRecently, repeatKeyOf, urgencyRank } from "../policy.ts";

export function runNotify(ctx: TickContext): { batchItems: ItemRow[]; held: string; quiet: boolean } {
	const { store, settings, now, runId } = ctx;
	const force = ctx.options.force === true;
	const quiet = !force && inQuietHours(now, settings.quietHours);
	let batchItems: ItemRow[];
	let held = "";
	{
		const due = store
			.listByStates(["reported"])
			// Notify CLI rows are one-shot notices: once delivered (immediate --bubble or one tick),
			// they stay in the inbox until handled instead of resurfacing on the cooldown cycle.
			// Flow updates (notify rows with a `ref`) are part of the task card, never standalone cards.
			.filter((item) => !isNotifyItem(item) || item.notified_at === null)
			.filter((item) => force || !remindedRecently(item, settings, now))
			.sort((a, b) => urgencyRank(a.urgency) - urgencyRank(b.urgency));
		const lastNotified = store.lastNotifiedAt();
		const inGap =
			!force &&
			lastNotified !== undefined &&
			lastNotified > toStored(new Date(now.getTime() - settings.minGapMinutes * MINUTE));
		// dailyCap <= 0 表示不封顶，只有正数才按当日已提醒数扣减预算。
		let budget = Number.POSITIVE_INFINITY;
		if (!force && settings.dailyCap > 0) {
			budget = Math.max(0, settings.dailyCap - store.countNotifiedToday(now));
		}
		const shown: ItemRow[] = [];
		const inboxOnly: ItemRow[] = [];
		/** repeat_key groups share one notification; the first (most urgent) item is the face. */
		const groups = new Map<string, { repr: ItemRow; count: number }>();
		const merged: { item: ItemRow; into: string }[] = [];
		for (const item of due) {
			const p0 = item.urgency === "P0";
			if (!p0) {
				if (quiet) {
					held = "静默时段";
					continue;
				}
				if (inGap) {
					held = `距上次提醒不足 ${settings.minGapMinutes} 分钟`;
					continue;
				}
				if (budget <= 0) {
					held = `今日提醒已达上限 ${settings.dailyCap}`;
					continue;
				}
				budget--;
			}
			const key = repeatKeyOf(item);
			if (key) {
				const group = groups.get(key);
				if (group) {
					group.count++;
					merged.push({ item, into: group.repr.id });
					continue;
				}
				groups.set(key, { repr: item, count: 1 });
			}
			if (shown.length < settings.maxCardsPerWindow) shown.push(item);
			else inboxOnly.push(item);
		}
		const batchId = shown.length > 0 ? `b_${ulid(now)}` : null;
		store.transaction(() => {
			for (const item of shown) {
				store.updateItem(item.id, {
					notified_at: toStored(now),
					reported_at: item.reported_at ?? toStored(now),
					batch_id: batchId,
				});
				store.event({
					now,
					actor: "system",
					action: "notified",
					itemId: item.id,
					runId,
					detail: { batch: batchId },
				});
			}
			for (const item of inboxOnly) {
				store.updateItem(item.id, {
					notified_at: toStored(now),
					reported_at: item.reported_at ?? toStored(now),
				});
				store.event({ now, actor: "system", action: "inbox_only", itemId: item.id, runId });
			}
			for (const entry of merged) {
				store.updateItem(entry.item.id, {
					notified_at: toStored(now),
					reported_at: entry.item.reported_at ?? toStored(now),
				});
				store.event({
					now,
					actor: "system",
					action: "merged",
					itemId: entry.item.id,
					runId,
					detail: { into: entry.into },
				});
			}
			for (const group of groups.values()) {
				if (group.count > 1) {
					store.updateItem(group.repr.id, { why: `${group.repr.why}（同类共 ${group.count} 条）` });
				}
			}
		});
		batchItems = shown.map((item) => store.getItem(item.id)!);
	}
	return { batchItems, held, quiet };
}
