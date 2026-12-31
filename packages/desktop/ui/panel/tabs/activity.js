// Activity tab: automatic work entries, filters and the 25 s status poll.

import { el, errorText, relativeTime, shortTime, ton, workAgentName } from "../../common.js";
import { icon } from "../../icons.js";
import { confirmIconButton, copyButton, emptyState, iconButton, locateBar } from "../../ui-kit.js";
import {
	activityResultMeta,
	deleteMany,
	noteNode,
	openAnswerBox,
	openTrace,
	selectableList,
	verificationNode,
} from "../items.js";
import { PAGE } from "../context.js";

/** Activity pages loaded beyond the first: the 25 s poll must not rebuild the feed once > 1. */
let activityPages = 1;
/** Activity feed filter, shared by the metric click and the "load more" request. */
let ACTIVITY_FILTER = { kind: "", trigger: "", hours: 0, status: "" };
/** How many entries the activity tab fetches; "load more" raises it and re-renders. */
let activityLimit = 0;
/** Expanded work traces, keyed by item id: the poll must not collapse them. */
export const ACTIVITY_OPEN = new Set();
/** The current activity tab skeleton, so filter clicks only reload the list below. */
let activityView = null;

function activityFilterArgs() {
	const args = [];
	if (ACTIVITY_FILTER.kind) args.push("--kind", ACTIVITY_FILTER.kind);
	if (ACTIVITY_FILTER.trigger) args.push("--trigger", ACTIVITY_FILTER.trigger);
	if (ACTIVITY_FILTER.hours > 0) args.push("--hours", String(ACTIVITY_FILTER.hours));
	return args;
}

function activityFilterActive() {
	return Boolean(ACTIVITY_FILTER.kind || ACTIVITY_FILTER.trigger || ACTIVITY_FILTER.hours > 0 || ACTIVITY_FILTER.status);
}

function resetActivityFilter() {
	ACTIVITY_FILTER = { kind: "", trigger: "", hours: 0, status: "" };
	activityLimit = PAGE;
}

function showLoading(ctx) {
	ctx.content.replaceChildren(el("div.loading", {}, el("span.spinner"), el("span", { text: "加载中…" })));
}

function toggleActivityKind(kind, ctx) {
	const same = ACTIVITY_FILTER.kind === kind && ACTIVITY_FILTER.hours === 24 && !ACTIVITY_FILTER.status;
	resetActivityFilter();
	if (!same) ACTIVITY_FILTER = { kind, trigger: "auto", hours: 24, status: "" };
	ctx.search.activity = "";
	ctx.focusSearch = false;
	reloadActivity(ctx);
}

function toggleActivityStatus(status, ctx) {
	ACTIVITY_FILTER.status = ACTIVITY_FILTER.status === status ? "" : status;
	activityLimit = PAGE;
	reloadActivity(ctx);
}

/** Bucket used by the "失败 / 跳过" links on the metric tiles. */
function entryStatusKey(entry) {
	if (entry.kind === "draft" && entry.result === "skipped") return "skipped";
	if (entry.result === "failed" || entry.status === "failed" || entry.status === "timeout") return "failed";
	return "ok";
}

function activityStatusLink(text, status, ctx) {
	const link = el("span.act-metric-link", { text });
	link.addEventListener("click", (event) => {
		event.stopPropagation();
		toggleActivityStatus(status, ctx);
	});
	return link;
}

function activityMetric(kind, value, label, detail, links, ctx) {
	const active = ACTIVITY_FILTER.kind === kind;
	const body = [
		el("span.act-metric-main", {}, el("span.act-num", { text: String(value ?? 0) }), el("span.act-lbl", { text: label })),
	];
	const sub = [];
	if (detail) sub.push(el("span", { text: detail }));
	for (const link of links ?? []) {
		if (sub.length > 0) sub.push(el("span", { text: " · " }));
		sub.push(link);
	}
	if (sub.length > 0) body.push(el("span.act-sub", {}, ...sub));
	return el(
		`button.act-metric${active ? " active" : ""}`,
		{
			type: "button",
			"aria-pressed": String(active),
			onclick: () => toggleActivityKind(kind, ctx),
		},
		...body,
	);
}

