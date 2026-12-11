// Panel page: inbox, snoozed/muted, history, activity feed, decision log, status, stats and prefs.

import {
	assistantAvatarSrc,
	assistantName,
	assistantOverviewSrc,
	copyText,
	el,
	errorText,
	invoke,
	listen,
	relativeTime,
	refreshGeneratedPortrait,
	resetAssistantAvatar,
	schedule,
	STATE_LABEL,
	setAssistantAvatar,
	setGeneratedPortrait,
	setAssistantName,
	shortTime,
	ton,
} from "./common.js";
import { bindLanguageButton, initI18n } from "./i18n.js";

const tooltipEl = document.getElementById("tooltip");

function positionTooltip(target) {
	const text = target.getAttribute("data-tip");
	if (!text || !tooltipEl) return;
	tooltipEl.textContent = text;
	tooltipEl.hidden = false;
	const rect = target.getBoundingClientRect();
	const width = tooltipEl.offsetWidth;
	const height = tooltipEl.offsetHeight;
	let left = rect.left + rect.width / 2 - width / 2;
	left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
	let top = rect.top - height - 8;
	if (top < 8) top = rect.bottom + 8;
	tooltipEl.style.left = `${left}px`;
	tooltipEl.style.top = `${top}px`;
}

function hideTooltip() {
	if (tooltipEl) tooltipEl.hidden = true;
}

document.addEventListener("pointerover", (event) => {
	const target = event.target.closest?.("[data-tip]");
	if (target) positionTooltip(target);
});
document.addEventListener("pointerout", (event) => {
	const target = event.target.closest?.("[data-tip]");
	if (target) hideTooltip();
});
window.addEventListener("scroll", hideTooltip, true);

const content = document.getElementById("content");
const toastEl = document.getElementById("toast");
const tickButton = document.getElementById("tick");
initI18n();
bindLanguageButton();
let current = "inbox";
let toastTimer;
/** Discards a render that finishes after the user moved to another tab. */
let renderSeq = 0;
let lastRenderAt = 0;
let liveRefreshInFlight = false;
let pollTimer;
/** Scheduler runtime state (`assistant-state` event / `assistant_state` snapshot). */
let shell = null;
/** Selection mode for the five list tabs; every render starts with it off. */
let selectMode = false;
const selected = new Set();
/** Activity pages loaded beyond the first: the 25 s poll must not rebuild the feed once > 1. */
let activityPages = 1;
/** Activity feed filter, shared by the metric click and the "load more" request. */
let ACTIVITY_FILTER = { kind: "", trigger: "", hours: 0, status: "" };
/** How many entries the activity tab fetches; "load more" raises it and re-renders. */
let activityLimit = 0;
/** Expanded work traces, keyed by item id: the poll must not collapse them. */
const ACTIVITY_OPEN = new Set();
/** The current activity tab skeleton, so filter clicks only reload the list below. */
let activityView = null;
/** Schedule form has unsaved text; background refresh must leave it alone. */
let scheduleDirty = false;
/** Runs tab: reveal runs that produced no events. Reset when leaving the tab. */
let runsShowEmpty = false;
/** Keep the ignored group expanded across re-renders (delete, polling, focus). */
let ignoredOpen = false;
/** Per-list search terms; Enter re-renders with the server-side query. */
const SEARCH = { inbox: "", history: "", activity: "" };
let focusSearch = false;
const PAGE = 50;
/** The service refuses more than this many ids per bulk call (delete or ack). */
const BULK_CHUNK = 200;

function applyShell(state) {
	shell = state;
	const busy = Boolean(state?.running);
	tickButton.disabled = busy;
	tickButton.replaceChildren(icon(busy ? "pulse" : "play", 14));
}

function toast(text) {
	clearTimeout(toastTimer);
	toastEl.textContent = text;
	toastEl.hidden = false;
	toastTimer = setTimeout(() => {
		toastEl.hidden = true;
	}, 3000);
}

/** Search box for a list; Enter applies the term (the page is rebuilt, so keep focus). */
function searchField(tab, placeholder) {
	const input = el("input.search", { type: "search", placeholder, value: SEARCH[tab] });
	input.addEventListener("input", () => {
		SEARCH[tab] = input.value;
	});
	input.addEventListener("keydown", (event) => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		SEARCH[tab] = input.value.trim();
		focusSearch = true;
		void show(tab);
	});
	return input;
}

/** Run a command with the button disabled; refresh the tab afterwards. */
async function action(button, label, ...args) {
	button.disabled = true;
	try {
		const result = await ton(...args);
		toast(label);
		await show(current);
		return result;
	} catch (error) {
		toast(`失败：${errorText(error)}`);
		return undefined;
	} finally {
		// Header buttons survive the content re-render; without this they stay disabled after use.
		button.disabled = false;
	}
}

/** 保存后不整页重渲染：那会丢掉另一张卡里还没保存的输入。 */
async function saveWith(button, label, task) {
	const target = button;
	if (target) {
		if (target.dataset.saving === "1") return;
		target.dataset.saving = "1";
		clearTimeout(target._saveTimer);
		target.disabled = true;
		target.classList.remove("saved", "failed");
		target.classList.add("saving");
	}
	try {
		await task();
		toast(label);
		if (target) {
			target.classList.remove("saving");
			target.classList.add("saved");
			target.replaceChildren(icon("check", 15));
		}
	} catch (error) {
		toast(`失败：${errorText(error)}`);
		if (target) {
			target.classList.remove("saving");
			target.classList.add("failed");
			target.replaceChildren(icon("fail", 15));
		}
	} finally {
		if (target) {
			target._saveTimer = setTimeout(() => {
				target.classList.remove("saving", "saved", "failed");
				target.replaceChildren(icon("save", 17));
				target.disabled = false;
				delete target.dataset.saving;
			}, 1000);
		}
	}
}

async function save(button, label, ...args) {
	return saveWith(button, label, () => ton(...args));
}

function resetSelection() {
	selectMode = false;
	selected.clear();
	content.classList.remove("selecting");
}

/**
 * Two-click delete: the first click arms the button for 3 s, the second runs. A modal would steal
 * focus from a window the user may already have left, and this page has no modal primitive.
 */
function confirmButton(text, confirmText, onConfirm) {
	const button = el("button.small.danger", { type: "button", text });
	let timer;
	button.addEventListener("click", () => {
		if (!button.classList.contains("armed")) {
			button.classList.add("armed");
			button.textContent = confirmText;
			clearTimeout(timer);
			timer = setTimeout(() => {
				button.classList.remove("armed");
				button.textContent = text;
			}, 3000);
			return;
		}
		clearTimeout(timer);
		onConfirm();
	});
	return button;
}

/** Icon-only button; data-tip drives the custom tooltip, aria-label the accessible name. */
function iconButton(name, title, onclick, cls = "small") {
	return el(
		`button.${cls}.icon-button`,
		{ type: "button", "data-tip": title, "aria-label": title, onclick },
		icon(name, 17),
	);
}

/** Two-step confirmation for a destructive icon button: click 1 arms, click 2 within 3 s runs. */
function confirmIconButton(name, title, onConfirm, confirmTip = "确认删除？") {
	const button = iconButton(name, title, () => {
		if (!button.classList.contains("armed")) {
			button.classList.add("armed");
			button.replaceChildren(icon("check", 14));
			button.setAttribute("data-tip", confirmTip);
			clearTimeout(timer);
			timer = setTimeout(() => {
				button.classList.remove("armed");
				button.replaceChildren(icon(name, 14));
				button.setAttribute("data-tip", title);
			}, 3000);
			return;
		}
		clearTimeout(timer);
		onConfirm();
	});
	let timer;
	return button;
}

function deleteButton(kind, id) {
	return confirmIconButton("trash", "删除", () => void deleteMany(kind, [String(id)]));
}

/** Delete in chunks, then report one summary and reload the tab. */
async function deleteMany(kind, ids) {
	if (ids.length === 0) return;
	let deleted = 0;
	let skipped = 0;
	try {
		for (let index = 0; index < ids.length; index += BULK_CHUNK) {
			const keys = ids.slice(index, index + BULK_CHUNK).map(String);
			const result = await ton("delete", kind, ...keys);
			deleted += result?.deleted?.length ?? 0;
			skipped += result?.skipped?.length ?? 0;
		}
	} catch (error) {
		toast(`删除失败：${errorText(error)}`);
		return;
	}
	toast(skipped > 0 ? `已删除 ${deleted} 项，跳过 ${skipped} 项` : `已删除 ${deleted} 项`);
	await show(current);
}

/** Ack in chunks (`--state done` closes the cards), then reload the tab. */
async function ackMany(ids) {
	if (ids.length === 0) return;
	let acked = 0;
	let skipped = 0;
	try {
		for (let index = 0; index < ids.length; index += BULK_CHUNK) {
			const result = await ton("ack", "--state", "done", ...ids.slice(index, index + BULK_CHUNK));
			acked += result?.acked?.length ?? 0;
			skipped += result?.skipped?.length ?? 0;
		}
	} catch (error) {
		toast(`处理失败：${errorText(error)}`);
		return;
	}
	toast(skipped > 0 ? `已处理 ${acked} 项，跳过 ${skipped} 项` : `已处理 ${acked} 项`);
	await show(current);
}

/** Batch action of the selection toolbar: close what is pending. */
const BULK_ACK = { text: "已处理所选", confirm: "处理", run: ackMany };

/**
 * One rendered list with selection state. `add` wraps every card with a checkbox; the toolbar
 * covers exactly the cards added so far, so 加载更多 extends select-all and delete too. `bulk`
 * adds the tab's own batch action (`{ text, confirm, run }`) next to delete.
 */
function selectableList(kind, bulk, deleteIds = (key) => [key]) {
	const ids = [];
	const cards = [];
	const toolbar = el("div.list-toolbar");

	const checks = () => {
		for (const card of cards) card.querySelector(":scope > .pick").checked = selected.has(card.dataset.key);
	};
	const picked = () => ids.filter((id) => selected.has(id));
	const mode = (on) => {
		selectMode = on;
		if (!on) selected.clear();
		content.classList.toggle("selecting", on);
		checks();
		draw();
	};
	const draw = () => {
		if (!selectMode) {
			toolbar.replaceChildren(
				el("span.list-count", { text: `${ids.length} 条` }),
				el("span.spacer"),
				el("button.small", { text: "选择", onclick: () => mode(true) }),
			);
			return;
		}
		const chosen = picked();
		const all = chosen.length === ids.length;
		const remove = confirmButton("删除所选", `确认删除 ${chosen.length} 项？`, () =>
			void deleteMany(kind, picked().flatMap((key) => deleteIds(key))),
		);
		remove.disabled = chosen.length === 0;
		const extra = bulk
			? confirmButton(bulk.text, `确认${bulk.confirm} ${chosen.length} 项？`, () => void bulk.run(picked()))
			: undefined;
		if (extra) extra.disabled = chosen.length === 0;
		toolbar.replaceChildren(
			el("span.list-count", { text: `已选 ${chosen.length} / ${ids.length}` }),
			el("span.spacer"),
			el("button.small", {
				text: all ? "取消全选" : "全选已加载",
				onclick: () => {
					if (all) selected.clear();
					else for (const id of ids) selected.add(id);
					checks();
					draw();
				},
			}),
			...(extra ? [extra] : []),
			remove,
			el("button.small", { text: "退出选择", onclick: () => mode(false) }),
		);
	};
	return {
		toolbar,
		add(card, id) {
			const key = String(id);
			ids.push(key);
			cards.push(card);
			card.dataset.key = key;
			const pick = el("input.pick", {
				type: "checkbox",
				"aria-label": "选择",
				onchange: () => {
					if (pick.checked) selected.add(key);
					else selected.delete(key);
					draw();
				},
			});
			pick.checked = selected.has(key);
			card.prepend(pick);
			return card;
		},
		refresh: draw,
	};
}

const URGENCY_TONE = { p0: "bad", p1: "warn", p2: "ok", p3: "muted" };
const CLOSE_LABEL = {
	user: "已处理",
	not_mine: "不是我的事",
	agent_done: "代理已完成",
	false_positive: "误判",
	resolved: "来源已解决",
	expired: "已过期",
	recovered: "来源已恢复",
	migrated: "已迁移",
};

function itemNode(item, buttons) {
	const urgency = (item.urgency ?? "P3").toLowerCase();
	const tone = URGENCY_TONE[urgency] ?? "muted";
	const quiet = item.snooze_until
		? `稍后至 ${shortTime(item.snooze_until)}`
		: item.muted_until
			? `静默至 ${shortTime(item.muted_until)}`
			: "";
	const meta = [
		quiet || STATE_LABEL[item.state] || item.state,
		item.context || item.source_label,
		relativeTime(item.observed_at),
		item.close_reason ? `（${CLOSE_LABEL[item.close_reason] ?? item.close_reason}）` : "",
	]
		.filter(Boolean)
		.join(" · ");
	const body = el(
		"div.item-body",
		{},
		el(
			"div.item-title-row",
			{},
			el("span.item-title", { text: item.title, title: item.title }),
			item.auto_agent
				? el(
						"span.auto-badge",
						{ title: "已授权自动执行", "aria-label": "已授权自动执行" },
						icon("bolt", 11),
					)
				: null,
			item.needs_approval ? el("span.badge.warn", { text: "需确认" }) : null,
			item.needs_answer ? el("span.badge.warn", { text: "待回复" }) : null,
			item.urgency && urgency !== "p3" ? el(`span.badge.${tone}`, { text: item.urgency }) : null,
		),
		item.why ? el("div.item-why", { text: item.why }) : null,
		item.excerpt || item.source_path
			? el(
					"details.origin",
					{},
					el("summary", { text: "看原文" }),
					item.excerpt ? el("pre", { text: item.excerpt }) : null,
					item.source_path ? el("div.item-meta.origin-path", { text: item.source_path }) : null,
				)
			: null,
		el("div.item-meta", { text: meta }),
	);
	const node = el(
		`article.item.${urgency}`,
		{},
		el(
			`div.tile${tone === "muted" ? "" : `.${tone}`}`,
			{},
			item.notify_by === "auto"
				? el("img.tile-avatar", { src: assistantAvatarSrc("assistant-avatar.png"), alt: "" })
				: icon(sourceIcon(item), 17),
		),
		body,
	);
	const row = el("div.item-actions");
	for (const make of buttons) row.append(make(node));
	row.append(
		el(
			"button.link.icon-button",
			{ type: "button", title: "详情", "aria-label": "详情", onclick: (event) => void trace(item, node, event.currentTarget) },
			icon("chevron", 12),
		),
	);
	body.append(row);
	return node;
}

function legacyTrace(result) {
	const lines = (result.events ?? []).map(
		(event) =>
			`${shortTime(event.ts)}  #${event.run_id ?? "-"}  ${event.actor}  ${event.action}  ${event.detail ? JSON.stringify(event.detail) : ""}`,
	);
	return el(
		"div.trace",
		{},
		el("pre", {
			text: `server=${result.server}  stream=${result.stream}  item_key=${result.item_key}\n\n${lines.join("\n")}`,
		}),
		result.payload ? el("pre", { text: JSON.stringify(result.payload, null, 2) }) : null,
	);
}

function traceView(result) {
	const work = result.work;
	if (!work || !Array.isArray(work.attempts) || work.attempts.length === 0) return legacyTrace(result);
	const box = el("div.trace");
	const item = result.item;
	if (item && (item.why || item.excerpt)) {
		box.append(
			el(
				"div.act-context",
				{},
				el("div.act-context-label", { text: "原始消息与背景" }),
				item.why ? el("div.act-context-why", { text: item.why }) : null,
				item.excerpt ? el("pre", { text: item.excerpt }) : null,
			),
		);
	}
	const latestAttempt = work.attempts[work.attempts.length - 1];
	const currentLabel =
		work.kind === "draft"
			? activityResultMeta({ kind: "draft", result: latestAttempt?.result, status: work.status }).label
			: (AGENT_STATUS_LABEL[work.status] ?? work.status);
	box.append(
		el(
			"div.act-trace-head",
			{},
			el("span.act-stage-label", { text: `${work.attempts.length} 次尝试` }),
			currentLabel ? el("span.act-trace-status", { text: `当前：${currentLabel}` }) : null,
		),
	);
	work.attempts.forEach((attempt, index) => {
		const meta = activityResultMeta(attempt);
		const block = el(
			"div.act-attempt",
			{},
			el(
				"div.act-attempt-head",
				{},
				el("span.act-attempt-title", { text: `第 ${index + 1} 次` }),
				el(`span.badge.${meta.tone}`, {}, el("span.badge-dot"), meta.label),
				el("span.act-attempt-when", { text: shortTime(attempt.ts) }),
			),
			el("div.act-attempt-meta", {
				text: [attempt.trigger === "manual" ? "手动启动" : "自动处理", attempt.run_id ? `#${attempt.run_id}` : "", attempt.message]
					.filter(Boolean)
					.join(" · "),
			}),
		);
		if (attempt.kind === "draft") {
			if (attempt.text) {
				block.append(
					el("div.act-draft", {}, el("pre", { text: attempt.text }), el("div.act-draft-foot", {}, copyButton(attempt.text))),
				);
			}
			if (attempt.skip_reason) block.append(el("div.act-skip", { text: attempt.message || "上下文不足，未起草" }));
			if (!attempt.text && !attempt.skip_reason) block.append(el("div.act-attempt-empty", { text: "没有生成草稿" }));
		} else {
			const notes = attempt.notes ?? [];
			for (const note of notes) block.append(noteNode(note));
			for (const answer of attempt.answers ?? []) {
				block.append(
					el(
						"div.act-answer",
						{},
						el("span.act-answer-label", { text: "你的回答" }),
						el("span.act-answer-text", { text: answer.text }),
						el("span.act-stage-when", { text: shortTime(answer.ts) }),
					),
				);
			}
			if (attempt.beats?.count > 0) {
				block.append(
					el("div.act-attempt-beats", {
						text: `${attempt.beats.count} 次心跳${attempt.beats.last_ts ? ` · 最近 ${shortTime(attempt.beats.last_ts)}` : ""}`,
					}),
				);
			}
			if (attempt.verification) block.append(verificationNode(attempt.verification));
			if (notes.length === 0 && !attempt.verification) {
				block.append(el("div.act-attempt-empty", { text: "还没有执行回写" }));
			}
		}
		box.append(block);
	});
	if (work.logs) {
		const logs = el("div.act-trace-logs", {}, el("div.act-stage-label", { text: "日志尾部" }));
		for (const [name, label] of [
			["auto", "执行日志"],
			["verify", "验收日志"],
		]) {
			const log = work.logs[name];
			const summary = log?.exists
				? `${label} · ${log.lines} 行${log.truncated ? "（截断）" : ""}`
				: `${label} · 没有日志`;
			const details = el("details.act-log", {}, el("summary", { text: summary }));
			if (log?.exists) {
				details.append(el("div.act-log-path", { text: log.path }), el("pre", { text: log.text || "（空）" }));
			}
			logs.append(details);
		}
		box.append(logs);
	}
	const raw = el("details.act-raw", {}, el("summary", { text: "原始事件" }));
	raw.append(
		el("pre", {
			text: (result.events ?? [])
				.map(
					(event) =>
						`${shortTime(event.ts)}  #${event.run_id ?? "-"}  ${event.actor}  ${event.action}  ${event.detail ? JSON.stringify(event.detail) : ""}`,
				)
				.join("\n"),
		}),
	);
	box.append(raw);
	return box;
}

async function trace(item, node, button) {
	const existing = node.querySelector(".trace");
	if (existing) {
		existing.remove();
		ACTIVITY_OPEN.delete(item.id);
		return;
	}
	button.disabled = true;
	try {
		let result;
		try {
			result = await ton("trace", item.id, "--tail", "120");
		} catch {
			// Older CLI without --tail.
			result = await ton("trace", item.id);
		}
		ACTIVITY_OPEN.add(item.id);
		const view = traceView(result);
		const actions = node.querySelector(".act-foot, .item-actions");
		if (actions) actions.before(view);
		else node.append(view);
	} catch (error) {
		toast(`读取失败：${errorText(error)}`);
	} finally {
		button.disabled = false;
	}
}

const ackButton = (item, text, label, ...args) => () =>
	el("button.small", { text, onclick: (event) => void action(event.currentTarget, label, "ack", item.id, ...args) });

const iconAckButton = (item, name, title, label, ...args) => () =>
	iconButton(name, title, (event) => void action(event.currentTarget, label, "ack", item.id, ...args));

