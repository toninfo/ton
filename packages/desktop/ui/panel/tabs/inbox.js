// Inbox tab: active, snoozed, muted and ignored items.

import { el, errorText, ton } from "../../common.js";
import { confirmIconButton, emptyState, iconButton, locateBar } from "../../ui-kit.js";
import {
	ackButton,
	ackMany,
	deleteButton,
	deleteMany,
	doNowButton,
	iconAckButton,
	itemNode,
	openAnswerBox,
	selectableList,
} from "../items.js";

/** Keep the ignored group expanded across re-renders (delete, polling, focus). */
let ignoredOpen = false;
/** Current inbox DOM handles for in-place data refresh (search box stays untouched). */
let inboxView = null;
let inboxFocusBound = false;
/** Lightweight client-side filter for the inbox list. */
let inboxFilter = "";
const INBOX_FILTERS = [
	{ id: "approval", label: "需确认", test: (item) => item.needs_approval === true },
	{ id: "answer", label: "需回复", test: (item) => item.needs_answer === true },
	{ id: "urgent", label: "P0/P1", test: (item) => item.urgency === "P0" || item.urgency === "P1" },
];

function inboxViewing(ctx) {
	if (!ctx || ctx.current !== "inbox") return false;
	if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
	if (typeof document !== "undefined" && typeof document.hasFocus === "function" && !document.hasFocus()) return false;
	return true;
}

function inboxFilterBar(ctx, inbox) {
	let active = INBOX_FILTERS.find((filter) => filter.id === inboxFilter);
	if (inboxFilter && !active) {
		inboxFilter = "";
		active = undefined;
	}
	const chips = INBOX_FILTERS.map((filter) => ({
		filter,
		count: inbox.items.filter(filter.test).length,
	})).filter(({ filter, count }) => count > 0 || active?.id === filter.id);
	if (chips.length === 0) return null;
	return el(
		"div.inbox-filters",
		{},
		...chips.map(({ filter, count }) =>
			el(
				`button.inbox-filter${active?.id === filter.id ? ".active" : ""}`,
				{
					type: "button",
					"aria-pressed": active?.id === filter.id ? "true" : "false",
					onclick: async () => {
						inboxFilter = inboxFilter === filter.id ? "" : filter.id;
						await refreshInbox(ctx);
					},
				},
				`${filter.label} ${count}`,
			),
		),
	);
}

function scopeInbox(ctx, inbox) {
	const id = ctx.locateItem?.id;
	if (!id) return inbox;
	return { ...inbox, items: inbox.items.filter((item) => item.id === id) };
}