function activityFilterBar(ctx) {
	if (!activityFilterActive()) return null;
	const chips = [];
	const chip = (text, clear) =>
		el(
			"span.act-filter-chip",
			{},
			el("span", { text }),
			el("button.act-filter-x", { type: "button", title: "清除筛选", "aria-label": "清除筛选", onclick: clear }, "×"),
		);
	if (ACTIVITY_FILTER.kind) {
		chips.push(chip(ACTIVITY_FILTER.kind === "draft" ? "预起草回复" : `派发${workAgentName()}`, () => {
			resetActivityFilter();
			reloadActivity(ctx);
		}));
	}
	if (ACTIVITY_FILTER.status) {
		chips.push(chip(ACTIVITY_FILTER.status === "skipped" ? "仅跳过" : "仅失败", () => toggleActivityStatus(ACTIVITY_FILTER.status, ctx)));
	}
	if (ACTIVITY_FILTER.hours > 0) {
		chips.push(chip(`最近 ${ACTIVITY_FILTER.hours} 小时`, () => {
			ACTIVITY_FILTER.hours = 0;
			activityLimit = PAGE;
			reloadActivity(ctx);
		}));
	}
	const clear = el("button.act-filter-clear", {
		type: "button",
		text: "清除筛选",
		onclick: () => {
			resetActivityFilter();
			reloadActivity(ctx);
		},
	});
	return el("div.act-filters", {}, ...chips, el("span.spacer"), clear);
}

/** One card per work item: attempts are folded into a single stage strip. */
function activityGroups(entries) {
	const map = new Map();
	for (const entry of entries) {
		const key = entry.item?.id ? `${entry.item.id}:${entry.kind}` : `event:${entry.event_id}`;
		let group = map.get(key);
		if (!group) {
			group = { key, item: entry.item, kind: entry.kind, entries: [] };
			map.set(key, group);
		}
		group.entries.push(entry);
	}
	for (const group of map.values()) {
		group.entries.sort((left, right) => left.event_id - right.event_id);
		group.latest = group.entries[group.entries.length - 1];
		group.first = group.entries[0];
	}
	return [...map.values()].sort((left, right) => right.latest.event_id - left.latest.event_id);
}

function visibleActivityGroups(groups, includeSkipped = true) {
	let list = includeSkipped ? groups : groups.filter((group) => entryStatusKey(group.latest) !== "skipped");
	const wanted = ACTIVITY_FILTER.status;
	if (wanted) list = list.filter((group) => entryStatusKey(group.latest) === wanted);
	return list;
}