function doNowButton(item) {
	return (node) =>
		el("button.small.primary.icon-button", {
			type: "button",
			title: "马上做",
			"aria-label": "马上做",
			onclick: async (event) => {
				const button = event.currentTarget;
				button.disabled = true;
				try {
					await ton("ack", item.id, "--state", "working");
					const result = await ton("act", item.id);
					node.querySelector(".item-result")?.remove();
					const box = el("div.item-result", {});
					if (result.message) {
						box.append(
							el(
								"div.item-result-msg",
								{},
								icon(result.result === "failed" ? "fail" : "check", 13),
								el("span", { text: result.message }),
							),
						);
					}
					if (result.text && result.result !== "launched") {
						box.append(
							el("div.act-draft", {}, el("pre", { text: result.text }), el("div.act-draft-foot", {}, copyButton(result.text))),
						);
					}
					node.append(box);
				} catch (error) {
					toast(`失败：${errorText(error)}`);
				} finally {
					button.disabled = false;
				}
			},
		}, icon("bolt", 14));
}

async function renderInbox() {
	const query = SEARCH.inbox;
	const inbox = await ton("inbox", ...(query ? ["--query", query] : []));
	const search = searchField("inbox", "搜索待办，回车");
	if (inbox.items.length === 0) {
		return [search, emptyState("inbox", query ? "没有匹配的待办" : "没有待办")];
	}
	const list = selectableList("item", BULK_ACK);
	/** Snoozed and muted items stay here; they only stop bubbling until their time is up. */
	const snoozed = (item) => item.state === "later" || item.state === "muted";
	const card = (item) => {
		// Notification-like items are read-and-dismiss: one acknowledge button, no snooze/mute.
		// Tasks have no act target, so their primary button acknowledges instead of a failing "马上做".
		const replyButton = (node) =>
			iconButton("message", "回复", () => openAnswerBox(item, node.querySelector(".item-body") ?? node));
		const approvalButtons = item.needs_approval
			? [
					() =>
						confirmIconButton(
							"shield",
							"确认执行",
							async () => {
								try {
									const result = await ton("approve", item.id);
									toast(result.message ?? "已确认，继续执行");
									await show("activity");
								} catch (error) {
									toast(`失败：${errorText(error)}`);
								}
							},
							"再次点击确认执行？",
						),
					() =>
						iconButton("x", "拒绝", (event) =>
							void action(event.currentTarget, "已拒绝", "reject", item.id, "--reason", "用户拒绝执行"),
						),
					() => deleteButton("item", item.id),
				]
			: null;
		const buttons = approvalButtons ?? (item.simple
			? [ackButton(item, item.stream === "notify" ? "收到" : "已处理", "已处理", "--state", "done")]
			: item.state === "ignored"
				? [
						ackButton(item, "转为待办", "已转回待办", "--state", "reported"),
						iconAckButton(item, "check", "已处理", "已处理", "--state", "done"),
					]
				: snoozed(item)
					? [
							iconAckButton(item, "check", "已处理", "已处理", "--state", "done"),
							// Already snoozed; the card shows the wake-up time. Do not offer the same
							// "改到明天" action again, otherwise it looks like the click did nothing
							// and can be repeated indefinitely.
						]
					: item.primary === "done"
						? [
								ackButton(item, "完成", "已完成", "--state", "done"),
								ackButton(item, "稍后 2 小时", "2 小时后再提醒", "--state", "later", "--for", "2h"),
								ackButton(item, "明天再说", "明天再提醒", "--state", "later", "--for", "tomorrow"),
							]
						: [
								doNowButton(item),
								iconAckButton(item, "check", "已处理", "已处理", "--state", "done"),
								ackButton(item, "稍后 2 小时", "2 小时后再提醒", "--state", "later", "--for", "2h"),
								ackButton(item, "明天再说", "明天再提醒", "--state", "later", "--for", "tomorrow"),
							]);
		if (item.needs_answer) buttons.unshift(replyButton);
		if (!item.simple && item.state !== "ignored" && !snoozed(item)) {
			// Only sources that implement ton_assistant_resolve can actually cancel upstream; for
			// the others "not mine" is weaker than 删除 (which leaves a local tombstone).
			if (item.resolvable) {
				buttons.push(() =>
					el("button.small", {
						text: "不是我的事",
						onclick: (event) => void action(event.currentTarget, "已标为不是我的事", "dismiss", item.id),
					}),
				);
			}
		}
		buttons.push(() => deleteButton("item", item.id));
		return list.add(itemNode(item, buttons), item.id);
	};
	const active = inbox.items.filter((item) => item.state !== "ignored");
	const ignored = inbox.items.filter((item) => item.state === "ignored");
	const nodes = active.map(card);
	if (ignored.length > 0) {
		const summary = el("summary", {}, el("span", { text: `低优先 · 已忽略 ${ignored.length}` }));
		const clear = confirmIconButton("trash", "清空已忽略", () => void deleteMany("item", ignored.map((item) => item.id)));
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
	return [search, list.toolbar, ...nodes];
}

async function renderHistory() {
	const query = SEARCH.history;
	const history = await ton("inbox", "--history", "--limit", String(PAGE), "--offset", "0", ...(query ? ["--query", query] : []));
	const search = searchField("history", "搜索历史，回车");
	if (history.items.length === 0) return [search, emptyState("list", query ? "没有匹配的历史" : "还没有历史")];
	const list = selectableList("item", null);
	const node = (item) => list.add(itemNode(item, [() => deleteButton("item", item.id)]), item.id);
	const nodes = [search, list.toolbar, ...history.items.map(node)];
	list.refresh();
	if (history.items.length >= PAGE) {
		let offset = history.items.length;
		const more = el("button.load-more", { text: "加载更多" });
		more.addEventListener("click", async () => {
			more.disabled = true;
			try {
				const next = await ton(
					"inbox",
					"--history",
					"--limit",
					String(PAGE),
					"--offset",
					String(offset),
					...(query ? ["--query", query] : []),
				);
				offset += next.items.length;
				for (const item of next.items) more.before(node(item));
				list.refresh();
				if (next.items.length < PAGE) more.remove();
			} catch (error) {
				toast(`加载失败：${errorText(error)}`);
			}
			more.disabled = false;
		});
		nodes.push(more);
	}
	return nodes;
}

const NOTE_LABEL = { progress: "进行中", done: "已完成", blocked: "被卡住", failed: "失败" };
const NOTE_ICON = { progress: "clock", done: "check", blocked: "warn", failed: "fail" };
const NOTE_TONE = { progress: "muted", done: "ok", blocked: "warn", failed: "bad" };
const RESULT_LABEL = { draft: "草稿已备好", launched: "已启动", created: "已记待办", manual: "需手动", failed: "失败" };
const RESULT_TONE = { draft: "ok", launched: "ok", created: "ok", manual: "muted", failed: "bad" };
// Follow-up state of a coding-agent launch (`entry.status`), richer than the launch `result`.
const AGENT_STATUS_LABEL = {
	launched: "已启动",
	running: "运行中",
	progress: "进行中",
	done: "已完成",
	failed: "失败",
	blocked: "被卡住",
	closed: "已关闭",
	timeout: "超时未回报",
	verifying: "等外部结果",
	waiting_user: "等你回复",
};
const AGENT_STATUS_TONE = {
	launched: "ok",
	running: "ok",
	progress: "muted",
	done: "ok",
	failed: "bad",
	blocked: "warn",
	closed: "muted",
	timeout: "warn",
	verifying: "muted",
	waiting_user: "warn",
};

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
	code: [
		["path", { d: "M9 7.5 4 12l5 4.5" }],
		["path", { d: "M15 7.5 20 12l-5 4.5" }],
	],
	draft: [
		["path", { d: "M4.5 6.5h15v11h-15z" }],
		["path", { d: "M5.2 7.3 12 12.6l6.8-5.3" }],
	],
	check: [
		["path", { d: "M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z" }],
		["path", { d: "M8.3 12.3l2.6 2.6 4.8-5.3" }],
	],
	clock: [
		["path", { d: "M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z" }],
		["path", { d: "M12 7.4V12l3 1.9" }],
	],
	warn: [
		["path", { d: "M12 4.3 20.6 19.7H3.4z" }],
		["path", { d: "M12 9.8v4.2" }],
		["path", { d: "M12 16.9v.1" }],
	],
	fail: [
		["path", { d: "M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z" }],
		["path", { d: "m9.3 9.3 5.4 5.4" }],
		["path", { d: "m14.7 9.3-5.4 5.4" }],
	],
	bolt: [["path", { d: "M13.2 2.6 5.1 13.4h5L11 21.4l8.1-10.8h-5z" }]],
	shield: [
		["path", { d: "M12 3l7 3v5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" }],
		["path", { d: "M9 11.5l2 2 4-4.5" }],
	],
	copy: [
		["rect", { x: 9, y: 9, width: 10, height: 10, rx: 2.2 }],
		["path", { d: "M15 5.6H6.6A1.6 1.6 0 0 0 5 7.2v8.4" }],
	],
	chevron: [["path", { d: "m9.5 6.8 5.2 5.2-5.2 5.2" }]],
	sparkles: [
		["path", { d: "M10.8 4.6 12.4 9l4.4 1.6-4.4 1.6-1.6 4.4-1.6-4.4L4.8 10.6 9.2 9z" }],
		["path", { d: "M17.6 15l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z" }],
	],
	message: [
		["path", { d: "M12 4.2c4.2 0 7.6 2.8 7.6 6.3s-3.4 6.3-7.6 6.3c-.9 0-1.7-.1-2.5-.3l-3.6 1.7.9-3.1C4.9 13.9 4.4 12.3 4.4 10.5c0-3.5 3.4-6.3 7.6-6.3z" }],
	],
	bug: [
		["path", { d: "M12 7.6a4 4 0 0 1 4 4v1.6a4 4 0 0 1-8 0v-1.6a4 4 0 0 1 4-4z" }],
		["path", { d: "M9.4 6.4 7.8 4.7M14.6 6.4l1.6-1.7" }],
		["path", { d: "M4.4 10.9h2M17.6 10.9h2M4.8 15.5h1.9M17.3 15.5h1.9M6.2 19.1h1.6M16.2 19.1h1.6" }],
	],
	book: [
		[
			"path",
			{
				d: "M5 5.6c1.7-.9 3.5-1.2 5.2-.9.9.1 1.5.5 1.8.9.3-.4.9-.8 1.8-.9 1.7-.3 3.5 0 5.2.9v12.9c-1.7-.9-3.5-1.2-5.2-.9-.9.1-1.5.5-1.8.9-.3-.4-.9-.8-1.8-.9-1.7-.3-3.5 0-5.2.9z",
			},
		],
		["path", { d: "M12 5.6v12.8" }],
	],
	note: [
		["path", { d: "M6.4 4.4h11.2a1.4 1.4 0 0 1 1.4 1.4v12.4a1.4 1.4 0 0 1-1.4 1.4H6.4A1.4 1.4 0 0 1 5 18.2V5.8a1.4 1.4 0 0 1 1.4-1.4z" }],
		["path", { d: "M8.6 9.2h6.8M8.6 12.6h6.8M8.6 16h4.2" }],
	],
	inbox: [
		["rect", { x: 4.6, y: 4.6, width: 14.8, height: 14.8, rx: 2.4 }],
		["path", { d: "M4.9 12.7h3.5l1.6 2.2h4l1.6-2.2h3.5" }],
	],
	list: [
		["path", { d: "M8.6 6.4h10.8M8.6 12h10.8M8.6 17.6h10.8" }],
		["path", { d: "M4.6 6.4h.1M4.6 12h.1M4.6 17.6h.1" }],
	],
	moon: [["path", { d: "M19.4 13.6A7.8 7.8 0 0 1 10.4 4.6a7.8 7.8 0 1 0 9 9z" }]],
	pulse: [["path", { d: "M3.6 12.2h3.6l2.4-5.8 4 11.2 2.4-5.4h4.4" }]],
	chart: [["path", { d: "M5 19.4v-6.2M10.3 19.4V6.6M15.6 19.4v-4M20.9 19.4V9" }]],
	plus: [["path", { d: "M12 5v14M5 12h14" }]],
	sliders: [
		["path", { d: "M4.6 7.4h5.2M13.8 7.4h5.6" }],
		["circle", { cx: 11.8, cy: 7.4, r: 2 }],
		["path", { d: "M4.6 16.6h5.2M13.8 16.6h5.6" }],
		["circle", { cx: 11.8, cy: 16.6, r: 2 }],
	],
	play: [["path", { d: "M8.6 5.8v12.4l9.6-6.2z" }]],
	refresh: [
		["path", { d: "M20 12a8 8 0 1 1-2.4-5.7" }],
		["path", { d: "M20 4.5V10h-5.5" }],
	],
	save: [
		["path", { d: "M5 4.5h11l3 3V19.5H5z" }],
		["path", { d: "M8.5 4.5v5h7v-5" }],
		["path", { d: "M8 19.5v-6h8v6" }],
	],
	trash: [
		["path", { d: "M4 7h16" }],
		["path", { d: "M9 7V5h6v2" }],
		["path", { d: "M7 7l1 13h8l1-13" }],
	],
	pencil: [
		["path", { d: "M4 20l4.5-1L19 8.5 15.5 5 5 15.5z" }],
		["path", { d: "M13.5 7 17 10.5" }],
	],
	power: [
		["path", { d: "M12 3v9" }],
		["path", { d: "M6.3 6.4a8 8 0 1 0 11.4 0" }],
	],
	undo: [
		["path", { d: "M9 6 4 11l5 5" }],
		["path", { d: "M4 11h9a6 6 0 0 1 0 12" }],
	],
	x: [
		["path", { d: "M6 6l12 12" }],
		["path", { d: "M18 6 6 18" }],
	],
};

/** Any source's card glyph: ton's own system items, the native knowledge base, then the stream. */
const STREAM_ICON = {
	system: "bolt",
	wechat: "message",
	tasks: "note",
	mail: "draft",
	email: "draft",
	bug: "bug",
	task: "note",
	todo: "check",
	notes: "book",
};

function sourceIcon(item) {
	if (item.server === "ton") return "bolt";
	if (item.server === "ton-kb") return "book";
	return STREAM_ICON[item.stream] ?? "inbox";
}

/** Inline monoline icon (Apple SF Symbols style); no external assets, no build step. */
function icon(name, size = 16) {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", size);
	svg.setAttribute("height", size);
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "1.7");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	svg.setAttribute("aria-hidden", "true");
	svg.classList.add("icon");
	for (const [tag, attributes] of ICONS[name] ?? []) {
		const node = document.createElementNS(SVG_NS, tag);
		for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
		svg.append(node);
	}
	return svg;
}

function emptyState(name, title, text) {
	return el(
		"div.empty",
		{},
		el("div.empty-icon", {}, icon(name, 22)),
		el("div.empty-title", { text: title }),
		text ? el("div.empty-text", { text }) : null,
	);
}

function cardHead(name, title) {
	return el("div.card-head", {}, el("div.tile", {}, icon(name, 15)), el("h3", { text: title }));
}

function healthRow(label, tone, detail) {
	return el(
		"div.health-row",
		{},
		el(`span.health-dot.${tone}`),
		el("span.health-label", { text: label }),
		el("span.health-detail", { text: detail }),
	);
}

function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
	return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function noteNode(note) {
	const tone = NOTE_TONE[note.status] ?? "muted";
	const mark = el("span.act-note-icon", { title: NOTE_LABEL[note.status] ?? note.status }, icon(NOTE_ICON[note.status] ?? "check", 14));
	const node = el(
		`div.act-note.${tone}`,
		{},
		mark,
		el("span.act-note-text", { text: note.message }),
		el("span.act-note-when", { text: shortTime(note.ts) }),
	);
	if (note.evidence) node.append(el("div.act-evidence", { text: note.evidence, title: note.evidence }));
	return node;
}

function copyButton(text) {
	return el(
		"button.copy",
		{
			onclick: async (event) => {
				const button = event.currentTarget;
				const ok = await copyText(text);
				button.replaceChildren(icon("copy", 13), document.createTextNode(ok ? "已复制" : "复制失败"));
			},
		},
		icon("copy", 13),
		"复制",
	);
}

function copyIconButton(getText) {
	const button = el("button.copy-icon", { type: "button", title: "复制", "aria-label": "复制" }, icon("copy", 14));
	button.addEventListener("click", async () => {
		const text = typeof getText === "function" ? getText() : getText;
		const ok = await copyText(text);
		button.replaceChildren(icon(ok ? "check" : "x", 14));
		setTimeout(() => button.replaceChildren(icon("copy", 14)), 1200);
	});
	return button;
}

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

function showLoading() {
	content.replaceChildren(el("div.loading", {}, el("span.spinner"), el("span", { text: "加载中…" })));
}

function toggleActivityKind(kind) {
	const same = ACTIVITY_FILTER.kind === kind && ACTIVITY_FILTER.hours === 24 && !ACTIVITY_FILTER.status;
	resetActivityFilter();
	if (!same) ACTIVITY_FILTER = { kind, trigger: "auto", hours: 24, status: "" };
	SEARCH.activity = "";
	focusSearch = false;
	reloadActivity();
}

function toggleActivityStatus(status) {
	ACTIVITY_FILTER.status = ACTIVITY_FILTER.status === status ? "" : status;
	activityLimit = PAGE;
	reloadActivity();
}

/** Bucket used by the "失败 / 跳过" links on the metric tiles. */
function entryStatusKey(entry) {
	if (entry.kind === "draft" && entry.result === "skipped") return "skipped";
	if (entry.result === "failed" || entry.status === "failed" || entry.status === "timeout") return "failed";
	return "ok";
}

function activityStatusLink(text, status) {
	const link = el("span.act-metric-link", { text });
	link.addEventListener("click", (event) => {
		event.stopPropagation();
		toggleActivityStatus(status);
	});
	return link;
}

function activityMetric(kind, value, label, detail, links) {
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
			onclick: () => toggleActivityKind(kind),
		},
		...body,
	);
}

function activityFilterBar() {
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
		chips.push(chip(ACTIVITY_FILTER.kind === "draft" ? "预起草回复" : "派发编码代理", () => {
			resetActivityFilter();
			reloadActivity();
		}));
	}
	if (ACTIVITY_FILTER.status) {
		chips.push(chip(ACTIVITY_FILTER.status === "skipped" ? "仅跳过" : "仅失败", () => toggleActivityStatus(ACTIVITY_FILTER.status)));
	}
	if (ACTIVITY_FILTER.hours > 0) {
		chips.push(chip(`最近 ${ACTIVITY_FILTER.hours} 小时`, () => {
			ACTIVITY_FILTER.hours = 0;
			activityLimit = PAGE;
			reloadActivity();
		}));
	}
	const clear = el("button.act-filter-clear", {
		type: "button",
		text: "清除筛选",
		onclick: () => {
			resetActivityFilter();
			reloadActivity();
		},
	});
	return el("div.act-filters", {}, ...chips, el("span.spacer"), clear);
}

function openAnswerBox(item, host) {
	const existing = host.querySelector(".answer-box");
	if (existing) {
		existing.remove();
		return;
	}
	const input = el("input.answer-input", { placeholder: "输入回复，回车发送" });
	const send = async () => {
		const text = input.value.trim();
		if (!text) return;
		try {
			await ton("answer", item.id, "--text", text);
			toast("已回复，助理继续处理");
			await show(current);
		} catch (error) {
			toast(`回复失败：${errorText(error)}`);
		}
	};
	input.addEventListener("keydown", (event) => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		void send();
	});
	const box = el(
		"div.answer-box",
		{},
		input,
		iconButton("check", "发送", () => void send()),
		iconButton("x", "取消", () => box.remove()),
	);
	host.append(box);
	input.focus();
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

function activityResultMeta(entry) {
	if (entry.kind === "draft") {
		if (entry.result === "skipped") return { label: "已跳过", tone: "muted", glyph: "clock" };
		if (entry.result === "failed") return { label: "失败", tone: "bad", glyph: "fail" };
		return { label: "草稿已备好", tone: "ok", glyph: "draft" };
	}
	const status = entry.status;
	const label = status ? (AGENT_STATUS_LABEL[status] ?? status) : (RESULT_LABEL[entry.result] ?? entry.result);
	const tone = status ? (AGENT_STATUS_TONE[status] ?? "muted") : (RESULT_TONE[entry.result] ?? "muted");
	const glyph = tone === "bad" ? "fail" : tone === "warn" ? "warn" : entry.kind === "draft" ? "draft" : "code";
	return { label, tone, glyph };
}

function verificationNode(verification) {
	return el(
		"div.act-verification",
		{},
		el("span.act-verification-label", {
			text:
				verification.verdict === "done"
					? "验收通过"
					: verification.verdict === "unknown"
						? "验收未知"
						: "验收未通过",
		}),
		el("span.act-verification-text", { text: verification.reason || "" }),
		el("span.act-stage-when", { text: shortTime(verification.ts) }),
	);
}