function inboxNodes(ctx, inbox, query) {
	const locate = locateBar(ctx);
	if (inbox.items.length === 0) {
		return [
			...(locate ? [locate] : []),
			emptyState("inbox", ctx.locateItem?.id ? "未找到这条待办" : query ? "没有匹配的待办" : "没有待办"),
		];
	}
	const filterBar = inboxFilterBar(ctx, inbox);
	const activeFilter = INBOX_FILTERS.find((filter) => filter.id === inboxFilter);
	const filtered = activeFilter ? inbox.items.filter(activeFilter.test) : inbox.items;
	if (filtered.length === 0) {
		return [
			...(locate ? [locate] : []),
			...(filterBar ? [filterBar] : []),
			emptyState("inbox", "没有匹配的待办"),
		];
	}
	const bulk = { text: "已处理所选", confirm: "处理", run: (ids) => ackMany(ctx, ids) };
	const list = selectableList(ctx, "item", bulk);
	/** Snoozed and muted items stay here; they only stop bubbling until their time is up. */
	const snoozed = (item) => item.state === "later" || item.state === "muted";
	const card = (item) => {
		// Notification-like items are read-and-dismiss: one acknowledge button, no snooze/mute.
		// Tasks have no act target, so their primary button acknowledges instead of a failing "马上做".
		const replyButton = (node) =>
			iconButton("message", "回复", () => openAnswerBox(ctx, item, node.querySelector(".item-body") ?? node));
		const approvalButtons = item.needs_approval
			? [
					() =>
						confirmIconButton(
							"shield",
							"确认执行",
							async () => {
								try {
									const result = await ton("approve", item.id);
									ctx.toast(result.message ?? "已确认，继续执行");
									await ctx.navigate("activity");
								} catch (error) {
									ctx.toast(`失败：${errorText(error)}`);
								}
							},
							"再次点击确认执行？",
						),
					() =>
						confirmIconButton(
							"checks",
							"以后这类直接放行",
							async () => {
								try {
									const result = await ton("approve", item.id, "--always");
									ctx.toast(result.message ?? "已确认，以后同类需求直接放行");
									await ctx.navigate("activity");
								} catch (error) {
									ctx.toast(`失败：${errorText(error)}`);
								}
							},
							"再点一次：同意并以后同类直接放行？",
						),
					() =>
						iconButton("x", "拒绝", (event) =>
							void ctx.action(event.currentTarget, "已拒绝", "reject", item.id, "--reason", "用户拒绝执行"),
						),
				]
			: null;
		const verificationAction = (text, decision, primary = false) => () =>
			el(`button.small${primary ? ".primary" : ""}`, {
				type: "button",
				text,
				onclick: async (event) => {
					const button = event.currentTarget;
					if (button.disabled) return;
					button.disabled = true;
					try {
						const result = await ton("verify-decision", item.id, "--decision", decision);
						ctx.toast(result.message ?? text);
						await ctx.navigate("inbox");
					} catch (error) {
						button.disabled = false;
						ctx.toast(`失败：${errorText(error)}`);
					}
				},
			});
		const verificationButtons = item.verification_failed && item.needs_answer
			? [
					verificationAction("继续补缺项", "continue", true),
					verificationAction("接受已完成部分", "accept"),
					verificationAction("关闭", "close"),
				]
			: null;
		const buttons = verificationButtons ?? approvalButtons ?? (item.simple
			? item.state === "working"
				? []
				: [ackButton(ctx, item, item.stream === "notify" ? "收到" : "已处理", "已处理", "--state", "done")]
			: item.state === "ignored"
				? [
						ackButton(ctx, item, "转为待办", "已转回待办", "--state", "reported"),
						iconAckButton(ctx, item, "check", "已处理", "已处理", "--state", "done"),
					]
				: snoozed(item)
					? [
							iconAckButton(ctx, item, "check", "已处理", "已处理", "--state", "done"),
							// Already snoozed; the card shows the wake-up time. Do not offer the same
							// "改到明天" action again, otherwise it looks like the click did nothing
							// and can be repeated indefinitely.
						]
					: item.primary === "done"
						? [
								ackButton(ctx, item, "完成", "已完成", "--state", "done"),
								ackButton(ctx, item, "稍后 2 小时", "2 小时后再提醒", "--state", "later", "--for", "2h"),
								ackButton(ctx, item, "明天再说", "明天再提醒", "--state", "later", "--for", "tomorrow"),
							]
						: [
								// A waiting agent owns the item; the reply box is the next step.
								...(item.needs_answer ? [] : [doNowButton(ctx, item)]),
								iconAckButton(ctx, item, "check", "已处理", "已处理", "--state", "done"),
								ackButton(ctx, item, "稍后 2 小时", "2 小时后再提醒", "--state", "later", "--for", "2h"),
								ackButton(ctx, item, "明天再说", "明天再提醒", "--state", "later", "--for", "tomorrow"),
							]);
		if (item.needs_answer && !verificationButtons) buttons.unshift(replyButton);
		if (!item.simple && item.state !== "ignored" && !snoozed(item)) {
			// Only sources that implement ton_assistant_resolve can actually cancel upstream; for
			// the others "not mine" is weaker than 删除 (which leaves a local tombstone).
			if (item.resolvable) {
				buttons.push(() =>
					el("button.small", {
						text: "不是我的事",
						onclick: (event) => void ctx.action(event.currentTarget, "已标为不是我的事", "dismiss", item.id),
					}),
				);
			}
		}
		buttons.push(() => deleteButton(ctx, "item", item.id));
		return list.add(itemNode(ctx, item, buttons), item.id);
	};
	const active = filtered.filter((item) => item.state !== "ignored");
	const ignored = filtered.filter((item) => item.state === "ignored");
	const nodes = active.map(card);
	if (ignored.length > 0) {
		const summary = el("summary", {}, el("span", { text: `低优先 · 已忽略 ${ignored.length}` }));
		const clear = confirmIconButton("trash", "清空已忽略", () => void deleteMany(ctx, "item", ignored.map((item) => item.id)));
		clear.classList.add("ignored-clear");
		clear.addEventListener("click", (event) => event.stopPropagation());
		summary.append(clear);
		const group = el("details.ignored-group", { open: ignoredOpen }, summary, ...ignored.map(card));
		group.addEventListener("toggle", () => {
			ignoredOpen = group.open;
		});
		nodes.push(group);
	}
	list.refresh();
	return [...(locate ? [locate] : []), ...(filterBar ? [filterBar] : []), list.toolbar, ...nodes];
}