function workGroupCard(ctx, group) {
	const item = group.item;
	const latest = group.latest;
	const meta = activityResultMeta(latest);
	const attempts = group.entries.length;
	const notes = group.entries.flatMap((entry) => entry.notes ?? []).slice(-2);
	const info = [
		latest.trigger === "manual" ? "手动启动" : "自动处理",
		group.kind === "draft" ? "预起草回复" : `交给${workAgentName()}`,
		attempts > 1 ? `${attempts} 次` : "",
		item ? item.source_label : "",
		relativeTime(latest.ts),
		latest.run_id ? `#${latest.run_id}` : "",
	].filter(Boolean);
	const skipped = group.kind === "draft" && latest.result === "skipped";
	const body = el(
		"div.item-body",
		{},
		el(
			"div.item-title-row",
			{},
			el("span.item-title", { text: item?.title ?? "（事项已清理）", title: item?.title ?? "" }),
			el(`span.badge.${meta.tone}`, {}, el("span.badge-dot"), meta.label),
		),
		el("div.item-meta", { text: info.join(" · ") }),
	);
	if (item?.why && item.why.trim() !== (item.title ?? "").trim()) {
		body.append(el("div.act-why", { text: item.why }));
	}
	if (group.kind === "agent") {
		const recent = group.entries.flatMap((entry) => entry.notes ?? []).slice(-2);
		for (const note of recent) body.append(noteNode(note));
		if (latest.verification) body.append(verificationNode(latest.verification));
		if (recent.length === 0 && !latest.verification) {
			const running = ["running", "launched", "progress", "verifying"].includes(latest.status);
			body.append(
				el("div.act-message", {
					text: running ? "已派发，等待代理回写" : latest.message || "没有回写",
				}),
			);
		}
	} else {
		const withText = [...group.entries].reverse().find((entry) => entry.text);
		if (skipped) {
			body.append(el("div.act-skip", { text: latest.message || "上下文不足，未起草" }));
		} else if (withText?.text) {
			body.append(
				el("div.act-draft", {}, el("pre", { text: withText.text }), el("div.act-draft-foot", {}, copyButton(withText.text))),
			);
		} else if (latest.result === "failed") {
			body.append(el("div.act-message", { text: latest.message }));
		}
	}
	const card = el(
		"article.act-card",
		{ dataset: item?.id ? { itemId: item.id } : {} },
		el(`div.tile.${meta.tone}`, {}, icon(meta.glyph, 17)),
		body,
	);
	const foot = el("div.act-foot");
	if (item?.needs_approval) {
		foot.append(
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
			iconButton("x", "拒绝", async () => {
				try {
					await ton("reject", item.id, "--reason", "用户拒绝执行");
					ctx.toast("已拒绝");
					await ctx.navigate("activity");
				} catch (error) {
					ctx.toast(`失败：${errorText(error)}`);
				}
			}),
		);
	} else if (item?.needs_answer) {
		foot.append(iconButton("message", "回复", () => openAnswerBox(ctx, item, body)));
	}
	if (item) {
		foot.append(
			el(
				"button.link.icon-button",
				{ type: "button", title: "查看过程", "aria-label": "查看过程", onclick: (event) => void openTrace(ctx, item, card, event.currentTarget, ACTIVITY_OPEN) },
				icon("list", 13),
			),
		);
	}
	if (item && ["running", "launched", "progress"].includes(latest.status)) {
		foot.append(
			confirmIconButton(
				"stop",
				"停止运行",
				async () => {
					try {
						const result = await ton("stop", item.id);
						ctx.toast(result.message ?? "已停止");
						await ctx.navigate("activity");
					} catch (error) {
						ctx.toast(`停止失败：${errorText(error)}`);
					}
				},
				"再点一次停止运行？",
			),
		);
	}
	if (item && latest.can_rerun) {
		foot.append(
			iconButton("refresh", "重新运行", async (event) => {
				const button = event.currentTarget;
				button.disabled = true;
				try {
					const result = await ton("retry", item.id);
					ctx.toast(result.message ?? "已重新运行");
					await ctx.navigate("activity");
				} catch (error) {
					ctx.toast(`失败：${errorText(error)}`);
					button.disabled = false;
				}
			}),
		);
	}
	foot.append(
		confirmIconButton("trash", "删除记录", () => {
			void deleteMany(
				ctx,
				"activity",
				group.entries.map((entry) => entry.event_id),
			);
		}),
	);
	body.append(foot);
	return card;
}