function workGroupCard(group) {
	const item = group.item;
	const latest = group.latest;
	const meta = activityResultMeta(latest);
	const attempts = group.entries.length;
	const notes = group.entries.flatMap((entry) => entry.notes ?? []).slice(-2);
	const info = [
		latest.trigger === "manual" ? "手动启动" : "自动处理",
		group.kind === "draft" ? "预起草回复" : "交给编码代理",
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
	const card = el("article.act-card", {}, el(`div.tile.${meta.tone}`, {}, icon(meta.glyph, 17)), body);
	const foot = el("div.act-foot");
	if (item?.needs_approval) {
		foot.append(
			confirmIconButton(
				"shield",
				"确认执行",
				async () => {
					try {
						const result = await ton("approve", item.id);
						toast(result.message ?? "已确认，继续执行");
						await show("activity");
					} catch (error) {
						toast(`失败：${errorText(error)}`);
					}
				},
				"再次点击确认执行？",
			),
			iconButton("x", "拒绝", async () => {
				try {
					await ton("reject", item.id, "--reason", "用户拒绝执行");
					toast("已拒绝");
					await show("activity");
				} catch (error) {
					toast(`失败：${errorText(error)}`);
				}
			}),
		);
	} else if (item?.needs_answer) {
		foot.append(iconButton("message", "回复", () => openAnswerBox(item, body)));
	}
	if (item) {
		foot.append(
			el(
				"button.link.icon-button",
				{ type: "button", title: "查看过程", "aria-label": "查看过程", onclick: (event) => void trace(item, card, event.currentTarget) },
				icon("list", 13),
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
					toast(result.message ?? "已重新运行");
					await show("activity");
				} catch (error) {
					toast(`失败：${errorText(error)}`);
					button.disabled = false;
				}
			}),
		);
	}
	foot.append(
		confirmIconButton("trash", "删除记录", () => {
			void deleteMany(
				"activity",
				group.entries.map((entry) => entry.event_id),
			);
		}),
	);
	body.append(foot);
	return card;
}

function activityStatus(activity) {
	const settings = activity.settings ?? {};
	const summary = activity.summary_24h ?? {};
	const agent = summary.agent ?? {};
	const draft = summary.draft ?? {};
	const running = Boolean(shell?.running);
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
		running && shell?.started_at_ms ? el("span.act-sub", { text: `开始于 ${relativeTime(shell.started_at_ms)}` }) : null,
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
		settings.paused_until ? el("span.act-chip", { text: `暂停至 ${shortTime(settings.paused_until)}` }) : null,

	);
	const agentLinks = [];
	if (agent.failed > 0) agentLinks.push(activityStatusLink(`失败 ${agent.failed}`, "failed"));
	const draftLinks = [];
	if (draft.failed > 0) draftLinks.push(activityStatusLink(`失败 ${draft.failed}`, "failed"));
	if (draft.skipped > 0) draftLinks.push(activityStatusLink(`跳过 ${draft.skipped}`, "skipped"));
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
						activityMetric("agent", agent.total, "派发编码代理", agent.attempts > agent.total ? `${agent.attempts} 次` : "", agentLinks),
						activityMetric("draft", draft.total, "预起草回复", "", draftLinks),
					),
				],
	);
	if (last?.error) node.append(el("div.act-error", { text: last.error }));
	return node;
}

function activityQueryArgs() {
	const args = ["--limit", String(activityLimit || PAGE), ...activityFilterArgs()];
	if (SEARCH.activity) args.push("--query", SEARCH.activity);
	return args;
}