async function renderInbox(ctx) {
	const query = ctx.search.inbox;
	const inbox = await ton("inbox", "--read", ...(query ? ["--query", query] : []), "--json");
	const search = ctx.searchField("inbox", "搜索待办，回车");
	const nodes = inboxNodes(ctx, scopeInbox(ctx, inbox), query);
	const anchor = document.createComment("inbox-end");
	inboxView = { search, anchor, nodes, ctx };
	if (typeof window !== "undefined") {
		window.dispatchEvent(
			new CustomEvent("ton-inbox-read", {
				detail: { unread: Number(inbox?.counts?.pending_unread ?? 0) },
			}),
		);
	}
	if (!inboxFocusBound) {
		inboxFocusBound = true;
		window.addEventListener("focus", () => {
			if (inboxView?.ctx && inboxView.ctx.current === "inbox") void refreshInbox(inboxView.ctx);
		});
	}
	return [search, ...nodes, anchor];
}

async function refreshInbox(ctx) {
	if (ctx.current !== "inbox" || !inboxView) return true;
	const query = ctx.search.inbox;
	const read = inboxViewing(ctx);
	const busy =
		ctx.selectMode ||
		ctx.content.querySelector(".answer-box") ||
		document.activeElement instanceof HTMLInputElement ||
		document.activeElement instanceof HTMLTextAreaElement;
	if (busy) {
		if (read) void ton("inbox", "--read", ...(query ? ["--query", query] : []), "--json").catch(() => {});
		return true;
	}
	try {
		const inbox = await ton("inbox", ...(read ? ["--read"] : []), ...(query ? ["--query", query] : []), "--json");
		if (ctx.current !== "inbox" || !inboxView || !inboxView.anchor.isConnected) return true;
		if (read && typeof window !== "undefined") {
			window.dispatchEvent(
				new CustomEvent("ton-inbox-read", {
					detail: { unread: Number(inbox?.counts?.pending_unread ?? 0) },
				}),
			);
		}
		const nodes = inboxNodes(ctx, scopeInbox(ctx, inbox), query);
		const anchor = inboxView.anchor;
		for (const node of nodes) anchor.before(node);
		for (const node of inboxView.nodes) node.remove();
		inboxView.nodes = nodes;
	} catch {
		// Keep current content; the next refresh retries.
	}
	return true;
}

export const inboxTab = {
	label: "待办",
	icon: "inbox",
	render: renderInbox,
	live: true,
	refresh(ctx) {
		return refreshInbox(ctx);
	},
	leave() {
		inboxView = null;
	},
	clearFiltersForFocus() {
		inboxFilter = "";
	},
};