function activityStatus(ctx, activity) {
	const settings = activity.settings ?? {};
	const summary = activity.summary_24h ?? {};
	const agent = summary.agent ?? {};
	const draft = summary.draft ?? {};
	const running = Boolean(ctx.shell?.running);
	const last = activity.last_run;
	const head = el(
		"div.act-head",
		{},
		el(
			"span.act-live",
			{},
			el(`span.dot${running ? ".running" : ""}`),
			running ? "正在刷新…" : "空闲",
		),
		running && ctx.shell?.started_at_ms ? el("span.act-sub", { text: `开始于 ${relativeTime(ctx.shell.started_at_ms)}` }) : null,
		last
			? el("span.act-sub", {
					text: `上次运行 ${shortTime(last.started_at)} · ${last.decision === "report" ? "上报" : "静默"}${last.reason ? ` · ${last.reason}` : ""}`,
				})
			: el("span.act-sub", { text: "还没有运行记录" }),
		el("span.spacer"),
		el(
			"span.act-chip",
			{},
			icon("bolt", 12),
			settings.auto_handle === false
				? "自动处理已关"
				: `自动处理 · ${settings.coding_agent_label ?? settings.coding_agent ?? "自动"}`,
		),
		el("span.act-chip", { text: settings.full_auto === true ? "全自主 · 开" : "全自主 · 关" }),
		settings.paused_until ? el("span.act-chip", { text: `暂停至 ${shortTime(settings.paused_until)}` }) : null,

	);
	const agentLinks = [];
	if (agent.failed > 0) agentLinks.push(activityStatusLink(`失败 ${agent.failed}`, "failed", ctx));
	const draftLinks = [];
	if (draft.failed > 0) draftLinks.push(activityStatusLink(`失败 ${draft.failed}`, "failed", ctx));
	if (draft.skipped > 0) draftLinks.push(activityStatusLink(`跳过 ${draft.skipped}`, "skipped", ctx));
	const quiet = (agent.total ?? 0) === 0 && (draft.total ?? 0) === 0 && (draft.skipped ?? 0) === 0;
	const node = el(
		"section.act-status",
		{},
		head,
		quiet
			? el("div.act-none", { text: "最近 24 小时没有派发或起草" })
			: [
					el("div.act-caption", { text: "最近 24 小时" }),
					el(
						"div.act-metrics",
						{},
						activityMetric("agent", agent.total, `派发${workAgentName()}`, agent.attempts > agent.total ? `${agent.attempts} 次` : "", agentLinks, ctx),
						activityMetric("draft", draft.total, "预起草回复", "", draftLinks, ctx),
					),
				],
	);
	if (last?.error) node.append(el("div.act-error", { text: last.error }));
	return node;
}

function activityQueryArgs(ctx) {
	const args = ["--limit", String(activityLimit || PAGE), ...activityFilterArgs()];
	const query = ctx.locateItem?.id || ctx.search.activity;
	if (query) args.push("--query", query);
	return args;
}

function fetchActivity(ctx) {
	return ton("activity", ...activityQueryArgs(ctx));
}

function updateActivityMetrics() {
	const top = activityView?.top;
	if (!top) return;
	const kinds = ["agent", "draft"];
	top.querySelectorAll(".act-metric").forEach((button, index) => {
		const active = ACTIVITY_FILTER.kind === kinds[index];
		button.classList.toggle("active", active);
		button.setAttribute("aria-pressed", String(active));
	});
}

function renderActivityList(ctx, activity, host) {
	const entries = [...(activity.entries ?? [])].sort((left, right) => right.event_id - left.event_id);
	activityPages = Math.max(1, Math.ceil(entries.length / PAGE));
	const includeSkipped =
		Boolean(ctx.locateItem?.id || ctx.search.activity) || Boolean(ACTIVITY_FILTER.kind) || Boolean(ACTIVITY_FILTER.status);
	const groups = visibleActivityGroups(activityGroups(entries), includeSkipped);
	if (entries.length === 0 || groups.length === 0) {
		host.replaceChildren(
			activityFilterActive()
				? emptyState("sparkles", "没有匹配的工作项", "换个筛选或清除筛选")
				: emptyState(
						"sparkles",
						ctx.locateItem?.id ? "未找到这条记录" : ctx.search.activity ? "没有匹配的记录" : "最近没有自动处理记录",
					),
		);
		return;
	}
	const groupEventIds = new Map(groups.map((group) => [group.key, group.entries.map((entry) => entry.event_id)]));
	const list = selectableList(ctx, "activity", null, (key) => groupEventIds.get(key) ?? []);
	const nodes = [list.toolbar];
	for (const group of groups) nodes.push(list.add(workGroupCard(ctx, group), group.key));
	list.refresh();
	if (entries.length >= (activityLimit || PAGE)) {
		const more = el("button.load-more", { text: "加载更多" });
		more.addEventListener("click", () => {
			more.disabled = true;
			activityLimit += PAGE;
			void refreshActivityList(ctx);
		});
		nodes.push(more);
	}
	host.replaceChildren(...nodes);
}