function fetchActivity() {
	return ton("activity", ...activityQueryArgs());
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

function renderActivityList(activity, host) {
	const entries = [...(activity.entries ?? [])].sort((left, right) => right.event_id - left.event_id);
	activityPages = Math.max(1, Math.ceil(entries.length / PAGE));
	const includeSkipped =
		Boolean(SEARCH.activity) || Boolean(ACTIVITY_FILTER.kind) || Boolean(ACTIVITY_FILTER.status);
	const groups = visibleActivityGroups(activityGroups(entries), includeSkipped);
	if (entries.length === 0 || groups.length === 0) {
		host.replaceChildren(
			activityFilterActive()
				? emptyState("sparkles", "没有匹配的工作项", "换个筛选或清除筛选")
				: emptyState("sparkles", SEARCH.activity ? "没有匹配的记录" : "最近没有自动处理记录"),
		);
		return;
	}
	const groupEventIds = new Map(groups.map((group) => [group.key, group.entries.map((entry) => entry.event_id)]));
	const list = selectableList("activity", null, (key) => groupEventIds.get(key) ?? []);
	const nodes = [list.toolbar];
	for (const group of groups) nodes.push(list.add(workGroupCard(group), group.key));
	list.refresh();
	if (entries.length >= (activityLimit || PAGE)) {
		const more = el("button.load-more", { text: "加载更多" });
		more.addEventListener("click", () => {
			more.disabled = true;
			activityLimit += PAGE;
			void refreshActivityList();
		});
		nodes.push(more);
	}
	host.replaceChildren(...nodes);
}

async function refreshActivityList() {
	if (!activityView) {
		showLoading();
		void show("activity");
		return;
	}
	updateActivityMetrics();
	activityView.listHost.replaceChildren(
		el("div.loading", {}, el("span.spinner"), el("span", { text: "加载中…" })),
	);
	try {
		const activity = await fetchActivity();
		activityView.activity = activity;
		const bar = activityFilterBar();
		activityView.filterSlot.replaceChildren(...(bar ? [bar] : []));
		renderActivityList(activity, activityView.listHost);
	} catch (error) {
		activityView.listHost.replaceChildren(
			emptyState("sparkles", "加载失败", errorText(error)),
		);
	}
}

function reloadActivity() {
	if (activityView) {
		updateActivityMetrics();
		void refreshActivityList();
		return;
	}
	showLoading();
	void show("activity");
}

async function renderActivity() {
	if (!activityLimit) activityLimit = PAGE;
	ACTIVITY_OPEN.clear();
	const activity = await fetchActivity();
	const top = activityStatus(activity);
	const search = searchField("activity", "搜索记录，回车");
	const filterSlot = el("div.act-filter-slot");
	const listHost = el("div.act-list");
	activityView = { top, search, filterSlot, listHost, activity };
	const bar = activityFilterBar();
	if (bar) filterSlot.append(bar);
	renderActivityList(activity, listHost);
	return [top, search, filterSlot, listHost];
}

function probeChips(probes) {
	return Object.entries(probes ?? {}).flatMap(([source, probe]) => {
		if (probe.skipped) return [el("span.badge.muted", { text: `${source} 跳过` })];
		if (!probe.ok) return [el("span.badge.bad", {}, el("span.badge-dot"), `${source} 失败`)];
		if (!(probe.candidates > 0)) return [];
		return [el("span.badge.ok", {}, el("span.badge-dot"), `${source} ${probe.candidates}`)];
	});
}

function runDetail(run) {
	const events = (run.events ?? []).map(
		(event) =>
			`${shortTime(event.ts)}  ${event.actor}  ${event.action}  ${event.item_id ?? ""}  ${event.detail ? JSON.stringify(event.detail) : ""}`,
	);
	return el(
		"div.run-detail",
		{},
		run.error ? el("pre", { text: `error: ${run.error}` }) : null,
		el("pre", { text: events.join("\n") || "（没有事件）" }),
	);
}

function runsFoot(empty) {
	if (!empty || empty.total <= 0) return null;
	return el(
		"div.runs-foot",
		{},
		el("span", {
			text: runsShowEmpty ? "已显示全部运行记录" : `另有 ${empty.total} 次没有新内容（最近 ${shortTime(empty.last_at)}）`,
		}),
		el("button.link", {
			text: runsShowEmpty ? "只看有内容" : "显示全部",
			onclick: () => {
				runsShowEmpty = !runsShowEmpty;
				void show("runs");
			},
		}),
	);
}

async function renderRuns() {
	const result = await ton("runs", "--limit", String(PAGE), ...(runsShowEmpty ? ["--all"] : []));
	const runs = result.runs ?? [];
	const foot = runsFoot(result.empty);
	if (runs.length === 0) {
		return [emptyState("pulse", runsShowEmpty ? "还没有运行记录" : "没有产生内容的运行"), foot].filter(Boolean);
	}
	const list = selectableList("run");
	let loaded = runs.length;
	const nodes = [el("div.act-section", {}, "运行记录"), list.toolbar];
	for (const run of runs) nodes.push(list.add(runCard(run), run.id));
	list.refresh();
	if (runs.length >= PAGE) {
		const more = el("button.load-more", { text: "加载更多" });
		more.addEventListener("click", async () => {
			more.disabled = true;
			try {
				const next =
					(await ton("runs", "--limit", String(PAGE), "--offset", String(loaded), ...(runsShowEmpty ? ["--all"] : [])))
						.runs ?? [];
				loaded += next.length;
				for (const run of next) more.before(list.add(runCard(run), run.id));
				list.refresh();
				if (next.length < PAGE) more.remove();
			} catch (error) {
				toast(`加载失败：${errorText(error)}`);
			}
			more.disabled = false;
		});
		nodes.push(more);
	}
	if (foot) nodes.push(foot);
	return nodes;
}

function runCard(run) {
	const report = run.decision === "report";
	const body = el(
		"div.item-body",
		{},
		el(
			"div.item-title-row",
			{},
			el("span.item-title", { text: shortTime(run.started_at) }),
			report ? el("span.badge.ok", {}, el("span.badge-dot"), "上报") : el("span.badge.muted", {}, el("span.badge-dot"), "静默"),
			run.error ? el("span.badge.bad", {}, el("span.badge-dot"), "错误") : null,

			run.fallback ? el("span.badge.warn", { text: "降级" }) : null,
		),
		run.reason ? el("div.item-why", { text: run.reason }) : null,
		el("div.item-meta", {
			text: [
				`#${run.id}`,
				...(run.candidates > 0 ? [`候选 ${run.candidates}`] : []),
				...(run.model_calls > 0 ? [`模型调用 ${run.model_calls}`] : []),
			].join(" · "),
		}),
		Object.keys(run.probes ?? {}).length > 0 ? el("div.run-probes", {}, ...probeChips(run.probes)) : null,
	);
	const card = el("article.run", {}, el(`div.tile${report ? ".ok" : ""}`, {}, icon(report ? "pulse" : "moon", 16)), body);
	body.append(
		el(
			"div.item-actions",
			{},
			el(
				"button.link",
				{
					onclick: () => {
						const existing = card.querySelector(".run-detail");
						if (existing) {
							existing.remove();
							return;
						}
						card.append(runDetail(run));
					},
				},
				"事件明细",
				icon("chevron", 12),
			),
			deleteButton("run", run.id),
		),
	);
	return card;
}

const KIND_LABEL = { contract: "契约源", zentao: "禅道适配器", kb: "内置知识源" };

/** `doctor` / `contract check` source rows, shared by the overview and settings tabs. */
function sourceRows(checks, failed) {
	const hasContract = checks.some((entry) => entry.kind === "contract");
	return [
		...checks.flatMap((entry) => {
			const state = entry.skipped ? "off" : entry.ok ? "" : "bad";
			const value = entry.skipped
				? "跳过（未配置）"
				: entry.ok
					? `正常 ${entry.ms}ms · ${entry.items} 条${entry.streams.length > 0 ? ` · ${entry.streams.join(" / ")}` : ""}`
					: `失败 ${entry.ms}ms${entry.error ? ` · ${entry.error}` : ""}`;
			return [
				el("dt", {}, el(`span.dot${state ? `.${state}` : ""}`), `${entry.server}（${KIND_LABEL[entry.kind] ?? entry.kind}）`),
				el("dd", { text: value }),
			];
		}),
		...(hasContract
			? []
			: [
					el("dt", {}, el("span.dot.off"), "契约源"),
					el("dd", { text: "暂无；MCP 实现 ton_assistant_items 后自动出现" }),
				]),
		...failed.flatMap((entry) => [
			el("dt", {}, el("span.dot.bad"), entry.server),
			el("dd", { text: `工具列表读取失败 · ${entry.error}` }),
		]),
	];
}

const RUNNING_STATUS = new Set(["launched", "running", "progress"]);

function elapsedSince(ts) {
	const ms = Date.now() - Date.parse(ts);
	if (!Number.isFinite(ms) || ms < 0) return "";
	const minutes = Math.floor(ms / 60000);
	if (minutes < 1) return "刚刚启动";
	if (minutes < 60) return `已运行 ${minutes} 分钟`;
	const hours = Math.floor(minutes / 60);
	return `已运行 ${hours} 小时 ${minutes % 60} 分`;
}

let infraHealthCache = { at: 0, rows: null };
async function loadInfraHealthRows(force = false) {
	if (!force && infraHealthCache.rows && Date.now() - infraHealthCache.at < 60_000) return infraHealthCache.rows;
	const [runtimeInfo, memoryStatus, collectorStatus] = await Promise.all([
		invoke("runtime_info").catch(() => null),
		invoke("memory_status").catch(() => null),
		invoke("collector", { args: ["status"] }).catch(() => null),
	]);

	const rows = [];
	const addHealth = (label, tone, detail) => rows.push(healthRow(label, tone, detail));
	if (!runtimeInfo) {
		addHealth("版本", "bad", "无法读取桌面/CLI 版本");
	} else {
		const cli = runtimeInfo.cliVersion;
		const drift =
			typeof runtimeInfo.cliMtimeMs === "number" &&
			typeof runtimeInfo.desktopMtimeMs === "number" &&
			runtimeInfo.cliMtimeMs > runtimeInfo.desktopMtimeMs + 120000;
		addHealth(
			"版本",
			cli ? (drift ? "warn" : "ok") : "bad",
			cli
				? `桌面 ${runtimeInfo.desktopVersion} · CLI ${cli}${drift ? " · CLI 比桌面新，建议重启桌面" : ""}`
				: "CLI 版本读取失败",
		);
	}
	if (!memoryStatus) addHealth("记忆仓库", "bad", "无法读取状态");
	else if (memoryStatus.syncError) addHealth("记忆仓库", "bad", `同步失败：${memoryStatus.syncError}`);
	else addHealth("记忆仓库", "ok", `${memoryStatus.mode} · ${memoryStatus.root}`);
	if (!collectorStatus || collectorStatus.pid === undefined) addHealth("采集器", "warn", "未运行");
	else {
		const failing = (collectorStatus.lastSources ?? []).filter((item) => item.kind === "source" && !item.ok).length;
		addHealth(
			"采集器",
			collectorStatus.lastOk === false ? "bad" : "ok",
			`${collectorStatus.runs} 轮 · 上次 ${relativeTime(collectorStatus.lastRunAt) || "未运行"}${failing ? ` · ${failing} 个来源异常` : ""}`,
		);
	}
	const disk = collectorStatus?.disk;
	if (disk) {
		const ratio = disk.totalBytes > 0 ? disk.freeBytes / disk.totalBytes : 1;
		addHealth(
			"归档磁盘",
			ratio < 0.1 ? "bad" : ratio < 0.2 ? "warn" : "ok",
			`${formatBytes(disk.freeBytes)} 可用 / ${formatBytes(disk.totalBytes)}`,
		);
	}
	infraHealthCache = { at: Date.now(), rows };
	return rows;
}

// Usage: date range, per-model aggregation and today's caps -------------------

let usageRangeMode = "7d";
let usageCustomFrom = "";
let usageCustomTo = "";
let usageView = "model";

function localDayKey(date) {
	const pad = (value) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function shiftDayKey(key, days) {
	const [year, month, day] = key.split("-").map(Number);
	return localDayKey(new Date(year, month - 1, day + days));
}

function usageWindow() {
	const today = localDayKey(new Date());
	if (usageRangeMode === "today") return { from: today, to: today };
	if (usageRangeMode === "30d") return { from: shiftDayKey(today, -29), to: today };
	if (usageRangeMode === "7d") return { from: shiftDayKey(today, -6), to: today };
	return { from: usageCustomFrom || shiftDayKey(today, -6), to: usageCustomTo || today };
}

function formatCount(value) {
	return Number(value || 0).toLocaleString("en-US");
}

function formatCompact(value) {
	const number = Number(value || 0);
	if (number >= 1e9) return `${(number / 1e9).toFixed(2)}B`;
	if (number >= 1e6) return `${(number / 1e6).toFixed(2)}M`;
	if (number >= 1e4) return `${(number / 1e3).toFixed(1)}k`;
	return formatCount(number);
}

function formatCost(value) {
	const number = Number(value || 0);
	if (number === 0) return "$0";
	if (number < 0.01) return `$${number.toFixed(4)}`;
	if (number < 1) return `$${number.toFixed(3)}`;
	return `$${number.toFixed(2)}`;
}

function usageNumbers(totals) {
	return [
		formatCount(totals.calls),
		formatCount(totals.input),
		formatCount(totals.output),
		formatCount(totals.cacheRead),
		formatCount(totals.totalTokens),
		formatCost(totals.cost),
	];
}

function usageTableRow(cells, tone) {
	return el(
		`div.usage-row${tone ? `.${tone}` : ""}`,
		{ role: "row" },
		...cells.map((text, index) =>
			el(index === 0 ? "span.usage-model" : "span.usage-num", {
				role: "cell",
				text: String(text),
				title: String(text),
			}),
		),
	);
}

function usageTable(report, byDay) {
	const head = byDay
		? ["日期", "调用", "输入", "输出", "缓存读", "合计 tokens", "成本"]
		: ["模型", "调用", "输入", "输出", "缓存读", "合计 tokens", "成本"];
	const rows = [usageTableRow(head, "head")];
	if (byDay) {
		for (const day of report.daily ?? []) rows.push(usageTableRow([day.date, ...usageNumbers(day.totals)]));
	} else {
		for (const model of report.models ?? []) rows.push(usageTableRow([model.key, ...usageNumbers(model)]));
	}
	rows.push(usageTableRow(["合计", ...usageNumbers(report.totals)], "total"));
	return el("div.usage-scroll", {}, el("div.usage-table", { role: "table" }, ...rows));
}

function usageLimitProgress(report) {
	const costLimit = Number(report.dailyCostLimit) || 0;
	const block = el(
		"div.usage-limit-block",
		{},
		el("div.usage-limit-title", { text: costLimit > 0 ? "今日成本 / 上限" : "今日用量 / 上限" }),
	);
	if (costLimit > 0) {
		const used = Number(report.today?.totals?.cost) || 0;
		const ratio = costLimit > 0 ? used / costLimit : 0;
		const tone = used >= costLimit ? "bad" : ratio >= 0.8 ? "warn" : "ok";
		const width = Math.min(100, Math.max(used > 0 ? 2 : 0, ratio * 100));
		block.append(
			el(
				"div.usage-limit-row",
				{},
				el("span.usage-limit-name", { text: "今日成本", title: "所有模型与外部 Agent 的当日累计成本" }),
				el("div.usage-progress", {}, el(`div.usage-progress-fill.${tone}`, { style: `width:${width}%` })),
				el("span.usage-limit-value", { text: `${formatCost(used)} / $${costLimit.toFixed(2)}` }),
				el(`span.badge.${tone}`, { text: used >= costLimit ? "已达上限" : `${Math.round(ratio * 100)}%` }),
			),
		);
		return block;
	}
	const limits = (report.limits ?? []).filter((entry) => Number(entry.limit) > 0);
	if (limits.length === 0) {
		block.append(
			el(
				"div.usage-limit-empty",
				{},
				el("span", { text: "没有生效的分模型日上限。" }),
				el("button.link", { type: "button", text: "去设置", onclick: () => void show("settings") }),
			),
		);
		return block;
	}
	for (const entry of limits) {
		const key = entry.key;
		const limit = Number(entry.limit) || 0;
		const source = entry.source === "default" ? "default" : "settings";
		const used = report.today?.models?.find((model) => model.key === key)?.totalTokens ?? 0;
		const ratio = limit > 0 ? used / limit : 0;
		const tone = used >= limit ? "bad" : ratio >= 0.8 ? "warn" : "ok";
		const width = Math.min(100, Math.max(used > 0 ? 2 : 0, ratio * 100));
		block.append(
			el(
				"div.usage-limit-row",
				{},
				el("span.usage-limit-name", {
					text: key,
					title: source === "default" ? `${key}（默认上限：近期日均 ×2）` : `${key}（设置）`,
				}),
				el("div.usage-progress", {}, el(`div.usage-progress-fill.${tone}`, { style: `width:${width}%` })),
				el("span.usage-limit-value", {
					text: `${formatCompact(used)} / ${formatCompact(limit)}${source === "default" ? "（默认）" : ""}`,
				}),
				el(`span.badge.${tone}`, { text: used >= limit ? "已达上限" : `${Math.round(ratio * 100)}%` }),
			),
		);
	}
	return block;
}

function usageBodyNodes(report) {
	const nodes = [
		el(
			"div.usage-summary",
			{},
			el("span.metric", { text: `调用 ${formatCount(report.totals.calls)} 次` }),
			el("span.metric", { text: `tokens ${formatCount(report.totals.totalTokens)}` }),
			el("span.metric", { text: `成本 ${formatCost(report.totals.cost)}` }),
			report.assistant?.model_calls > 0
				? el("span.metric", { text: `助理调用 ${formatCount(report.assistant.model_calls)} 次` })
				: null,
		),
	];
	if (report.totals.calls === 0) {
		nodes.push(
			el(
				"div.usage-empty",
				{},
				icon("chart", 18),
				el("span", { text: "该时间段没有用量记录。运行一次会话后，这里会按模型汇总 tokens 与成本。" }),
			),
		);
	} else {
		nodes.push(usageTable(report, usageView === "day"));
	}
	nodes.push(usageLimitProgress(report));
	return nodes;
}

function usageError(message, retry) {
	return el(
		"div.usage-error",
		{},
		icon("warn", 15),
		el("span", { text: message }),
		retry ? el("button.small", { type: "button", text: "重试", onclick: retry }) : null,
	);
}

function usageSection() {
	const body = el("div.usage-body");
	let report = null;
	let seq = 0;
	const render = () => {
		if (report) body.replaceChildren(...usageBodyNodes(report));
	};
	const load = async () => {
		const local = ++seq;
		const range = usageWindow();
		if (range.from > range.to) {
			report = null;
			body.replaceChildren(usageError("起始日期不能晚于结束日期。"));
			return;
		}
		body.replaceChildren(el("div.loading", {}, el("span.spinner"), el("span", { text: "正在汇总用量…" })));
		try {
			const data = await ton("usage", "--from", range.from, "--to", range.to);
			if (local !== seq) return;
			report = data;
			render();
		} catch (error) {
			if (local !== seq) return;
			report = null;
			body.replaceChildren(usageError(`读取失败：${errorText(error)}`, () => void load()));
		}
	};

	const rangeButtons = [
		["today", "今天"],
		["7d", "近 7 天"],
		["30d", "近 30 天"],
		["custom", "自定义"],
	].map(([mode, label]) => {
		const button = el("button", { type: "button", text: label });
		button.addEventListener("click", () => {
			usageRangeMode = mode;
			syncControls();
			void load();
		});
		return [mode, button];
	});
	const viewButtons = [
		["model", "按模型"],
		["day", "按日"],
	].map(([mode, label]) => {
		const button = el("button", { type: "button", text: label });
		button.addEventListener("click", () => {
			usageView = mode;
			syncControls();
			render();
		});
		return [mode, button];
	});
	const fromInput = el("input.usage-date", {
		type: "date",
		value: usageCustomFrom,
		"aria-label": "起始日期",
	});
	const toInput = el("input.usage-date", {
		type: "date",
		value: usageCustomTo,
		"aria-label": "结束日期",
	});
	const apply = el("button.small", {
		type: "button",
		text: "应用",
		onclick: () => {
			usageCustomFrom = fromInput.value;
			usageCustomTo = toInput.value;
			if (usageCustomFrom && usageCustomTo && usageCustomFrom > usageCustomTo) {
				toast("起始日期不能晚于结束日期");
				return;
			}
			void load();
		},
	});
	const custom = el(
		"div.usage-custom",
		{ hidden: usageRangeMode !== "custom" },
		el("span", { text: "从" }),
		fromInput,
		el("span", { text: "至" }),
		toInput,
		apply,
	);
	function syncControls() {
		for (const [mode, button] of rangeButtons) button.classList.toggle("active", mode === usageRangeMode);
		for (const [mode, button] of viewButtons) button.classList.toggle("active", mode === usageView);
		custom.hidden = usageRangeMode !== "custom";
		if (usageRangeMode === "custom") {
			const range = usageWindow();
			if (!fromInput.value) fromInput.value = range.from;
			if (!toInput.value) toInput.value = range.to;
		}
	}
	syncControls();
	const head = el(
		"div.usage-head",
		{},
		el("h3", { text: "用量统计" }),
		el("span.spacer"),
		el("div.usage-seg", {}, ...viewButtons.map(([, button]) => button)),
		el("div.usage-seg", {}, ...rangeButtons.map(([, button]) => button)),
	);
	void load();
	return el("section.ov-group.usage-group", {}, head, custom, body);
}

function ovSummaryLink(text, action) {
	return el("button.link", {
		type: "button",
		text,
		onclick: (event) => {
			event.preventDefault();
			event.stopPropagation();
			action();
		},
	});
}

function assistantOverview(selfData) {
	const self = selfData?.self;
	const name = assistantName();
	const mood = self?.mood?.trim() || "平静";
	const narrative = (self?.narrative ?? "").trim();
	const paragraphs = narrative
		.split(/\n{2,}/)
		.flatMap((paragraph) => paragraph.split(/\n/))
		.map((paragraph) => paragraph.trim())
		.filter(Boolean);
	return el(
		"section.ov-group.ov-assistant",
		{},
		el("img.ov-assistant-photo", { src: assistantOverviewSrc("assistant-portrait.png"), alt: name }),
		el(
			"div.ov-assistant-content",
			{},
			el("div.ov-assistant-head", {}, el("h3", { text: name }), el("span.ov-assistant-mood", { text: mood })),
			el(
				"div.ov-assistant-story",
				{},
				paragraphs.length > 0
					? paragraphs.map((paragraph) => el("p", { text: paragraph }))
					: el("p", { text: "还没有自述，等我慢慢长出来 🌱" }),
			),
		),
	);
}

async function renderOverview() {
	const [status, activity, infraRows, selfData] = await Promise.all([
		ton("status"),
		ton("activity", "--limit", "20").catch(() => null),
		loadInfraHealthRows(),
		ton("self", "show").catch(() => null),
	]);
	const running = (activity?.entries ?? []).filter(
		(entry) => entry.kind === "agent" && RUNNING_STATUS.has(entry.status),
	);
	const runningGroup =
		running.length > 0
			? el(
					"section.ov-group",
					{},
					el("h3", { text: "正在执行" }),
					el(
						"div.ov-runs",
						{},
						running.map((entry) => {
							const note = [...(entry.notes ?? [])].reverse().find((item) => item.message);
							const meta = [
								entry.trigger === "manual" ? "手动启动" : "自动处理",
								entry.item?.source_label,
								elapsedSince(entry.ts),
							].filter(Boolean);
							return el(
								"article.ov-run",
								{},
								el(
									"div.ov-run-head",
									{},
									el("span.ov-run-title", { text: entry.item?.title ?? "（事项已清理）" }),
									el(
										`span.badge.${AGENT_STATUS_TONE[entry.status] ?? "muted"}`,
										{},
										el("span.badge-dot"),
										AGENT_STATUS_LABEL[entry.status] ?? entry.status,
									),
								),
								el("div.ov-run-meta", { text: meta.join(" · ") }),
								note || entry.message ? el("div.ov-run-note", { text: note?.message ?? entry.message }) : null,
							);
						}),
					),
					el(
						"div.ov-links",
						{},
						el("button.link", { type: "button", text: "查看汇报", onclick: () => void show("activity") }),
					),
				)
			: null;
	const health = Object.entries(status.health ?? {});
	const healthOK = health.length > 0 && health.every(([, entry]) => entry.enabled && !(entry.failing > 0));
	const lastRunText = status.last_run
		? `${shortTime(status.last_run.started_at)} · ${status.last_run.reason ?? ""}`
		: "还没有运行";
	const statusGroup = el(
		"details.ov-group.ov-fold",
		{ open: true },
		el(
			"summary.ov-summary",
			{},
			el("h3", { text: "运行状态" }),
			el("span.spacer"),
			ovSummaryLink("历史", () => show("history")),
			ovSummaryLink("日志", () => show("runs")),
		),
		el(
			"dl.ov-list",
			{},
			el("dt", { text: "状态" }),
			el("dd", { text: status.enabled ? "已启用" : "已停用" }),
			el("dt", { text: "自动处理" }),
			el("dd", {
				text: status.auto_handle === false ? "关" : `开 · ${status.coding_agent_label ?? status.coding_agent ?? "自动"}`,
			}),
			status.paused_until ? el("dt", { text: "暂停" }) : null,
			status.paused_until ? el("dd", { text: `至 ${shortTime(status.paused_until)}` }) : null,
			el("dt", { text: "静默时段" }),
			el("dd", {
				text: `${status.quiet_hours?.start ?? ""}–${status.quiet_hours?.end ?? ""}${status.quiet_now ? "（当前）" : ""}`,
			}),
			el("dt", { text: "今日提醒" }),
			el("dd", {
				text: `${status.notified_today ?? 0}${status.daily_cap > 0 ? ` / ${status.daily_cap}` : ""}`,
			}),
			el("dt", { text: "上一轮" }),
			el("dd.clamp", { text: lastRunText, title: lastRunText }),
			status.triage_failing ? el("dt", { text: "模型" }) : null,
			status.triage_failing ? el("dd", { text: `连续失败 ${status.triage_failing} 轮` }) : null,
		),
	);
	const healthGroup =
		health.length > 0
			? el(
					"section.ov-group",
					{},
					el("h3", { text: "数据源" }),
					healthOK
						? el("div.ov-line", {}, icon("check", 12), el("span", { text: `${health.map(([source]) => source).join(" · ")} 正常` }))
						: el(
								"dl.ov-list",
								{},
								...health.flatMap(([source, entry]) => {
									const state = !entry.enabled ? "off" : entry.failing > 0 ? "bad" : "";
									const text = !entry.enabled ? "关闭" : entry.failing > 0 ? `连续失败 ${entry.failing} 轮` : "正常";
									return [el("dt", {}, el(`span.dot${state ? `.${state}` : ""}`), source), el("dd", { text })];
								}),
							),
				)
			: null;
	const infraGroup = el(
		"details.ov-group.ov-fold",
		{ open: true },
		el("summary.ov-summary", {}, el("h3", { text: "本机健康" })),
		el("div.health-list", {}, ...infraRows),
	);
	const errors =
		(status.settings_errors ?? []).length > 0
			? el(
					"section.ov-group",
					{},
					el("h3", { text: "配置问题" }),
					el("pre", { text: status.settings_errors.join("\n") }),
				)
			: null;
	return [
		el(
			"div.overview",
			{},
			assistantOverview(selfData),
			usageSection(),
			statusGroup,
			infraGroup,
			runningGroup,
			healthGroup,
			errors,
		),
	];
}

function field(label, hint, input) {
	const stretch = input.tagName === "TEXTAREA" ? ".wide" : "";
	return el(`label.field${stretch}`, {}, el("span.field-label", { text: label }), input, hint ? el("span.field-hint", { text: hint }) : null);
}

function scheduleModeOf(cron) {
	const daily = /^(\d+) (\d+) \* \* \*$/.exec(cron);
	if (daily) return { mode: "daily", time: `${daily[2].padStart(2, "0")}:${daily[1].padStart(2, "0")}` };
	const weekly = /^(\d+) (\d+) \* \* ([\d,]+)$/.exec(cron);
	if (weekly) {
		const names = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
		const days = weekly[3].split(",").map((value) => names[Number(value)] ?? value).join(",");
		return { mode: "weekly", days, time: `${weekly[2].padStart(2, "0")}:${weekly[1].padStart(2, "0")}` };
	}
	return { mode: "cron", cron };
}

async function renderSchedule() {
	const [data, info] = await Promise.all([schedule(["list"]), schedule(["status"]).catch(() => null)]);
	const jobs = data.jobs ?? [];
	let editing = null;

	const name = el("input", { type: "text", placeholder: "例如：每日早报" });
	const kind = el("select", {},
		el("option", { value: "prompt", text: "直发 prompt（最少 1 小时）" }),
		el("option", { value: "gated", text: "脚本前置（最少 1 分钟）" }),
	);
	const mode = el("select", {},
		el("option", { value: "daily", text: "每天" }),
		el("option", { value: "weekly", text: "每周" }),
		el("option", { value: "every", text: "每隔" }),
		el("option", { value: "cron", text: "自定义 cron" }),
	);
	const time = el("input", { type: "time", value: "09:00" });
	const weekTime = el("input", { type: "time", value: "09:00" });
	const days = el("input", { type: "text", placeholder: "mon-fri", value: "mon-fri" });
	const every = el("input", { type: "text", placeholder: "1h / 2h / 1m", value: "2h" });
	const cron = el("input", { type: "text", placeholder: "0 9 * * 1-5" });
	const prompt = el("textarea", { rows: "4", placeholder: "到点让 ton 做什么…" });
	const cwd = el("input", { type: "text", placeholder: "~ 或绝对路径", value: "~" });
	const script = el("input", { type: "text", placeholder: "/path/to/check.sh" });
	const scriptArgs = el("textarea", { rows: "2", placeholder: "每行一个参数（可选）" });
	const status = el("span.card-hint", { text: "" });
	const submit = el("button.primary.icon-button", { type: "submit", title: "保存", "aria-label": "保存" }, icon("save", 14));

	const nameField = field("名称", null, name);
	const kindField = field("类型", null, kind);
	const modeField = field("频率", null, mode);
	const dailyField = field("时间", null, time);
	const weeklyField = field("星期与时间", "例如 mon-fri 09:00", el("div.schedule-row", {}, days, weekTime));
	const everyField = field("间隔", "分钟需整除 60，小时需整除 24", every);
	const cronField = field("cron", "分 时 日 月 周；本地时区", cron);
	const promptField = field("prompt", "直发必填；脚本可覆盖", prompt);
	const cwdField = field("工作目录", "~ 会展开", cwd);
	const scriptField = field("前置脚本", "可执行文件；stdin JSON → stdout {send, prompt|reason}", script);
	const scriptArgsField = field("脚本参数（可选）", "每行一个参数，不经过 shell", scriptArgs);
	const scriptBlock = el("div.settings-grid", {}, scriptField, scriptArgsField);
	scriptArgsField.classList.add("wide");
	nameField.classList.add("wide");
	cwdField.classList.add("wide");
	cronField.classList.add("wide");
	const syncKind = () => {
		scriptBlock.hidden = kind.value !== "gated";
		if (kind.value === "gated" && mode.value === "every" && every.value === "2h") every.value = "1m";
		if (kind.value === "prompt" && mode.value === "every" && every.value === "1m") every.value = "2h";
	};
	kind.addEventListener("change", syncKind);
	syncKind();
	const syncMode = () => {
		for (const node of [dailyField, weeklyField, everyField, cronField]) node.hidden = true;
		const selected = mode.value;
		if (selected === "daily") dailyField.hidden = false;
		if (selected === "weekly") weeklyField.hidden = false;
		if (selected === "every") everyField.hidden = false;
		if (selected === "cron") cronField.hidden = false;
	};
	mode.addEventListener("change", syncMode);
	syncMode();
	for (const input of [name, kind, mode, time, weekTime, days, every, cron, prompt, cwd, script, scriptArgs]) {
		input.addEventListener("input", () => {
			scheduleDirty = true;
		});
	}

	const form = el(
		"form.card.schedule-form",
		{ hidden: true },
		cardHead("clock", "新建 / 编辑定时任务"),
		el("div.settings-grid", {}, nameField, kindField, modeField, dailyField, weeklyField, everyField, cronField),
		promptField,
		cwdField,
		scriptBlock,
		el(
			"div.card-foot",
			{},
			status,
			iconButton("x", "取消", () => {
				editing = null;
				scheduleDirty = false;
				form.reset();
				form.hidden = true;
			}),
			submit,
		),
	);
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const who = editing ?? name.value.trim();
		if (!who) {
			status.textContent = "名称不能为空";
			return;
		}
		if (kind.value === "prompt" && !prompt.value.trim()) {
			status.textContent = "直发任务的 prompt 不能为空";
			return;
		}
		if (kind.value === "gated" && !script.value.trim()) {
			status.textContent = "脚本前置任务需要脚本路径";
			return;
		}
		const args = [editing ? "update" : "add", who];
		if (editing && name.value.trim() && name.value.trim() !== editing) args.push("--name", name.value.trim());
		if (mode.value === "daily") args.push("--daily", time.value);
		else if (mode.value === "weekly") args.push("--weekly", `${days.value.trim()} ${weekTime.value}`);
		else if (mode.value === "every") args.push("--every", every.value.trim());
		else args.push("--cron", cron.value.trim());
		args.push("--kind", kind.value);
		if (kind.value === "gated") {
			args.push("--script", script.value.trim());
			for (const arg of scriptArgs.value.split("\n").map((line) => line.trim()).filter(Boolean)) {
				args.push("--script-arg", arg);
			}
		}
		args.push("--prompt-file", "-", "--cwd", cwd.value.trim() || "~");
		submit.disabled = true;
		status.textContent = "保存中…";
		try {
			await schedule(args, prompt.value);
			scheduleDirty = false;
			editing = null;
			toast("定时任务已保存");
			await show("schedule");
		} catch (error) {
			status.textContent = `失败：${errorText(error)}`;
			submit.disabled = false;
		}
	});

	const edit = (job) => {
		editing = job.id;
		scheduleDirty = true;
		form.hidden = false;
		name.value = job.name;
		prompt.value = job.prompt ?? "";
		cwd.value = job.cwd ?? "~";
		kind.value = job.kind === "gated" ? "gated" : "prompt";
		script.value = job.script ?? "";
		scriptArgs.value = (job.script_args ?? []).join("\n");
		const parsed = scheduleModeOf(job.cron ?? "* * * * *");
		mode.value = parsed.mode;
		time.value = parsed.time ?? "09:00";
		weekTime.value = parsed.time ?? "09:00";
		days.value = parsed.days ?? "mon-fri";
		every.value = parsed.cron ?? "30m";
		cron.value = parsed.cron ?? job.cron ?? "";
		syncKind();
		syncMode();
		form.scrollIntoView({ behavior: "smooth", block: "start" });
	};

	const cards = jobs.map((job) => {
		const runState = job.last_status ? `${job.last_status} · ${shortTime(job.last_run_at)}` : "从未运行";
		const checked = job.last_checked_at
			? `上次检查 ${shortTime(job.last_checked_at)}${job.last_gate ? ` · ${job.last_gate}` : ""}`
			: "";
		const checkedTone = /error|fail|失败/i.test(job.last_gate ?? "") ? ".bad" : "";
		const output = el("pre.schedule-output", { hidden: true });
		const detail = iconButton("list", "运行记录", async (event) => {
				event.currentTarget.disabled = true;
				try {
					const result = await schedule(["show", job.id, "--runs", "5"]);
					const runs = result.runs ?? [];
					output.textContent =
						runs.map((run) => `#${run.id} ${run.status} ${shortTime(run.started_at ?? run.claimed_at)}\n${run.output_tail ?? run.error ?? ""}`).join("\n\n") ||
						"没有运行记录";
					output.hidden = !output.hidden;
				} catch (error) {
					toast(`读取失败：${errorText(error)}`);
				} finally {
					event.currentTarget.disabled = false;
				}
		});
		const run = iconButton("play", "立即运行", async (event) => {
				event.currentTarget.disabled = true;
				try {
					await schedule(["run", job.id]);
					toast("已启动");
					setTimeout(() => void show("schedule"), 800);
				} catch (error) {
					toast(`启动失败：${errorText(error)}`);
					event.currentTarget.disabled = false;
				}
		}, "small.primary");
		const toggle = iconButton("power", job.enabled ? "停用" : "启用", async (event) => {
				event.currentTarget.disabled = true;
				try {
					await schedule([job.enabled ? "disable" : "enable", job.id]);
					await show("schedule");
				} catch (error) {
					toast(`失败：${errorText(error)}`);
					event.currentTarget.disabled = false;
				}
		});
		const remove = confirmIconButton("trash", "删除", async () => {
			try {
				await schedule(["remove", job.id]);
				await show("schedule");
			} catch (error) {
				toast(`删除失败：${errorText(error)}`);
			}
		});
		return el(
			"section.card.schedule-card",
			{},
			cardHead("clock", job.name),
			el("div.schedule-meta", { text: `${job.kind === "gated" ? "脚本前置" : "直发"} · ${job.summary ?? job.cron} · ${job.enabled ? "启用" : "停用"}` }),
			el("div.schedule-meta", { text: `下次 ${shortTime(job.next_run_at)} · 上次 ${runState}` }),
			checked ? el(`div.schedule-meta${checkedTone}`, { text: checked }) : null,
			el("div.item-actions", {}, run, detail, iconButton("pencil", "编辑", () => edit(job)), toggle, remove),
			output,
		);
	});

	const statusLine = info
		? `共 ${info.jobs} 个任务，启用 ${info.enabled}，运行中 ${info.running} · 本小时模型调用 ${info.callsLastHour ?? 0}/${info.callCap ?? 20}`
		: "定时任务";
	const openForm = () => {
		form.hidden = false;
		scheduleDirty = true;
		form.scrollIntoView({ behavior: "smooth", block: "start" });
	};
	const newButton = el(
		"button.small.icon-button",
		{ type: "button", title: "新建任务", "aria-label": "新建任务", onclick: openForm },
		icon("plus", 14),
	);
	return [
		el("div.act-section.schedule-toolbar", {}, el("span", { text: statusLine }), newButton),
		...(cards.length > 0 ? cards : [emptyState("clock", "还没有定时任务", "点 + 新建，或让 agent 用 ton schedule 创建。")]),
		form,
	];
}

/** Knowledge page: native desktop controls, backed by `ton kb desktop … --json`. */
const KB_SOURCE_TONE = {
	ready: "ok",
	"needs-config": "warn",
	"needs-login": "warn",
	stub: "muted",
	idle: "muted",
};

function kbBadge(text, tone = "muted") {
	return el(`span.badge.${tone}`, { text });
}

function kbSourceHint(c, enabled, ownerOther, owner) {
	if (ownerOther) return "打开开关可接管";
	if (!enabled) return "未启用；打开开关后本机接管并同步";
	return c.status === "ready" ? c.hint : c.hint || c.statusLabel;
}

function kbSourceConfig(c, cfg, meta) {
	const id = c.id;
	const details = el("details.kb-source-config");
	const body = el("div.kb-source-form");
	details.append(el("summary", { text: id === "wechat" ? "采集黑名单" : "连接信息" }), body);

	let collect = () => ({ patch: {} });
	if (id === "wechat") {
		const current = cfg.wechat ?? {};
		const names = el("textarea", {
			rows: "4",
			placeholder: "每行一个显示名，例如：某某群",
		});
		names.value = (current.blacklist ?? []).join("\n");
		const ids = el("textarea", {
			rows: "3",
			placeholder: "每行一个 wxid / roomid；改名也生效",
		});
		ids.value = (current.blacklistIds ?? []).join("\n");
		const mode = el(
			"select",
			{},
			el("option", { value: "contains" }, "子串匹配（默认）"),
			el("option", { value: "exact" }, "完全匹配"),
		);
		mode.value = current.blacklistNameMode === "exact" ? "exact" : "contains";
		const lookup = el("input", { type: "text", placeholder: "名称关键词" });
		const popup = el("div.kb-contact-pop");
		popup.hidden = true;
		const addContact = (hit) => {
			const lines = ids.value
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
			if (lines.includes(hit.id)) {
				toast(`已在黑名单：${hit.name}`);
				return;
			}
			lines.push(hit.id);
			ids.value = lines.join("\n");
			ids.dispatchEvent(new Event("focusout", { bubbles: true }));
			toast(`已加入黑名单：${hit.name}`);
		};
		let searchSeq = 0;
		let searchTimer = 0;
		let popupListening = false;
		const onOutsidePointer = (event) => {
			if (event.target === lookup || popup.contains(event.target)) return;
			hidePopup();
		};
		const attachPopupListeners = () => {
			if (popupListening) return;
			popupListening = true;
			document.addEventListener("pointerdown", onOutsidePointer, true);
			window.addEventListener("scroll", placePopup, true);
			window.addEventListener("resize", placePopup);
		};
		const detachPopupListeners = () => {
			if (!popupListening) return;
			popupListening = false;
			document.removeEventListener("pointerdown", onOutsidePointer, true);
			window.removeEventListener("scroll", placePopup, true);
			window.removeEventListener("resize", placePopup);
		};
		const hidePopup = () => {
			popup.hidden = true;
			detachPopupListeners();
		};
		const placePopup = () => {
			if (popup.hidden) return;
			const rect = lookup.getBoundingClientRect();
			if (rect.width === 0 || rect.bottom < 0 || rect.top > window.innerHeight) {
				hidePopup();
				return;
			}
			const left = Math.min(Math.max(8, rect.left), window.innerWidth - popup.offsetWidth - 8);
			let top = rect.bottom + 6;
			if (top + popup.offsetHeight > window.innerHeight - 8 && rect.top - popup.offsetHeight - 6 >= 8) {
				top = rect.top - popup.offsetHeight - 6;
			}
			popup.style.left = `${Math.round(left)}px`;
			popup.style.top = `${Math.round(top)}px`;
		};
		const search = async () => {
			const q = lookup.value.trim();
			const seq = ++searchSeq;
			clearTimeout(searchTimer);
			if (!q) {
				hidePopup();
				return;
			}
			try {
				const result = await invoke("knowledge", { args: ["wechat-contacts", q] });
				if (seq !== searchSeq) return;
				const contacts = Array.isArray(result.contacts) ? result.contacts : [];
				popup.replaceChildren();
				if (contacts.length === 0) {
					popup.append(el("div.kb-contact-empty", { text: "没有匹配的联系人或群。" }));
				} else {
					for (const hit of contacts) {
						popup.append(
							el(
								"div.kb-contact-hit",
								{},
								el("span.kb-contact-name", { text: hit.name }),
								el("span.kb-contact-id", { text: hit.id }),
								el("button.small", { text: "加入", onclick: () => addContact(hit) }),
							),
						);
					}
				}
				popup.hidden = false;
				attachPopupListeners();
				placePopup();
			} catch (error) {
				if (seq !== searchSeq) return;
				popup.replaceChildren(el("div.kb-contact-empty", { text: `搜索失败：${errorText(error)}` }));
				popup.hidden = false;
				attachPopupListeners();
				placePopup();
			}
		};
		lookup.addEventListener("input", () => {
			clearTimeout(searchTimer);
			searchTimer = window.setTimeout(() => void search(), 250);
		});
		lookup.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				void search();
			} else if (event.key === "Escape") {
				hidePopup();
			}
		});
		details.addEventListener("toggle", () => {
			if (!details.open) hidePopup();
		});
		body.append(
			el("p.kb-note", { text: "命中黑名单的会话不采集、不做 OCR/媒体。电脑登录微信后点同步即可。" }),
			el(
				"div.kb-blacklist-cols",
				{},
				el(
					"div.kb-blacklist-col",
					{},
					field("黑名单名称", "每行一个，按显示名匹配（忽略空白、大小写）", names),
					el("div.field.kb-mode-row", {}, mode),
				),
				el(
					"div.kb-blacklist-col",
					{},
					field("黑名单 ID", "每行一个 wxid / roomid；改名也生效", ids),
					el("div.field.kb-search-row", {}, lookup),
					popup,
				),
			),
		);
		collect = () => ({
			patch: {
				wechat: {
					blacklist: names.value.split("\n").map((line) => line.trim()).filter(Boolean),
					blacklistIds: ids.value.split("\n").map((line) => line.trim()).filter(Boolean),
					blacklistNameMode: mode.value,
				},
			},
		});
		return { details, body, collect };
	}

	if (id === "email") {
		const configured = Array.isArray(cfg.email) ? cfg.email : [];
		const accounts = configured.length > 0 ? configured : [{}];
		const passwordUsers = new Set((meta.emailPasswordUsers || []).map((user) => String(user).toLowerCase()));
		const envPasswordSet = Boolean(meta.emailEnvPasswordSet);
		const rows = [];
		const list = el("div.kb-email-list");
		const addRow = (account = {}) => {
			const name = el("input", { type: "text", placeholder: "账号名称（可选）", value: account.name || "" });
			const host = el("input", { type: "text", placeholder: "例如 imap.qq.com", value: account.host || "" });
			const port = el("input", { type: "number", placeholder: "993", value: account.port ?? "" });
			const user = el("input", { type: "text", placeholder: "name@example.com", value: account.user || "" });
			const saved = Boolean(account.user && passwordUsers.has(String(account.user).toLowerCase()));
			const password = el("input", {
				type: "password",
				autocomplete: "new-password",
				placeholder: saved
					? "已有密码；留空不修改"
					: envPasswordSet
						? "已用 TON_EMAIL_PASSWORD；留空沿用"
						: "邮箱密码或授权码",
			});
			const env = el("input", {
				type: "text",
				placeholder: "TON_EMAIL_PASSWORD",
				value: account.passwordEnv || "",
			});
			const folders = el("input", {
				type: "text",
				placeholder: "INBOX，多个用逗号分隔",
				value: (account.folders || []).join(", "),
			});
			const tls = el("input", { type: "checkbox" });
			tls.checked = account.tls !== false;
			const entry = { name, host, port, user, password, env, folders, tls };
			const row = el(
				"div.kb-email-row",
				{},
				el(
					"div.kb-email-row-head",
					{},
					name,
					iconButton("trash", "删除账号", () => {
						row.remove();
						const index = rows.indexOf(entry);
						if (index >= 0) rows.splice(index, 1);
					}),
				),
				el(
					"div.settings-grid",
					{},
					field("IMAP 服务器", null, host),
					field("端口", "一般 993", port),
					field("邮箱账号", null, user),
					field("密码", null, password),
					field("密码环境变量", "留空读 TON_EMAIL_PASSWORD", env),
					field("收件箱", "可选，逗号分隔", folders),
				),
				el("label.switch-row", {}, tls, el("span", { text: "加密连接（TLS）" })),
			);
			list.append(row);
			rows.push(entry);
		};
		for (const account of accounts) addRow(account);
		const add = el("button.small", { type: "button", text: "添加邮箱账号" });
		add.addEventListener("click", () => addRow({}));
		body.append(list, el("div.kb-form-foot", {}, add));
		collect = () => {
			const patch = {};
			const secrets = {};
			const passwords = {};
			const seen = new Set();
			const out = [];
			for (const row of rows) {
				const host = row.host.value.trim();
				const user = row.user.value.trim();
				const name = row.name.value.trim();
				if (!host && !user && !name) continue;
				const label = name || user || "邮箱账号";
				if (!host || !user) return { error: `${label}：请填写 IMAP 服务器和邮箱账号。` };
				const key = user.toLowerCase();
				if (seen.has(key)) return { error: `邮箱账号重复：${user}` };
				seen.add(key);
				const account = { host, user, tls: row.tls.checked };
				if (name) account.name = name;
				const portRaw = row.port.value.trim();
				if (portRaw) {
					const port = Number(portRaw);
					if (!Number.isFinite(port) || port <= 0) return { error: `${label}：端口需为正整数。` };
					account.port = port;
				}
				const envName = row.env.value.trim();
				if (envName) account.passwordEnv = envName;
				const foldersRaw = row.folders.value.trim();
				if (foldersRaw) {
					account.folders = foldersRaw
						.split(/[,，]/)
						.map((value) => value.trim())
						.filter(Boolean);
				}
				out.push(account);
				const password = row.password.value;
				if (password) passwords[key] = password;
				else if (!passwordUsers.has(key) && !envPasswordSet) {
					return { error: `${label}：请填写邮箱密码（或授权码）。` };
				}
			}
			if (out.length === 0) return { error: "请至少填写一个邮箱账号。" };
			patch.email = out;
			if (Object.keys(passwords).length > 0) secrets.emailPasswords = passwords;
			return { patch, secrets: Object.keys(secrets).length > 0 ? secrets : undefined };
		};
		return { details, body, collect };
	}

	if (id === "notion") {
		const notion = cfg.notion || {};
		const tokenReady = Boolean(notion.token || notion.tokenFile || meta.notion?.tokenReady);
		const token = el("input", {
			type: "password",
			autocomplete: "off",
			placeholder: tokenReady ? "已保存，留空不修改" : "粘贴 Notion 集成 Token",
		});
		const pages = el("input", {
			type: "text",
			value: (notion.pageIds || []).join(", "),
			placeholder: "页面 ID，逗号分隔；留空按集成权限同步",
		});
		body.append(
			el(
				"div.settings-grid",
				{},
				field("集成 Token", notion.tokenFile ? `来源：${notion.tokenFile}` : null, token),
				field("指定页面", "可选", pages),
			),
		);
		collect = () => {
			const patch = { notion: {} };
			const value = token.value.trim();
			if (value) patch.notion.token = value;
			const raw = pages.value.trim();
			patch.notion.pageIds = raw
				? raw.split(/[,，]/).map((item) => item.trim()).filter(Boolean)
				: [];
			if (!value && !notion.token && !notion.tokenFile && !meta.notion?.tokenReady) {
				return { error: "请粘贴 Notion 集成 Token。" };
			}
			return { patch };
		};
		return { details, body, collect };
	}

	if (id === "obsidian") {
		const vaults = el("textarea.compact", {
			placeholder: "每行一个笔记库路径",
		});
		vaults.value = (cfg.obsidian?.vaults || [])
			.map((entry) => entry.path || "")
			.filter(Boolean)
			.join("\n");
		body.append(field("笔记库文件夹", "文件夹里应有 .obsidian 配置目录", vaults));
		collect = () => {
			const paths = vaults.value
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
			if (paths.length === 0) return { error: "请至少填写一个 Obsidian 笔记库文件夹。" };
			return { patch: { obsidian: { vaults: paths.map((path) => ({ path })) } } };
		};
		return { details, body, collect };
	}

	if (id === "tencent-docs") {
		const tencent = cfg["tencent-docs"] || {};
		const clientId = el("input", {
			type: "text",
			value: tencent.clientId || meta.tencentDocs?.clientId || "",
		});
		const clientSecret = el("input", { type: "password", autocomplete: "off", placeholder: "留空不修改" });
		const openId = el("input", {
			type: "text",
			value: tencent.openId || meta.tencentDocs?.openId || "",
		});
		const accessToken = el("input", {
			type: "password",
			autocomplete: "off",
			placeholder: meta.tencentDocs?.tokenReady ? "已保存，留空不修改" : "访问令牌",
		});
		body.append(
			el(
				"div.settings-grid",
				{},
				field("应用 ID", null, clientId),
				field("应用密钥", null, clientSecret),
				field("用户 openId", null, openId),
				field("访问令牌", tencent.tokenFile ? `来源：${tencent.tokenFile}` : null, accessToken),
			),
		);
		collect = () => {
			const patch = { "tencent-docs": {} };
			const set = (key, input) => {
				const value = input.value.trim();
				if (value) patch["tencent-docs"][key] = value;
			};
			set("clientId", clientId);
			set("clientSecret", clientSecret);
			set("openId", openId);
			set("accessToken", accessToken);
			if (!patch["tencent-docs"].clientId && !tencent.clientId) return { error: "请填写应用 ID。" };
			if (!patch["tencent-docs"].openId && !tencent.openId) return { error: "请填写用户 openId。" };
			if (!patch["tencent-docs"].accessToken && !tencent.accessToken && !tencent.tokenFile) {
				return { error: "请填写访问令牌。" };
			}
			return { patch };
		};
		return { details, body, collect };
	}

	if (id === "git") {
		const repos = el("textarea.compact", {
			placeholder: "每行一个在线 Git 地址，例如 https://github.com/org/repo.git",
		});
		repos.value = (cfg.git?.repos || [])
			.map((entry) => entry.url || "")
			.filter(Boolean)
			.join("\n");
		body.append(field("仓库列表", "各节点按 URL 自行 clone 到归档文件夹的 git 子目录", repos));
		collect = () => {
			const lines = repos.value
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
			if (lines.length === 0) return { error: "请至少填一个在线 Git 地址。" };
			const invalid = lines.find((line) => !/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(line));
			if (invalid) return { error: `只支持在线 Git 地址，不接受本地路径：${invalid}` };
			return { patch: { git: { repos: lines.map((url) => ({ url })) } } };
		};
		return { details, body, collect };
	}

	body.append(el("p.kb-note", { text: "暂无该来源的配置表单。" }));
	return { details, body, collect };
}

function kbSourceCard(c, cfg, meta, owner, node, hasArchive, last) {
	const ownerOther = Boolean(owner && owner !== node);
	const enabled = Boolean(c.enabled) && !ownerOther;
	const toggle = el("input", { type: "checkbox" });
	toggle.checked = enabled;
	toggle.disabled = !hasArchive;
	toggle.addEventListener("change", async () => {
		const on = toggle.checked;
		toggle.disabled = true;
		try {
			await invoke("knowledge", {
				args: ["patch", "-"],
				stdin: JSON.stringify({ enabled: { [c.id]: on } }),
			});
			toast(on ? "已启用；另一节点会在下一轮停止采集" : "已停用，已从检索索引移除");
			await show("knowledge");
		} catch (error) {
			toggle.checked = !on;
			toast(`失败：${errorText(error)}`);
		} finally {
			toggle.disabled = !hasArchive;
		}
	});

	const badges = [];
	if (c.indexedDocs > 0) badges.push(kbBadge(`${c.indexedDocs} 条`, "ok"));
	if (enabled && c.status !== "ready" && c.status !== "idle") {
		badges.push(kbBadge(c.statusLabel || c.status, KB_SOURCE_TONE[c.status] || "warn"));
	}
	if (ownerOther) badges.push(kbBadge(`节点 ${owner}`, "muted"));

	const actions = [];
	if (enabled && c.runnable) {
		const sync = iconButton("refresh", "立即同步", async () => {
			sync.disabled = true;
			try {
				const result = await invoke("knowledge", { args: ["sync", c.id] });
				const note = (result.results || []).map((item) => `${item.id}: ${item.note}`).join("；");
				toast(note || "同步完成");
			} catch (error) {
				toast(`同步失败：${errorText(error)}`);
			} finally {
				sync.disabled = false;
			}
		});
		actions.push(sync);
	}
	if (!hasArchive) actions.push(el("span.card-hint", { text: "先设置归档文件夹" }));

	const children = [
		el(
			"div.kb-source",
			{},
			el(
				"div.kb-source-head",
				{},
				el("label.switch", {}, toggle, el("span.switch-track")),
				el(
					"div.kb-source-main",
					{},
					el(
						"div.kb-source-title",
						{},
						el("strong", { text: c.label }),
						...badges,
					),
					el("div.kb-source-hint", {
						text: kbSourceHint(c, enabled, ownerOther, owner) || "",
					}),
					last
						? el("div.kb-source-meta", {
								text: `上次 ${relativeTime(last.at) || "刚刚"}${last.ok ? "" : " · 失败"}${last.ok ? "" : last.note ? ` · ${last.note}` : ""}`,
							})
						: null,
				),
				el("div.kb-source-actions", {}, ...actions),
			),
		),
	];

	if (enabled) {
		const { details, body, collect } = kbSourceConfig(c, cfg, meta);
		if (c.status === "needs-config" || c.status === "needs-login") details.open = true;
		const saveButton = iconButton("save", c.id === "wechat" ? "保存黑名单" : "保存连接信息", () => void persist(false), "primary");
		const persist = async (silent) => {
			const payload = collect();
			if (payload.error) {
				if (!silent) toast(payload.error);
				return;
			}
			const bodyPayload = payload.secrets ? { ...payload.patch, secrets: payload.secrets } : payload.patch;
			await saveWith(saveButton, "已保存", () =>
				invoke("knowledge", {
					args: ["patch", "-"],
					stdin: JSON.stringify(bodyPayload),
				}),
			);
		};
		// 文本框离开连接信息区域时自动保存；控件本身仍保留保存按钮。
		body.addEventListener("focusout", (event) => {
			const target = event.target;
			if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
			const next = event.relatedTarget;
			if (next instanceof Node && body.contains(next)) return;
			void persist(true);
		});
		body.append(el("div.kb-form-foot", {}, saveButton));
		children.push(details);
	}
	return el("div.kb-source-card", {}, ...children);
}