async function refreshActivityList(ctx) {
	if (!activityView) {
		showLoading(ctx);
		void ctx.navigate("activity");
		return;
	}
	updateActivityMetrics();
	activityView.listHost.replaceChildren(
		el("div.loading", {}, el("span.spinner"), el("span", { text: "加载中…" })),
	);
	try {
		const activity = await fetchActivity(ctx);
		activityView.activity = activity;
		const bar = activityFilterBar(ctx);
		activityView.filterSlot.replaceChildren(...(bar ? [bar] : []));
		renderActivityList(ctx, activity, activityView.listHost);
	} catch (error) {
		activityView.listHost.replaceChildren(
			emptyState("sparkles", "加载失败", errorText(error)),
		);
	}
}

function reloadActivity(ctx) {
	if (activityView) {
		updateActivityMetrics();
		void refreshActivityList(ctx);
		return;
	}
	showLoading(ctx);
	void ctx.navigate("activity");
}

async function renderActivity(ctx) {
	if (!activityLimit) activityLimit = PAGE;
	ACTIVITY_OPEN.clear();
	const activity = await fetchActivity(ctx);
	const top = activityStatus(ctx, activity);
	const search = ctx.searchField("activity", "搜索记录，回车");
	const filterSlot = el("div.act-filter-slot");
	const listHost = el("div.act-list");
	activityView = { top, search, filterSlot, listHost, activity };
	const bar = activityFilterBar(ctx);
	if (bar) filterSlot.append(bar);
	renderActivityList(ctx, activity, listHost);
	return [locateBar(ctx), top, search, filterSlot, listHost].filter(Boolean);
}

/** Status-only activity refresh, so loaded pages and the selection survive the 25 s poll. */
async function refreshActivityStatus(ctx) {
	if (ctx.current !== "activity" || !activityView) return;
	try {
		const activity = await ton("activity", "--limit", "1");
		const next = activityStatus(ctx, activity);
		const current = ctx.content.querySelector(".act-status");
		if (current) current.replaceWith(next);
		if (activityView.top === current) activityView.top = next;
	} catch {
		// Keep the stale status; the next poll retries.
	}
}

/** True while the activity page holds state that a full re-render would throw away. */
function activityDeep(ctx) {
	return Boolean(ctx.selectMode) || activityPages > 1 || ACTIVITY_OPEN.size > 0;
}

/** Refresh the activity data in place: status, filters and list change, the page shell does not. */
async function refreshActivityInPlace(ctx) {
	if (ctx.current !== "activity" || !activityView) return;
	if (activityDeep(ctx)) return refreshActivityStatus(ctx);
	const view = activityView;
	try {
		const activity = await fetchActivity(ctx);
		if (ctx.current !== "activity" || activityView !== view) return;
		const nextTop = activityStatus(ctx, activity);
		if (view.top?.isConnected) view.top.replaceWith(nextTop);
		view.top = nextTop;
		view.activity = activity;
		const bar = activityFilterBar(ctx);
		view.filterSlot.replaceChildren(...(bar ? [bar] : []));
		renderActivityList(ctx, activity, view.listHost);
	} catch {
		// Keep the current view; the next poll retries.
	}
}

export { activityDeep, refreshActivityInPlace, refreshActivityStatus };

export const activityTab = {
	label: "汇报",
	icon: "sparkles",
	render: renderActivity,
	live: true,
	pollEvery: 25000,
	poll(ctx) {
		return refreshActivityInPlace(ctx);
	},
	refresh(ctx) {
		return refreshActivityInPlace(ctx);
	},
	leave() {
		ACTIVITY_OPEN.clear();
	},
	enter() {
		activityPages = 1;
	},
	clearFiltersForFocus() {
		resetActivityFilter();
	},
};