async function renderKnowledge() {
	const data = await invoke("knowledge", { args: ["state"] });
	const status = data.status || {};
	const archive = data.archive || {};
	const root = archive.root || "";
	const collectors = Array.isArray(data.collectors) ? data.collectors : [];
	const cfg = data.collectorsConfig || {};
	const meta = data.collectorsMeta || {};
	const owners = data.sourceOwners || {};
	const node = data.node || "";
	const hasArchive = Boolean(root.trim());
	const embedding = status.embedding;
	const defaults = data.defaults?.embedding || {};
	const collector = data.collectorStatus || null;
	const lastSources = Array.isArray(collector?.lastSources) ? collector.lastSources : [];
	const lastBySource = new Map(lastSources.map((entry) => [entry.id, entry]));
	const totalChunks = Number(status.totalChunks) || 0;
	const vectorChunks = Number(status.vectorDocs) || 0;
	const coveredChunks = Math.min(vectorChunks, totalChunks);
	const coverage =
		status.mode === "hybrid" && totalChunks > 0 ? Math.round((coveredChunks / totalChunks) * 100) : null;
	const ocrPending = Number(collector?.lastQueues?.ocrPending);

	const archiveInput = el("input", { type: "text", value: root, placeholder: "例如 ~/Documents/ton-archive" });
	const persistRoot = async () => {
		const path = archiveInput.value.trim();
		if (!path) {
			toast("先填写归档文件夹。");
			return;
		}
		await saveWith(saveRoot, "归档文件夹已保存", () =>
			invoke("knowledge", { args: ["archive-root", path] }),
		);
		setTimeout(() => { if (current === "knowledge") void show("knowledge"); }, 800);
	};
	const saveRoot = iconButton("save", "保存归档文件夹", () => void persistRoot(), "primary");
	archiveInput.title = "修改后点击右侧保存；失焦不会保存，避免误改归档目录";
	const syncSaveState = () => {
		saveRoot.disabled = !archiveInput.value.trim() || archiveInput.value.trim() === root.trim();
	};
	archiveInput.addEventListener("input", syncSaveState);
	syncSaveState();
	const reindex = iconButton("pulse", "重建索引", async () => {
		reindex.disabled = true;
		try {
			await invoke("knowledge", { args: ["reindex"] });
			toast("索引重建完成");
		} catch (error) {
			toast(`重建失败：${errorText(error)}`);
		} finally {
			reindex.disabled = false;
		}
	});
	const archiveCard = el(
		"section.card",
		{},
		cardHead("book", "知识库"),
		el("div.card-hint", {
			text: `${node ? `本机 ${node} · ` : ""}${status.totalDocs ?? 0} 条文档 · ${status.mode ?? "fts"}${
				coverage === null ? "" : ` · 向量 ${coverage}%（${coveredChunks}/${totalChunks} 块）`
			}${Number.isFinite(ocrPending) ? ` · OCR 待处理 ${ocrPending}` : ""}`,
		}),
		coverage !== null && coverage < 95
			? el("div.kb-warn", {}, kbBadge("向量未补齐", "warn"), el("span", { text: "后台会按轮补；也可点右侧重建索引。" }))
			: null,
		el("div.kb-path-row", {}, archiveInput, saveRoot, reindex),
	);

	const sourceList = collectors.map((c) =>
		kbSourceCard(c, cfg, meta, owners[c.id], node, hasArchive, lastBySource.get(c.id)),
	);

	const extraRoots = (status.roots || []).filter((item) => !String(item.id).startsWith("archive-"));
	const rootsCard = el(
		"section.card",
		{},
		cardHead("note", "额外索引目录"),
		el("div.card-hint", { text: "不经过同步、直接索引的本地文件夹。" }),
		extraRoots.length === 0
			? el("div.card-hint", { text: "暂无额外目录。" })
			: el(
					"div.kb-root-list",
					{},
					...extraRoots.map((item) =>
						el(
							"div.kb-root",
							{},
							el("span.kb-root-name", { text: item.id }),
							el("span.kb-root-path", { text: `${item.path} · ${item.docs} 条` }),
							confirmIconButton("trash", "移除目录", async () => {
								try {
									await invoke("knowledge", { args: ["root-rm", item.id] });
									toast("已移除");
									await show("knowledge");
								} catch (error) {
									toast(`移除失败：${errorText(error)}`);
								}
							}),
						),
					),
				),
	);
	const rootPath = el("input", { type: "text", placeholder: "目录路径" });
	const rootId = el("input", { type: "text", placeholder: "可选 id" });
	const addRoot = iconButton("plus", "添加目录", async () => {
		const path = rootPath.value.trim();
		if (!path) {
			toast("先填写目录路径。");
			return;
		}
		addRoot.disabled = true;
		try {
			await invoke("knowledge", {
				args: ["root-add", path, ...(rootId.value.trim() ? ["--id", rootId.value.trim()] : [])],
			});
			toast("已添加目录");
			await show("knowledge");
		} catch (error) {
			toast(`添加失败：${errorText(error)}`);
		} finally {
			addRoot.disabled = false;
		}
	});
	rootsCard.append(el("div.kb-path-row.kb-root-add", {}, rootPath, rootId, addRoot));

	const embModel = el("input", {
		type: "text",
		value: embedding?.model || defaults.model || "text-embedding-3-small",
	});
	const embBase = el("input", {
		type: "url",
		value: embedding?.baseUrl || defaults.baseUrl || "",
	});
	const embEnv = el("input", {
		type: "text",
		value: embedding?.apiKeyEnv || defaults.apiKeyEnv || "OPENAI_API_KEY",
	});
	const embProvider = el("input", {
		type: "text",
		value: embedding?.provider || defaults.provider || "openai-compatible",
	});
	const embDims = el("input", {
		type: "number",
		value: embedding?.dimensions ?? "",
		placeholder: "留空按模型默认",
	});
	const saveEmb = iconButton("save", "保存 Embedding", () => void persistEmbedding(), "primary");
	const persistEmbedding = async () => {
		const dimensions = embDims.value.trim() ? Number(embDims.value) : undefined;
		if (dimensions !== undefined && (!Number.isFinite(dimensions) || dimensions <= 0)) {
			toast("维度需为正整数。");
			return;
		}
		await saveWith(saveEmb, "Embedding 已保存；重建索引后生效", () =>
			invoke("knowledge", {
				args: ["embedding", "-"],
				stdin: JSON.stringify({
					model: embModel.value.trim(),
					baseUrl: embBase.value.trim(),
					apiKeyEnv: embEnv.value.trim(),
					provider: embProvider.value.trim(),
					...(dimensions ? { dimensions } : {}),
				}),
			}),
		);
		setTimeout(() => { if (current === "knowledge") void show("knowledge"); }, 800);
	};
	const configButtons = [saveEmb];
	if (embedding) {
		const clearEmb = iconButton("trash", "关闭 Embedding", async () => {
			await saveWith(clearEmb, "已关闭 Embedding", () =>
				invoke("knowledge", { args: ["embedding", "-"], stdin: JSON.stringify({ clear: true }) }),
			);
			setTimeout(() => { if (current === "knowledge") void show("knowledge"); }, 800);
		}, "danger");
		configButtons.push(clearEmb);
	}
	const embeddingCard = el(
		"details.card.card-more",
		{},
		el("summary", { text: "语义搜索（Embedding，一般不用动）" }),
		el(
			"div.settings-grid",
			{},
			field("模型", null, embModel),
			field("API 地址", null, embBase),
			field("密钥环境变量名", null, embEnv),
			field("提供方", null, embProvider),
			field("维度", "留空按模型默认", embDims),
		),
		el("div.card-foot", {}, ...configButtons),
	);

	return [
		archiveCard,
		el("section.card", {}, cardHead("pulse", "内容来源"), el("div.kb-source-list", {}, ...sourceList)),
		rootsCard,
		embeddingCard,
	];
}

function readFileDataUrl(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result ?? ""));
		reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
		reader.readAsDataURL(file);
	});
}

function openAvatarLightbox(src, alt) {
	const overlay = el("div.avatar-lightbox", {
		onclick: () => overlay.remove(),
	});
	const image = el("img", { src, alt: alt ?? "" });
	image.addEventListener("click", (event) => event.stopPropagation());
	overlay.append(image);
	document.body.append(overlay);
	const onKey = (event) => {
		if (event.key === "Escape") {
			overlay.remove();
			window.removeEventListener("keydown", onKey);
		}
	};
	window.addEventListener("keydown", onKey);
}

/** Drag-to-position, wheel/slider zoom, crop exactly like the displayed badge. */
function openAvatarCropper(src, onSave) {
	const VIEW_W = 130;
	const VIEW_H = 162;
	const OUTPUT_SCALE = 4;
	return new Promise((resolve, reject) => {
		const image = new Image();
		let base = 1;
		let zoom = 1;
		let offsetX = 0;
		let offsetY = 0;
		let drag = null;
		const viewport = el("div.avatar-crop-view");
		const imageEl = el("img.avatar-crop-img");
		const slider = el("input.avatar-zoom", { type: "range", min: "1", max: "4", step: "0.01", value: "1" });
		const overlay = el(
			"div.avatar-crop-overlay",
			{},
			el(
				"div.avatar-crop-dialog",
				{},
				el("h3", { text: "调整头像" }),
				viewport,
				slider,
				el(
					"div.card-foot",
					{},
					el("button.small", {
						text: "取消",
						onclick: () => {
							overlay.remove();
							resolve(false);
						},
					}),
					el("button.small.primary", {
						text: "使用这张图",
						onclick: () => {
							const displayScale = base * zoom;
							const displayW = image.naturalWidth * displayScale;
							const displayH = image.naturalHeight * displayScale;
							const left = (VIEW_W - displayW) / 2 + offsetX;
							const top = (VIEW_H - displayH) / 2 + offsetY;
							const canvas = document.createElement("canvas");
							canvas.width = VIEW_W * OUTPUT_SCALE;
							canvas.height = VIEW_H * OUTPUT_SCALE;
							const ctx = canvas.getContext("2d");
							ctx.drawImage(
								image,
								-left / displayScale,
								-top / displayScale,
								VIEW_W / displayScale,
								VIEW_H / displayScale,
								0,
								0,
								canvas.width,
								canvas.height,
							);
							overlay.remove();
							onSave(canvas.toDataURL("image/png"));
							resolve(true);
						},
					}),
				),
			),
		);
		viewport.append(imageEl);
		overlay.addEventListener("click", (event) => {
			if (event.target === overlay) {
				overlay.remove();
				resolve(false);
			}
		});
		document.body.append(overlay);

		const clampOffsets = () => {
			const scale = base * zoom;
			const maxX = Math.max(0, (image.naturalWidth * scale - VIEW_W) / 2);
			const maxY = Math.max(0, (image.naturalHeight * scale - VIEW_H) / 2);
			offsetX = Math.min(maxX, Math.max(-maxX, offsetX));
			offsetY = Math.min(maxY, Math.max(-maxY, offsetY));
		};
		const render = () => {
			clampOffsets();
			const scale = base * zoom;
			const width = image.naturalWidth * scale;
			const height = image.naturalHeight * scale;
			imageEl.style.width = `${width}px`;
			imageEl.style.height = `${height}px`;
			imageEl.style.left = `${(VIEW_W - width) / 2 + offsetX}px`;
			imageEl.style.top = `${(VIEW_H - height) / 2 + offsetY}px`;
		};
		image.onload = () => {
			base = Math.max(VIEW_W / image.naturalWidth, VIEW_H / image.naturalHeight);
			imageEl.src = src;
			render();
		};
		image.onerror = () => {
			overlay.remove();
			reject(new Error("无法读取图片"));
		};
		image.src = src;

		viewport.addEventListener("pointerdown", (event) => {
			drag = { x: event.clientX, y: event.clientY, ox: offsetX, oy: offsetY };
			viewport.setPointerCapture(event.pointerId);
		});
		viewport.addEventListener("pointermove", (event) => {
			if (!drag) return;
			offsetX = drag.ox + event.clientX - drag.x;
			offsetY = drag.oy + event.clientY - drag.y;
			render();
		});
		const stopDrag = () => {
			drag = null;
		};
		viewport.addEventListener("pointerup", stopDrag);
		viewport.addEventListener("pointercancel", stopDrag);
		viewport.addEventListener(
			"wheel",
			(event) => {
				event.preventDefault();
				zoom = Math.min(4, Math.max(1, zoom * (event.deltaY < 0 ? 1.1 : 0.9)));
				slider.value = String(zoom);
				render();
			},
			{ passive: false },
		);
		slider.addEventListener("input", () => {
			zoom = Number(slider.value) || 1;
			render();
		});
	});
}

function assistantCardHead(onRename) {
	const head = cardHead("pulse", "");
	const title = head.querySelector("h3");
	const name = el("span.assistant-name", { text: assistantName(), title: "点击修改名字" });
	const edit = iconButton("pencil", "修改名字", () => {
		const input = el("input.assistant-name-input", { value: name.textContent ?? "", maxlength: "40" });
		name.replaceWith(input);
		input.focus();
		input.select();
		const previous = name.textContent ?? "";
		const finish = (save) => {
			if (!input.isConnected) return;
			if (save) {
				const next = setAssistantName(input.value);
				name.textContent = next;
				ton("settings", "set", `assistantName=${next}`).catch(() => {});
				if (next !== previous) onRename?.(previous, next);
			}
			input.replaceWith(name);
		};
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				finish(true);
			} else if (event.key === "Escape") {
				event.preventDefault();
				finish(false);
			}
		});
		input.addEventListener("blur", () => finish(true));
	});
	edit.classList.add("assistant-name-edit");
	title.append(document.createTextNode("特助:"), name, edit);
	head.classList.add("assistant-card-head");
	return head;
}

async function renderSettings() {
	// Doctor probes every MCP source and can take up to a minute; never block the page on it.
	const doctorPromise = ton("doctor").catch(() => null);
	const [loaded, identity, profileStatus, agentInfo, mcp, mcpInfo, mcpClients, autostartOn, usageStats, modelInfo] =
		await Promise.all([
			ton("settings"),
			ton("identity", "show").catch(() => null),
			ton("profile", "status").catch(() => null),
			ton("agents", "--json").catch(() => null),
			invoke("mcp_config").catch(() => null),
			invoke("mcp_info", { args: ["info"] }).catch(() => null),
			invoke("mcp_clients").catch(() => null),
			invoke("autostart_state").catch(() => false),
			ton("usage", "--days", "30").catch(() => null),
			ton("models").catch(() => null),
		]);
	const settings = loaded.settings ?? {};
	if (settings.assistantName) setAssistantName(settings.assistantName);

	const identityArea = el("textarea", { spellcheck: "false" });
	identityArea.value = identity?.text ?? "";
	const identitySave = iconButton(
		"save",
		"保存身份设定",
		(event) => void save(event.currentTarget, "身份设定已保存", "identity", "set", "--text", identityArea.value),
		"primary",
	);
	const identityPanel = el("div.assistant-identity", {}, identityArea, identitySave);

	const profileDaily = el("input", { type: "checkbox" });
	profileDaily.checked = settings.profile?.enabled === true;
	profileDaily.title = "每天自动做一次增量分析";
	profileDaily.addEventListener("change", () =>
		void save(null, "每日分析已更新", "settings", "set", `profile.enabled=${profileDaily.checked}`),
	);
	const profileHour = el("input", {
		type: "number",
		min: "0",
		max: "23",
		value: String(settings.profile?.dailyHour ?? 4),
	});
	profileHour.title = "每天几点开始分析（0–23 点）";
	profileHour.addEventListener("change", () =>
		void save(null, "分析时间已更新", "settings", "set", `profile.dailyHour=${Number(profileHour.value) || 4}`),
	);
	const reviewOn = el("input", { type: "checkbox" });
	reviewOn.checked = settings.review?.enabled === true;
	reviewOn.title = "每天让 Ton 逐条复查现有待办，关闭已完成或已经不需要处理的事项";
	const reviewHour = el("input", {
		type: "number",
		min: "0",
		max: "23",
		value: String(settings.review?.hour ?? 9),
	});
	reviewHour.title = "每天几点开始复盘（0–23 点）";
	const persistReview = () =>
		void save(
			null,
			"复盘设置已更新",
			"settings",
			"set",
			`review.enabled=${reviewOn.checked}`,
			`review.hour=${Math.min(23, Math.max(0, Number(reviewHour.value) || 9))}`,
		);
	reviewOn.addEventListener("change", persistReview);
	reviewHour.addEventListener("change", persistReview);
	let profilePoll = 0;
	let profileStartedAt = 0;
	const setProfileState = (status) => {
		const running = Boolean(status?.running);
		profileIncremental.disabled = running;
		profileFull.disabled = running;
		if (running) {
			profileIncremental.title = "分析中…";
			profileFull.title = "分析中…";
			return;
		}
		const last = status?.last_success_at
			? `上次 ${shortTime(status.last_success_at)} · v${status?.revision ?? 0} · ${status?.items ?? 0} 条`
			: "还没有分析过";
		profileIncremental.title = `增量分析 · ${last}${status?.last_error ? ` · 上次失败：${status.last_error}` : ""}`;
		profileFull.title = "全量分析：重新扫描全部会话与知识";
		if (status) profileDaily.checked = Boolean(status.enabled);
	};
	const triggerProfile = (mode, button) => {
		button.disabled = true;
		ton("profile", "analyze", "--detach", ...(mode === "full" ? ["--full"] : []))
			.then(() => {
				toast(mode === "full" ? "已开始全量分析" : "已开始增量分析");
				profileStartedAt = Date.now();
				setProfileState({ running: true });
				pollProfile();
			})
			.catch((error) => {
				toast(`启动失败：${errorText(error)}`);
				button.disabled = false;
			});
	};
	const profileIncremental = iconButton(
		"refresh",
		"增量分析",
		() => triggerProfile("incremental", profileIncremental),
		"small.primary",
	);
	const profileFull = iconButton("sparkles", "全量分析：重新扫描全部会话与知识", () => {
		if (!profileFull.classList.contains("armed")) {
			profileFull.classList.add("armed");
			profileFull.title = "再点一次确认全量分析";
			clearTimeout(fullTimer);
			fullTimer = setTimeout(() => {
				profileFull.classList.remove("armed");
				profileFull.title = "全量分析：重新扫描全部会话与知识";
			}, 3000);
			return;
		}
		clearTimeout(fullTimer);
		profileFull.classList.remove("armed");
		triggerProfile("full", profileFull);
	});
	let fullTimer = 0;
	const pollProfile = () => {
		clearTimeout(profilePoll);
		profilePoll = setTimeout(async () => {
			if (!profileIncremental.isConnected || Date.now() - profileStartedAt > 10 * 60_000) return;
			const status = await ton("profile", "status").catch(() => null);
			if (!profileIncremental.isConnected) return;
			setProfileState(status);
			if (status?.running) pollProfile();
		}, 3000);
	};
	setProfileState(profileStatus);

	const sourceList = el("div", {});
	const renderSources = (checks, failed) => {
		if (checks.length === 0 && failed.length === 0) {
			sourceList.replaceChildren(el("div.card-hint", { text: "没有启用数据源" }));
			return;
		}
		const zentaoBase = checks.find((entry) => entry.kind === "zentao")?.url;
		sourceList.replaceChildren(
			el("dl.source-list", {}, ...sourceRows(checks, failed)),
			...(zentaoBase ? [el("div.source-note", { text: `禅道链接：${zentaoBase}（从 MCP 配置自动识别）` })] : []),
		);
	};
	sourceList.replaceChildren(el("div.card-hint", { text: "检测数据源…" }));
	void doctorPromise.then((doctor) => renderSources(doctor?.sources?.checks ?? [], doctor?.sources?.failed ?? []));
	const checkButton = iconButton("refresh", "契约自检", async (event) => {
		const button = event.currentTarget;
		button.disabled = true;
		button.replaceChildren(icon("pulse", 14));
		button.title = "检测中…";
		try {
			const result = await ton("contract", "check");
			renderSources(result.servers ?? [], result.failed ?? []);
			const failed = (result.servers ?? []).filter((entry) => !entry.ok && !entry.skipped).length + (result.failed ?? []).length;
			toast(result.ok ? "契约自检通过" : `契约自检：${failed} 项失败`);
		} catch (error) {
			toast(`自检失败：${errorText(error)}`);
		} finally {
			button.disabled = false;
			button.replaceChildren(icon("refresh", 14));
			button.title = "契约自检";
		}
	}, "primary");
	const schemaPre = el("pre", { text: "展开后读取…" });
	let schemaLoaded = false;
	const schemaDetails = el(
		"details.card-more",
		{},
		el("summary", { text: "契约字段与 JSON Schema（v1）" }),
		schemaPre,
	);
	schemaDetails.addEventListener("toggle", () => {
		if (!schemaDetails.open || schemaLoaded) return;
		schemaLoaded = true;
		ton("contract", "--schema", "items")
			.then((result) => {
				const schemas = Object.entries(result).filter(([name]) => name.endsWith(".json"));
				schemaPre.textContent = schemas.map(([name, schema]) => `${name}\n${JSON.stringify(schema, null, 2)}`).join("\n\n");
			})
			.catch((error) => {
				schemaLoaded = false;
				schemaPre.textContent = `读取失败：${errorText(error)}`;
			});
	});
	const assistantOn = el("input", { type: "checkbox" });
	assistantOn.checked = settings.enabled !== false;
	const assistantTick = el("input", { type: "number", min: "5", max: "240" });
	assistantTick.value = String(settings.tickMinutes ?? 15);
	let assistantTimer;
	const persistAssistant = () => {
		const minutes = Math.min(240, Math.max(5, Number(assistantTick.value) || 15));
		void save(
			null,
			"Shui 设置已保存",
			"settings",
			"set",
			`enabled=${assistantOn.checked}`,
			`tickMinutes=${minutes}`,
		);
	};
	const queueAssistant = () => {
		clearTimeout(assistantTimer);
		assistantTimer = setTimeout(persistAssistant, 150);
	};
	assistantOn.addEventListener("change", queueAssistant);
	assistantTick.addEventListener("change", queueAssistant);
	const agentSelect = el("select", { title: "自主工作使用哪个 Agent" });
	agentSelect.append(el("option", { value: "auto" }, "自动（按优先级）"));
	const detectedAgents = agentInfo?.agents ?? [];
	for (const agent of detectedAgents) {
		const option = el("option", { value: agent.id }, `${agent.label}${agent.available ? "" : "（未安装）"}`);
		option.disabled = !agent.available;
		agentSelect.append(option);
	}
	const selectedAgent = settings.codingAgent ?? "auto";
	if (![...agentSelect.options].some((option) => option.value === selectedAgent)) {
		agentSelect.append(el("option", { value: selectedAgent }, selectedAgent));
	}
	agentSelect.value = selectedAgent;
	agentSelect.title = agentInfo?.resolved
		? `当前实际使用：${agentInfo.resolved.label}${agentInfo.resolved.available ? "" : "（不可用）"}`
		: "自主工作使用哪个 Agent";
	agentSelect.addEventListener("change", () =>
		void save(null, "工作 Agent 已更新", "settings", "set", `codingAgent=${agentSelect.value}`),
	);
	const assistantRow = (label, control) =>
		el("div.assistant-row", {}, el("span.assistant-row-label", { text: label }), control);
	const defaultBadge = "assistant-portrait.png";
	const badgeImg = el("img.assistant-badge", {
		src: assistantAvatarSrc(defaultBadge),
		alt: `特助 ${assistantName()}`,
		title: "点击查看大图",
	});
	const avatarInput = el("input", { type: "file", accept: "image/*", hidden: true });
	const avatarRefresh = iconButton("refresh", "更新形象", async (event) => {
		const button = event.currentTarget;
		button.disabled = true;
		button.title = "正在更新形象…";
		try {
			await ton("portrait", "refresh");
			const portrait = await ton("portrait", "data");
			if (portrait?.data) {
				setGeneratedPortrait(portrait.data, portrait.overview_data);
				badgeImg.src = portrait.data;
			}
			toast("形象已更新");
		} catch (error) {
			toast(`更新形象失败：${errorText(error)}`);
		} finally {
			button.disabled = false;
			button.title = "更新形象";
		}
	});
	const avatarEdit = iconButton("pencil", "更换头像", () => avatarInput.click());
	const avatarReset = iconButton("undo", "恢复默认头像", () => {
		resetAssistantAvatar();
		badgeImg.src = defaultBadge;
		avatarReset.hidden = true;
		void invoke("portrait_reset_base").catch(() => {});
		toast("已恢复默认头像");
	});
	avatarReset.hidden = badgeImg.getAttribute("src") === defaultBadge;
	const avatarActions = el("div.assistant-avatar-actions", {}, avatarRefresh, avatarEdit, avatarReset);
	const badgeWrap = el("div.assistant-badge-wrap", {}, badgeImg, avatarActions, avatarInput);
	badgeImg.addEventListener("click", () => openAvatarLightbox(badgeImg.src, badgeImg.alt));
	avatarInput.addEventListener("change", async () => {
		const file = avatarInput.files?.[0];
		avatarInput.value = "";
		if (!file) return;
		try {
			const source = await readFileDataUrl(file);
			await openAvatarCropper(source, (dataUrl) => {
				setAssistantAvatar(dataUrl);
				badgeImg.src = dataUrl;
				avatarReset.hidden = false;
				void invoke("portrait_set_base", { dataUrl }).catch(() => {});
				toast("头像已更新");
			});
		} catch (error) {
			toast(`更换头像失败：${errorText(error)}`);
		}
	});
	const renameIdentity = (previous, next) => {
		if (!identityArea.value.includes(previous)) return;
		const updated = identityArea.value.split(previous).join(next);
		identityArea.value = updated;
		ton("identity", "set", "--text", updated).catch(() => {});
	};
	const assistantCard = el(
		"section.card.card-wide",
		{},
		assistantCardHead(renameIdentity),
		el(
			"div.assistant-panel",
			{},
			badgeWrap,
			el(
				"div.assistant-settings",
				{},
				assistantRow("上班", el("label.switch", {}, assistantOn, el("span.switch-track"))),
				assistantRow("汇报频率（分钟）", assistantTick),
				assistantRow("工作 Agent", agentSelect),
				el("div.assistant-divider"),
				assistantRow("自动画像", el("label.switch", {}, profileDaily, el("span.switch-track"))),
				assistantRow(
					"分析时间",
					el(
						"div.assistant-inline-control",
						{},
						profileHour,
						el("span", { text: "点" }),
						el("div.assistant-icon-row", {}, profileIncremental, profileFull),
					),
				),
				el("div.assistant-divider"),
				assistantRow(
					"每日复盘",
					el(
						"div.assistant-inline-control",
						{},
						el("label.switch", {}, reviewOn, el("span.switch-track")),
						reviewHour,
						el("span", { text: "点" }),
					),
				),
			),
			identityPanel,
		),
	);
	const away = settings.awayNotify ?? {};
	const awayOn = el("input", { type: "checkbox" });
	awayOn.checked = away.enabled === true;
	const awaySwitch = el("label.switch", {}, awayOn, el("span.switch-track"));
	const awayCommand = el("input", {
		type: "text",
		spellcheck: "false",
		placeholder: "例如：openclaw message send ... --message \"$TON_TEXT\"",
	});
	awayCommand.value = away.command ?? "";
	const awayUrgency = el(
		"select",
		{},
		...["P0", "P1", "P2"].map((level) => el("option", { value: level }, level)),
	);
	awayUrgency.value = away.minUrgency ?? "P1";
	const persistAway = (button) =>
		save(
			button,
			"已保存",
			"settings",
			"set",
			`awayNotify.enabled=${awayOn.checked}`,
			`awayNotify.command=${awayCommand.value}`,
			`awayNotify.minUrgency=${awayUrgency.value}`,
		);
	const awaySave = iconButton("save", "保存", (event) => void persistAway(event.currentTarget), "primary");
	awayOn.addEventListener("change", () => void persistAway(null));
	awayUrgency.addEventListener("change", () => void persistAway(null));
	awayCommand.addEventListener("blur", () => void persistAway(awaySave));
	const awayCard = el(
		"section.card.card-wide",
		{},
		cardHead("moon", "离机通知"),
		el("div.card-hint", {
			text: "锁屏或离开电脑时，把提醒交给命令发到手机。命令经 sh -lc 执行，正文在 TON_TEXT，JSON 在 stdin。",
		}),
		el(
			"div.settings-grid.away-grid",
			{},
			field("启用", null, el("span.switch-row", {}, awaySwitch)),
			field("最低级别", null, awayUrgency),
			field("命令", null, awayCommand),
		),
		el(
			"div.card-foot",
			{},
			awaySave,
			iconButton("message", "测试气泡", async (event) => {
				event.currentTarget.disabled = true;
				try {
					await invoke("notify_test");
					toast("已发送测试提醒，可在待办里删除");
				} catch (error) {
					toast(`失败：${errorText(error)}`);
				} finally {
					event.currentTarget.disabled = false;
				}
			}),
			iconButton("moon", "测试离机", async (event) => {
				event.currentTarget.disabled = true;
				try {
					const result = await invoke("away_test");
					toast(
						!result.configured
							? "离机通知未启用或命令为空"
							: result.sent
								? "离机通知命令已执行"
								: "未发送（检查开关、最低级别和命令）",
					);
				} catch (error) {
					toast(`失败：${errorText(error)}`);
				} finally {
					event.currentTarget.disabled = false;
				}
			}),
		),
	);
	const autostartBox = el("input", { type: "checkbox" });
	autostartBox.checked = autostartOn === true;
	const autostartSwitch = el("label.switch", {}, autostartBox, el("span.switch-track"));
	autostartBox.addEventListener("change", async (event) => {
		const box = event.currentTarget;
		box.disabled = true;
		try {
			const enabled = await invoke("set_autostart", { enabled: box.checked });
			box.checked = enabled === true;
			toast(enabled ? "已开启开机自启" : "已关闭开机自启");
		} catch (error) {
			box.checked = !box.checked;
			toast(`失败：${errorText(error)}`);
		} finally {
			box.disabled = false;
		}
	});
	const desktopCard = el(
		"section.card.card-wide",
		{},
		cardHead("power", "Ton Desk"),
		el(
			"div.settings-inline",
			{},
			el("span.field-label", { text: "开机自启" }),
			autostartSwitch,
			el("span.field-hint", { text: "登录后自动在托盘运行；关闭则只在你手动打开时运行。" }),
		),
	);
	const contractCard = el(
		"section.card.card-wide",
		{},
		cardHead("book", "数据源与契约"),
		el(
			"details.card-more",
			{},
			el("summary", { text: "状态与契约" }),
			el("div.card-hint", {
				text: "自动检测已启用的 MCP；实现契约的标为「契约源」，禅道走内置适配器，知识库是内置源。",
			}),
			sourceList,
			schemaDetails,
			el("div.card-foot", {}, checkButton),
		),
	);
	const quoteArg = (value) => (/[\s"]/u.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value);
	const mcpCommand = [mcp?.command ?? "ton", ...(mcp?.args ?? ["mcp", "serve"])].map(quoteArg).join(" ");
	const mcpJson = JSON.stringify(
		{ mcpServers: { ton: { command: mcp?.command ?? "ton", args: mcp?.args ?? ["mcp", "serve"] } } },
		null,
		2,
	);
	const mcpConfigs = {
		"通用 stdio": mcpCommand,
		"Claude Code": `claude mcp add ton -- ${mcpCommand}`,
		"Cursor / Claude Desktop": mcpJson,
		Codex: `[mcp_servers.ton]\ncommand = ${JSON.stringify(mcp?.command ?? "ton")}\nargs = ${JSON.stringify(mcp?.args ?? ["mcp", "serve"])}`,
	};
	const mcpTest = iconButton("pulse", "测试连接", async (event) => {
		event.currentTarget.disabled = true;
		try {
			const result = await invoke("mcp_info", { args: ["ping"] });
			if (result.ok === false) throw new Error(result.error || "握手失败");
			toast(`MCP 握手成功：${result.toolCount} 个工具`);
		} catch (error) {
			toast(`MCP 握手失败：${errorText(error)}`);
		} finally {
			event.currentTarget.disabled = false;
		}
	});
	const clientRows = (mcpClients?.clients ?? [])
		.filter((client) => client.present)
		.map((client) =>
			el(
				"div.mcp-client",
				{ title: client.path },
				el(`span.health-dot.${client.configured ? "ok" : "warn"}`),
				el("span.mcp-client-name", { text: client.name }),
				el("span.mcp-client-state", { text: client.configured ? "已接入" : "未接入" }),
			),
		);
	const mcpTools = mcpInfo?.tools ?? [];
	const code = el("pre");
	const selector = el("select", {
		onchange: () => {
			code.textContent = mcpConfigs[selector.value] ?? "";
		},
	});
	for (const label of Object.keys(mcpConfigs)) selector.append(el("option", { value: label }, label));
	selector.value = "通用 stdio";
	code.textContent = mcpConfigs["通用 stdio"];
	const configDetails = el(
		"details.card-more.mcp-config",
		{},
		el("summary", { text: "接入配置" }),
		selector,
		el("div.mcp-code", {}, code, copyIconButton(() => code.textContent)),
	);
	const mcpCard = el(
		"section.card.card-wide",
		{},
		cardHead("book", "MCP 接入"),
		el(
			"div.mcp-status",
			{},
			el("span", {
				text: mcpInfo
					? `ton ${mcpInfo.version} · ${mcpTools.length} 个工具`
					: "工具信息读取失败",
				title: mcpInfo?.protocols?.join(", ") ?? "",
			}),
			mcpTest,
		),
		clientRows.length > 0
			? el("div.mcp-clients", {}, ...clientRows)
			: el("div.card-hint", { text: "未检测到已安装的 MCP 客户端" }),
		mcp ? null : el("div.card-hint", { text: "未找到 ton 可执行文件，请把命令换成完整路径。" }),
		configDetails,
		mcpTools.length
			? el(
					"details.card-more",
					{},
					el("summary", { text: `工具清单（${mcpTools.length}）` }),
					el("div.card-hint", { text: "微信归档（只读）· 知识库检索 · 记忆/任务（读写）· Shui 待办" }),
					el(
						"div.mcp-tools",
						{},
						...mcpTools.map((tool) =>
							el(
								"div.mcp-tool",
								{},
								el("code", { text: tool.name }),
								el("span", { text: tool.description }),
							),
						),
					),
				)
			: null,
	);
	const costLimitInput = el("input.cost-limit-input", {
		type: "number",
		min: "0",
		step: "0.01",
		inputmode: "decimal",
		value: String(Number(settings.dailyCostLimit) || 0),
		title: "0 = 不限",
		"aria-label": "每日成本上限（美元，0 = 不限）",
	});
	let costSaveTimer;
	let costSaving = false;
	const persistCostLimit = async () => {
		if (costSaving) {
			costSaveTimer = setTimeout(() => void persistCostLimit(), 300);
			return;
		}
		const raw = costLimitInput.value.trim();
		const cost = raw === "" ? 0 : Number(raw);
		if (!Number.isFinite(cost) || cost < 0) {
			toast("成本上限必须是非负数");
			return;
		}
		costSaving = true;
		try {
			await ton("settings", "set", `dailyCostLimit=${cost}`);
			costLimitInput.classList.remove("failed");
			costLimitInput.classList.add("saved");
			setTimeout(() => costLimitInput.classList.remove("saved"), 1200);
		} catch (error) {
			costLimitInput.classList.add("failed");
			toast(`保存失败：${errorText(error)}`);
		} finally {
			costSaving = false;
		}
	};
	const queueCostLimit = () => {
		clearTimeout(costSaveTimer);
		costSaveTimer = setTimeout(() => void persistCostLimit(), 400);
	};
	costLimitInput.addEventListener("input", queueCostLimit);
	costLimitInput.addEventListener("change", () => {
		clearTimeout(costSaveTimer);
		void persistCostLimit();
	});
	const textCatalog = Object.entries(modelInfo?.models?.textModels ?? {}).map(([id, entry]) => ({ id, ...entry }));
	const imageCatalog = Object.entries(modelInfo?.models?.imageModels ?? {}).map(([id, entry]) => ({ id, ...entry }));
	if (textCatalog.length === 0) {
		textCatalog.push(
			{ id: "deepseek-flash", label: "DeepSeek Flash", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash", runtime: "ton", apiKey: "auth:deepseek" },
			{ id: "qwen", label: "Qwen（本地）", baseUrl: "", model: "text-proofread", runtime: "openai", apiKey: "file:~/.config/ton/qwen-key" },
		);
	}
	if (imageCatalog.length === 0) {
		imageCatalog.push(
			{
				id: "agnes-image-2.1-flash",
				label: "Agnes 生图",
				provider: "agnes",
				baseUrl: "https://apihub.agnes-ai.com/v1",
				apiKey: "file:~/.config/ton/agnes-key",
			},
			{
				id: "agnes-image-2.0-flash",
				label: "Agnes 编图",
				provider: "agnes",
				baseUrl: "https://apihub.agnes-ai.com/v1",
				apiKey: "file:~/.config/ton/agnes-key",
			},
		);
	}
	const modelChoices = (value, entries) =>
		el(
			"select",
			{},
			...entries.map((entry) =>
				el("option", { value: entry.id, text: entry.label, selected: entry.id === value }),
			),
		);
	const triageModel = modelChoices(modelInfo?.models?.triage ?? "deepseek-flash", textCatalog);
	const judgeModel = modelChoices(modelInfo?.models?.judge ?? "qwen", textCatalog);
	const imageGenModel = modelChoices(modelInfo?.models?.imageGen ?? "agnes-image-2.1-flash", imageCatalog);
	const imageEditModel = modelChoices(modelInfo?.models?.imageEdit ?? "agnes-image-2.0-flash", imageCatalog);
	const saveModel = (key, value) => void save(null, "模型设置已保存", "models", "set", `${key}=${value}`);
	triageModel.addEventListener("change", () => saveModel("triage", triageModel.value));
	judgeModel.addEventListener("change", () => saveModel("judge", judgeModel.value));
	imageGenModel.addEventListener("change", () => saveModel("imageGen", imageGenModel.value.trim()));
	imageEditModel.addEventListener("change", () => saveModel("imageEdit", imageEditModel.value.trim()));
	const modelListBody = el("div.model-list-body");
	const modelRow = (entry, kind) => {
		const label = el("input", { type: "text", value: entry.label ?? "" });
		const id = el("input", { type: "text", value: entry.id ?? "" });
		const baseUrl = el("input", { type: "text", value: entry.baseUrl ?? "", placeholder: "https://…" });
		const model = el("input", { type: "text", value: entry.model ?? "" });
		const key = el("input", { type: "text", value: entry.apiKey ? "*****" : "", placeholder: "Key" });
		let keyDirty = false;
		key.addEventListener("focus", () => {
			if (!keyDirty) key.value = "";
		});
		key.addEventListener("input", () => {
			keyDirty = true;
		});
		key.addEventListener("blur", () => {
			if (!keyDirty) key.value = entry.apiKey ? "*****" : "";
		});
		const runtime = el(
			"select",
			{},
			el("option", { value: "openai", text: "OpenAI 兼容", selected: entry.runtime !== "ton" }),
			el("option", { value: "ton", text: "Ton Agent", selected: entry.runtime === "ton" }),
		);
		const bind = () => {
			entry.id = id.value.trim();
			entry.label = label.value.trim();
			entry.baseUrl = baseUrl.value.trim();
			if (kind === "text") {
				entry.model = model.value.trim();
				entry.runtime = runtime.value === "ton" ? "ton" : "openai";
			}
			if (keyDirty && key.value.trim()) entry.apiKey = key.value.trim();
		};
		for (const input of [label, id, baseUrl, model, key, runtime]) {
			input.addEventListener("input", bind);
			input.addEventListener("change", bind);
		}
		const remove = iconButton("trash", "删除", () => {
			const list = kind === "text" ? textCatalog : imageCatalog;
			const index = list.indexOf(entry);
			if (index >= 0) list.splice(index, 1);
			renderModelList();
		});
		const summary = el(
			"summary",
			{},
			el("span", { text: entry.label || entry.id || "未命名" }),
			el("span.model-id", { text: entry.id || "" }),
		);
		const fields =
			kind === "text"
				? [
						field("名称", null, label),
						field("ID", null, id),
						field("接口", null, baseUrl),
						field("模型", null, model),
						field("Key", null, key),
						field("接入", null, runtime),
					]
				: [field("名称", null, label), field("模型 ID", null, id), field("接口", null, baseUrl), field("Key", null, key)];
		return el("details.model-item", {}, summary, el("div.settings-grid", {}, ...fields, remove));
	};
	const renderModelList = () => {
		const addText = iconButton("plus", "添加文本模型", () => {
			textCatalog.push({ id: `text-${Date.now()}`, label: "新文本模型", baseUrl: "", model: "", runtime: "openai", apiKey: "" });
			renderModelList();
		});
		const addImage = iconButton("plus", "添加图片模型", () => {
			imageCatalog.push({
				id: `image-${Date.now()}`,
				label: "新图片模型",
				provider: "agnes",
				baseUrl: "https://apihub.agnes-ai.com/v1",
				apiKey: "",
			});
			renderModelList();
		});
		const saveCatalog = iconButton(
			"save",
			"保存模型列表",
			async (event) => {
				const button = event.currentTarget;
				button.disabled = true;
				try {
					const textModels = Object.fromEntries(
						textCatalog.filter((entry) => entry.id && entry.label).map(({ id, ...entry }) => [id, entry]),
					);
					const imageModels = Object.fromEntries(
						imageCatalog.filter((entry) => entry.id && entry.label).map(({ id, ...entry }) => [id, entry]),
					);
					const models = {
						...(modelInfo?.models ?? {}),
						triage: textModels[modelInfo?.models?.triage] ? modelInfo.models.triage : Object.keys(textModels)[0],
						judge: textModels[modelInfo?.models?.judge] ? modelInfo.models.judge : Object.keys(textModels)[0],
						imageGen: imageModels[modelInfo?.models?.imageGen] ? modelInfo.models.imageGen : Object.keys(imageModels)[0],
						imageEdit: imageModels[modelInfo?.models?.imageEdit] ? modelInfo.models.imageEdit : Object.keys(imageModels)[0],
						textModels,
						imageModels,
					};
					await ton("models", "set-json", JSON.stringify(models));
					toast("模型列表已保存");
					await show("settings");
				} catch (error) {
					toast(`保存模型列表失败：${errorText(error)}`);
				} finally {
					button.disabled = false;
				}
			},
			"primary",
		);
		modelListBody.replaceChildren(
			el("div.model-list-head", {}, el("span.field-label", { text: "文本模型" }), addText),
			...textCatalog.map((entry) => modelRow(entry, "text")),
			el("div.model-list-head", {}, el("span.field-label", { text: "图片模型" }), addImage),
			...imageCatalog.map((entry) => modelRow(entry, "image")),
			el("div.model-list-actions", {}, saveCatalog),
		);
	};
	renderModelList();
	const modelList = el(
		"details.card-more.model-list",
		{},
		el("summary", { text: "模型列表" }),
		modelListBody,
	);

	const modelCard = el(
		"section.card.card-wide",
		{},
		cardHead("sliders", "模型"),
		el(
			"div.settings-grid",
			{},
			field("助理模型", null, triageModel),
			field("微信判官", null, judgeModel),
			field("生图模型", null, imageGenModel),
			field("编图模型", null, imageEditModel),
		),
		modelList,
	);
	const usageLimitCard = el(
		"section.card.card-wide",
		{},
		cardHead("chart", "每日上限"),
		el(
			"div.settings-inline",
			{},
			el("span.field-label", { text: "每日花费上限" }),
			el(
				"span.cost-limit-inline",
				{ title: "0 = 不限" },
				el("span.cost-limit-unit", { text: "$" }),
				costLimitInput,
			),
			el("span.field-hint", { text: "所有模型 + 外部 Agent；0 = 不限。" }),
		),
	);
	const settingsErrors =
		(loaded.errors ?? []).length > 0 ? el("pre", { text: (loaded.errors ?? []).join("\n") }) : null;
	return [
		settingsErrors,
		el(
			"div.cards.settings",
			{},
			assistantCard,
			modelCard,
			usageLimitCard,
			awayCard,
			desktopCard,
			contractCard,
			mcpCard,
		),
	].filter(Boolean);
}

/**
 * Every tab in one place: `hidden` ones are reachable from the overview (history/logs), `live`
 * ones re-render on focus and assistant-state events.
 */
/** Collector daemon: start/stop/restart and the tail of its log. */
async function renderCollector() {
	const [state, collector, fleetStatus] = await Promise.all([
		invoke("daemon_state"),
		invoke("collector", { args: ["status"] }).catch(() => null),
		invoke("fleet", { args: ["status"] }).catch(() => null),
	]);
	const running = Boolean(state.running);
	const statusText = running ? "运行中" : state.enabled ? "等待启动…" : "已停止";
	const actions = running
		? [
				iconButton("power", "停止", async () => {
					await invoke("daemon_stop");
					await show("collector");
				}, "small danger"),
				iconButton("refresh", "重启", async () => {
					await invoke("daemon_restart");
					await show("collector");
				}),
			]
		: [
				iconButton("play", "启动", async () => {
					await invoke("daemon_start");
					await show("collector");
				}, "small primary"),
			];
	const lastRun = collector?.lastRunAt ? `上次 ${relativeTime(collector.lastRunAt)}` : "还没有完成过一轮";
	const duration = typeof collector?.lastDurationMs === "number" ? ` · 耗时 ${(collector.lastDurationMs / 1000).toFixed(1)}s` : "";
	const nextRun = collector?.nextRunAt ? ` · 下次 ${shortTime(collector.nextRunAt)}` : "";
	const queues = collector?.queues;
	const queueBits = [];
	if (queues?.ocr) queueBits.push(`OCR ${queues.ocr}`);
	if (queues?.judge) queueBits.push(`判官 ${queues.judge}`);
	if (queues?.media) queueBits.push(`媒体 ${queues.media}`);
	const intervalInput = el("input", {
		type: "number",
		min: "30",
		max: "86400",
		step: "30",
		value: String(collector?.config?.intervalSeconds ?? 600),
	});
	const saveInterval = iconButton(
		"save",
		"保存轮询间隔",
		async () => {
			const seconds = Math.max(30, Math.min(86400, Math.round(Number(intervalInput.value) || 600)));
			intervalInput.value = String(seconds);
			await saveWith(saveInterval, "轮询间隔已保存，下一轮生效", () =>
				invoke("collector", { args: ["interval", String(seconds)] }),
			);
		},
		"primary",
	);
	const intervalRow = el(
		"div.collector-interval",
		{},
		el("span", { text: "轮询间隔" }),
		intervalInput,
		el("span", { text: "秒" }),
		saveInterval,
	);
	const proxyInput = el("input", {
		type: "text",
		spellcheck: "false",
		value: collector?.config?.proxy ?? "",
		placeholder: "例如 http://127.0.0.1:7890（留空直连）",
	});
	const saveProxy = iconButton("save", "保存代理", () => void persistProxy(), "primary");
	const persistProxy = async () => {
		await saveWith(saveProxy, "代理已保存", () =>
			invoke("collector", { args: ["proxy", proxyInput.value.trim() || "clear"] }),
		);
	};
	proxyInput.addEventListener("blur", () => void persistProxy());
	const proxyDetails = el(
		"details.card-more",
		{},
		el("summary", { text: "外网代理（Gmail / GitHub）" }),
		el("div.kb-path-row", {}, proxyInput, saveProxy),
	);
	const statusCard = el(
		"section.card",
		{},
		el(
			"div.collector-head",
			{},
			cardHead("pulse", "采集服务"),
			el("div.collector-head-actions", {}, ...actions),
		),
		el(
			"div.collector-status-line",
			{},
			el(`span.dot${collector?.lastOk === false ? ".bad" : running ? ".running" : ".off"}`),
			el("strong", { text: statusText }),
			running ? el("span.collector-pid", { text: `pid ${state.pid ?? "-"}` }) : null,
		),
		el(
			"div.collector-metrics",
			{},
			el("span.metric", { text: lastRun + duration }),
			nextRun ? el("span.metric", { text: nextRun.replace(/^ · /, "") }) : null,
			...queueBits.map((text) => el("span.metric.warn", { text })),
		),
		intervalRow,
		state.lastError
			? el("div.collector-error", { text: String(state.lastError), title: String(state.lastError) })
			: null,
		proxyDetails,
	);
	const paused = new Set(collector?.config?.pausedSources ?? []);
	const healthItems = (collector?.lastSources ?? []).slice();
	for (const source of paused) {
		if (!healthItems.some((item) => item.id === source)) {
			healthItems.push({ id: source, kind: "source", ok: true, note: "已暂停（本机）", at: null });
		}
	}
	const collectorRows = healthItems.length
		? healthItems.map((item) =>
				el(
					"div.collector-row",
					{ "data-ok": item.ok ? "1" : "0" },
					el(`span.health-dot.${item.ok ? "ok" : "bad"}`),
					el("span.collector-id", { text: item.id }),
					el("span.collector-note", { text: item.note, title: item.note }),
					item.kind === "source"
						? iconButton(
								paused.has(item.id) ? "play" : "power",
								paused.has(item.id) ? "恢复" : "暂停",
								async () => {
									await invoke("collector", { args: [paused.has(item.id) ? "resume" : "pause", item.id] });
									await show("collector");
								},
							)
						: el("span"),
				),
			)
		: [el("div.card-hint", { text: "还没有采集结果；等待第一轮或查看日志。" })];
	const rowsWrap = el("div.collector-table", {}, ...collectorRows);
	const onlyErrors = el("input", {
		type: "checkbox",
		onchange: () => {
			for (const row of rowsWrap.querySelectorAll(".collector-row")) {
				row.hidden = onlyErrors.checked && row.dataset.ok === "1";
			}
		},
	});
	const collectorCard = el(
		"section.card",
		{},
		el(
			"div.collector-head",
			{},
			cardHead("list", "采集明细"),
			el("label.switch-row.collector-filter", {}, onlyErrors, el("span", { text: "只看异常" })),
		),
		rowsWrap,
	);
	const logsPre = el("pre", { text: "展开后加载…" });
	const logsDetails = el(
		"details.card-more",
		{},
		el("summary", { text: "查看最近 100 行" }),
		logsPre,
	);
	let logsLoaded = false;
	logsDetails.addEventListener("toggle", () => {
		if (!logsDetails.open || logsLoaded) return;
		logsLoaded = true;
		logsPre.textContent = "加载中…";
		invoke("daemon_logs", { lines: 100 })
			.then((logs) => {
				logsPre.textContent = (logs.lines ?? []).join("\n") || "（暂无日志）";
			})
			.catch((error) => {
				logsLoaded = false;
				logsPre.textContent = `读取失败：${errorText(error)}`;
			});
	});
	const logsCard = el("section.card", {}, cardHead("note", "采集日志"), logsDetails);
	let mirrorCard;
	try {
		const mirror = await invoke("mirror_status");
		const config = mirror.config ?? {};
		const lease = mirror.lease;
		const node = mirror.node || "本机";
		const tick = mirror.leases?.tick;
		const last = mirror.last;
		const sourceHint = el("div.card-hint", {
			text: "单源单采；本机离线时对端接管；同步从对端拉取。",
		});
		const sourceRows = Object.entries(mirror.leases?.sources ?? {}).map(([source, entry]) => {
			const ownedLocally = entry?.node === node;
			return el(
				"div.mirror-source",
				{},
				el("span.mirror-source-name", { text: source }),
				el("span.mirror-source-owner", {
					text: ownedLocally ? "本机采集" : `由 ${entry?.node ?? "?"} 采集`,
				}),
				el(
					"span.mirror-source-actions",
					{},
					iconButton(ownedLocally ? "power" : "play", ownedLocally ? "释放" : "接管", async () => {
						try {
							await invoke("fleet", { args: [ownedLocally ? "release" : "claim", source] });
							await show("collector");
						} catch (error) {
							toast(`失败：${errorText(error)}`);
						}
					}),
					ownedLocally
						? null
						: iconButton("refresh", "重新拉取", async (event) => {
								event.currentTarget.disabled = true;
								try {
									const result = await invoke("mirror", { args: ["pull", source] });
									if (result.ok === false) throw new Error(result.error || "拉取失败");
									toast(`${source} 已重新拉取`);
									await show("collector");
								} catch (error) {
									toast(`拉取失败：${errorText(error)}`);
								} finally {
									event.currentTarget.disabled = false;
								}
							}),
				),
			);
		});
		const fleetButtons = el(
			"div.card-foot",
			{},
			iconButton("refresh", "拉取共享配置", async () => {
				try {
					await invoke("fleet", { args: ["sync"] });
					await show("collector");
				} catch (error) {
					toast(`失败：${errorText(error)}`);
				}
			}),
			iconButton("save", "发布本机配置", async () => {
				try {
					await invoke("fleet", { args: ["push"] });
					await show("collector");
				} catch (error) {
					toast(`失败：${errorText(error)}`);
				}
			}),
		);
		const peerHost = el("input", { type: "text", spellcheck: "false", value: config.peer?.host ?? "" });
		const peerUser = el("input", { type: "text", spellcheck: "false", value: config.peer?.user ?? "" });
		const peerPort = el("input", { type: "number", min: "1", max: "65535", value: config.peer?.port ?? "" });
		const peerKey = el("input", { type: "text", spellcheck: "false", value: config.peer?.sshKey ?? "" });
		const remoteRoot = el("input", { type: "text", spellcheck: "false", value: config.peer?.remoteArchiveRoot ?? "" });
		const rsyncPath = el("input", { type: "text", spellcheck: "false", value: config.sync?.rsync ?? "" });
		const initiator = el("input", { type: "checkbox" });
		initiator.checked = config.sync?.initiator === true;
		const saveSync = iconButton("save", "保存同步设置", async () => {
				const args = [
					"config",
					"set",
					"--peer-host",
					peerHost.value.trim(),
					"--peer-user",
					peerUser.value.trim(),
					"--peer-key",
					peerKey.value.trim(),
					"--remote-root",
					remoteRoot.value.trim(),
					"--initiator",
					initiator.checked ? "true" : "false",
					"--rsync",
					rsyncPath.value.trim(),
				];
				if (peerPort.value.trim()) args.push("--peer-port", peerPort.value.trim());
				await saveWith(saveSync, "同步设置已保存", () => invoke("mirror", { args }));
				setTimeout(() => { if (current === "collector") void show("collector"); }, 800);
		});
		const syncNow = iconButton("refresh", "立即同步", async (event) => {
				event.currentTarget.disabled = true;
				try {
					const result = await invoke("mirror", { args: ["sync"] });
					if (result.ok === false) throw new Error("同步有失败项");
					toast("同步完成");
					await show("collector");
				} catch (error) {
					toast(`同步失败：${errorText(error)}`);
				} finally {
					event.currentTarget.disabled = false;
				}
		});
		const sshField = field("SSH 私钥路径", null, peerKey);
		sshField.classList.add("wide");
		const remoteField = field("对端归档目录", null, remoteRoot);
		remoteField.classList.add("wide");
		const rsyncField = field("rsync 路径（可选）", null, rsyncPath);
		rsyncField.classList.add("wide");
		const syncSettings = el(
			"details.card-more",
			{},
			el("summary", { text: "网络与同步（高级）" }),
			el(
				"div.settings-grid.sync-grid",
				{},
				field("对端 IP / 主机", null, peerHost),
				field("对端用户", null, peerUser),
				field("SSH 端口", null, peerPort),
				field(
					"由本机发起同步",
					"笔记本 / 非固定 IP 打开；固定锚点关闭",
					el("label.switch", {}, initiator, el("span.switch-track")),
				),
				sshField,
				remoteField,
				rsyncField,
			),
			el("span.card-path", { text: `本机归档：${mirror.localRoot ?? "见采集器配置"}` }),
			el("div.card-foot", {}, saveSync, syncNow),
		);
		const summaryRows = [
			["本机", node],
			["对端", `${config.peer?.host || "未配置"}${mirror.current?.note ? ` · ${mirror.current.note}` : ""}`],
			["提醒", tick?.node ? `${tick.node} 负责` : "未分配"],
			["同步", config.sync?.initiator ? "本机主动" : "对端发起"],
			["上次", last ? (last.ok ? "成功" : "失败") : "从未"],
		];
		mirrorCard = el(
			"section.card",
			{},
			cardHead("refresh", "节点与同步"),
			el(
				"div.mirror-summary",
				{},
				...summaryRows.map(([key, value]) =>
					el("span.mirror-kv", {}, el("span.mirror-k", { text: key }), el("span.mirror-v", { text: value })),
				),
			),
			sourceHint,
			...sourceRows,
			syncSettings,
			fleetButtons,
		);
	} catch (error) {
		mirrorCard = el(
			"div.card",
			{},
			el("div.card-title", { text: "节点与同步" }),
			el("pre", { text: `未配置或读取失败：${errorText(error)}` }),
		);
	}
	return [el("div.collector-stack", {}, statusCard, collectorCard, logsCard, mirrorCard)];
}

const TABS = {
	overview: { label: "概况", title: "运行状态与统计", icon: "chart", render: renderOverview, live: true },
	inbox: { label: "待办", icon: "inbox", render: renderInbox, live: true },
	history: { label: "历史", icon: "list", render: renderHistory, hidden: true },
	activity: { label: "汇报", icon: "sparkles", render: renderActivity, live: true },
	schedule: { label: "定时", title: "定时运行 ton 提示词", icon: "clock", render: renderSchedule },
	collector: { label: "采集器", title: "归档采集服务", icon: "pulse", render: renderCollector, live: true },
	knowledge: { label: "知识库", title: "归档与内容来源", icon: "book", render: renderKnowledge },
	runs: { label: "日志", icon: "pulse", render: renderRuns, hidden: true },
	settings: { label: "设置", icon: "sliders", render: renderSettings },
};
const tabs = Object.keys(TABS);

async function refreshHeader() {
	try {
		const status = await ton("status");
		const counts = status.counts ?? {};
		const pending = counts.open ?? (counts.pending ?? 0) + (counts.later ?? 0) + (counts.muted ?? 0);
		const base = pending > 0 ? `待办 ${pending}` : "";
		document.getElementById("summary").textContent =
			(base || "没有待办") + (status.paused_until ? ` · 暂停至 ${shortTime(status.paused_until)}` : "");
		const paused = Boolean(status.paused_until);
		pauseButton.dataset.paused = paused ? "1" : "0";
		pauseButton.classList.toggle("paused", paused);
		const children = [icon(paused ? "play" : "moon", 14)];
		if (!paused) children.push(el("span.pause-caret", { text: "▾" }));
		pauseButton.replaceChildren(...children);
		pauseButton.title = paused ? "恢复" : "暂停";
		pauseButton.setAttribute("aria-label", pauseButton.title);
	} catch (error) {
		document.getElementById("summary").textContent = `无法读取状态：${errorText(error)}`;
	}
}

/** Status-only activity refresh, so loaded pages and the selection survive the 25 s poll. */
async function refreshActivityStatus() {
	if (current !== "activity") return;
	try {
		const activity = await ton("activity", "--limit", "1");
		content.querySelector(".act-status")?.replaceWith(activityStatus(activity));
	} catch {
		// Keep the stale status; the next poll retries.
	}
}

async function show(tab) {
	const seq = ++renderSeq;
	const next = Object.hasOwn(TABS, tab) ? tab : "inbox";
	const switching = next !== current;
	if (next !== "runs") runsShowEmpty = false;
	if (switching) ACTIVITY_OPEN.clear();
	current = next;
	resetSelection();
	activityPages = 1;
	for (const button of document.querySelectorAll("#tabs button")) {
		button.classList.toggle("active", button.dataset.tab === current);
	}
	clearInterval(pollTimer);
	if (current === "activity") {
		pollTimer = setInterval(() => {
			if (current !== "activity") return;
			if (selectMode || activityPages > 1 || ACTIVITY_OPEN.size > 0) void refreshActivityStatus();
			else void show("activity");
		}, 25000);
	}
	if (current === "schedule") {
		pollTimer = setInterval(() => {
			if (current !== "schedule" || scheduleDirty) return;
			void show("schedule");
		}, 15000);
	}
	if (switching) {
		content.replaceChildren(
			el("div.loading", {}, el("span.spinner"), el("span", { text: "加载中…" })),
		);
	}
	try {
		const nodes = await TABS[current].render();
		if (seq !== renderSeq) return;
		if (TABS[current]?.hidden) {
			nodes.unshift(
				el("div.subnav", {}, el("button.link", { type: "button", text: "← 概况", onclick: () => void show("overview") })),
			);
		}
		content.replaceChildren(...nodes);
		if (focusSearch) {
			content.querySelector(".search")?.focus();
			focusSearch = false;
		}
	} catch (error) {
		if (seq !== renderSeq) return;
		content.replaceChildren(emptyState("warn", "读取失败", errorText(error)));
	}
	lastRenderAt = Date.now();
	void refreshHeader();
}

const titleEl = document.querySelector(".top h1");
titleEl.replaceChildren(el("img.brand-mark", { src: "logo-64.png", alt: "", width: 28, height: 28 }));
const nav = document.getElementById("tabs");
for (const [tab, meta] of Object.entries(TABS)) {
	if (meta.hidden) continue;
	const button = el(
		"button",
		{ type: "button", "data-tab": tab, title: meta.title ?? meta.label },
		icon(meta.icon, 14),
		document.createTextNode(meta.label),
	);
	button.addEventListener("click", () => {
		location.hash = tab;
		void show(tab);
	});
	nav.append(button);
}
const pauseButton = document.getElementById("pause");
const pauseMenu = document.getElementById("pause-menu");
pauseButton.replaceChildren(icon("moon", 14), el("span.pause-caret", { text: "▾" }));
pauseButton.title = "暂停";
for (let hours = 1; hours <= 8; hours += 1) {
	const option = el("button", { type: "button", text: `${hours} 小时` });
	option.addEventListener("click", () => {
		pauseMenu.hidden = true;
		void action(pauseButton, `已暂停 ${hours} 小时`, "pause", "--for", `${hours}h`);
	});
	pauseMenu.append(option);
}
pauseButton.addEventListener("click", (event) => {
	event.stopPropagation();
	if (pauseButton.dataset.paused === "1") {
		pauseMenu.hidden = true;
		void action(pauseButton, "已恢复", "resume");
		return;
	}
	pauseMenu.hidden = !pauseMenu.hidden;
});
document.addEventListener("click", (event) => {
	if (!pauseMenu.hidden && !pauseMenu.contains(event.target) && event.target !== pauseButton) pauseMenu.hidden = true;
});
tickButton.addEventListener("click", async () => {
	tickButton.disabled = true;
	tickButton.replaceChildren(icon("pulse", 14));
	await invoke("tick_now");
	toast("已开始刷新");
});

/** Settings keeps unsaved text; history/runs keep their paging. */
async function refreshLive(force = false) {
	if (!TABS[current]?.live || liveRefreshInFlight) return;
	if (document.visibilityState === "hidden") return;
	if (!force && Date.now() - lastRenderAt < 3 * 60_000) return;
	if (force && Date.now() - lastRenderAt < 5_000) return;
	liveRefreshInFlight = true;
	try {
		if (current === "activity" && (selectMode || activityPages > 1 || ACTIVITY_OPEN.size > 0)) {
			await refreshActivityStatus();
			return;
		}
		if (selectMode) return;
		await show(current);
	} finally {
		liveRefreshInFlight = false;
	}
}

window.addEventListener("focus", () => void refreshLive());
window.addEventListener("keydown", (event) => {
	if (event.key !== "Escape" || event.defaultPrevented) return;
	if (!pauseMenu.hidden) {
		pauseMenu.hidden = true;
		event.preventDefault();
		return;
	}
	const active = document.activeElement;
	if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
		active.blur();
		return;
	}
	void invoke("close_panel");
});

await listen("panel-tab", (event) => void show(event.payload));
await listen("assistant-state", (event) => {
	applyShell(event.payload);
	// Refresh after the tick finishes, when mood/narrative data is already written. The start
	// event only flips the tray state; refreshing there would show stale content.
	if (event.payload?.running !== true) void refreshLive(true);
	void refreshGeneratedPortrait();
});

try {
	applyShell(await invoke("assistant_state"));
} catch {
	// Older shells have no assistant_state command; the activity tab still works.
}

const initialTab = location.hash.slice(1);
if (initialTab) {
	await show(initialTab);
} else {
	let tab = "inbox";
	try {
		const status = await ton("status");
		if ((status.counts?.pending ?? 0) === 0) tab = "overview";
	} catch {
		// Status unavailable; keep the inbox.
	}
	await show(tab);
}
