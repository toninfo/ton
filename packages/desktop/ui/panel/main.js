// Panel entry: tab registry, render/poll loop and bootstrap wiring.

import {
	el,
	errorText,
	invoke,
	listen,
	refreshGeneratedPortrait,
	refreshSelfAvatar,
	setAssistantName,
	setWorkAgentName,
	ton,
} from "../common.js";
import { bindLanguageButton, initI18n } from "../i18n.js";
import { icon } from "../icons.js";
import { emptyState } from "../ui-kit.js";
import { createPanelContext } from "./context.js";
import { activityTab } from "./tabs/activity.js";
import { chatTab } from "./tabs/chat.js";
import { collectorTab } from "./tabs/collector.js";
import { evolutionTab } from "./tabs/evolution.js";
import { historyTab } from "./tabs/history.js";
import { inboxTab } from "./tabs/inbox.js";
import { knowledgeTab } from "./tabs/knowledge.js";
import { maintenanceTab } from "./tabs/maintenance.js";
import { memoryTab } from "./tabs/memory.js";
import { overviewTab } from "./tabs/overview.js";
import { runsTab } from "./tabs/runs.js";
import { scheduleTab } from "./tabs/schedule.js";
import { settingsTab } from "./tabs/settings.js";

const content = document.getElementById("content");
const toastEl = document.getElementById("toast");
const tickButton = document.getElementById("tick");
const pauseButton = document.getElementById("pause");
const pauseMenu = document.getElementById("pause-menu");
const nav = document.getElementById("tabs");
const tooltipEl = document.getElementById("tooltip");

const ctx = createPanelContext({ content, toastEl, tickButton, pauseButton, pauseMenu, nav });

let renderSeq = 0;
let lastRenderAt = 0;
let liveRefreshInFlight = false;
let pollTimer;
/** Visited tabs keep their DOM (forms, scroll, expansion) while switching away. */
const tabCache = new Map();
let contentReady = false;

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

function initTooltip() {
	document.addEventListener("pointerover", (event) => {
		const target = event.target.closest?.("[data-tip]");
		if (target) positionTooltip(target);
	});
	document.addEventListener("pointerout", (event) => {
		const target = event.target.closest?.("[data-tip]");
		if (target) hideTooltip();
	});
	window.addEventListener("scroll", hideTooltip, true);
}

function applyShell(state) {
	ctx.shell = state;
	const busy = Boolean(state?.running);
	tickButton.disabled = busy;
	tickButton.replaceChildren(icon(busy ? "pulse" : "play", 16));
}

async function refreshHeader() {
	try {
		const status = await ton("status");
		const paused = Boolean(status.paused_until);
		pauseButton.dataset.paused = paused ? "1" : "0";
		pauseButton.classList.toggle("paused", paused);
		pauseButton.replaceChildren(icon(paused ? "play" : "moon", 16));
		pauseButton.title = paused ? "恢复" : "暂停";
		pauseButton.setAttribute("aria-label", pauseButton.title);
	} catch {
		// Status unavailable; keep the controls usable.
	}
}

/**
 * Every tab in one place: `hidden` ones are reachable from the overview (history/logs), `live`
 * ones re-render on focus and assistant-state events.
 */
export const TABS = {
	overview: overviewTab,
	chat: chatTab,
	inbox: inboxTab,
	history: historyTab,
	activity: activityTab,
	schedule: scheduleTab,
	collector: collectorTab,
	knowledge: knowledgeTab,
	runs: runsTab,
	evolution: evolutionTab,
	memory: memoryTab,
	maintenance: maintenanceTab,
	settings: settingsTab,
};

/** First-level tabs; the low-frequency pages live as secondary tabs under 工作台. */
const WORKBENCH_TABS = ["inbox", "activity", "schedule", "collector", "knowledge"];
const PRIMARY_TABS = ["overview", "chat", "workbench", "settings"];
let lastWorkbenchTab = "inbox";

function primaryTabFor(tab) {
	if (tab === "overview" || tab === "chat" || tab === "settings") return tab;
	if (WORKBENCH_TABS.includes(tab)) return "workbench";
	if (TABS[tab]?.hidden) return "overview";
	return tab;
}

function unreadDot(label, extraClass = "") {
	return el(`span.nav-unread-dot${extraClass ? `.${extraClass}` : ""}`, {
		hidden: true,
		"aria-label": label,
	});
}

function workbenchNav() {
	const bar = el("div.wb-nav", { role: "tablist", "aria-label": "工作台" });
	for (const tab of WORKBENCH_TABS) {
		const meta = TABS[tab];
		const button = el(
			"button.wb-tab",
			{
				type: "button",
				role: "tab",
				dataset: { tab },
				"aria-selected": ctx.current === tab ? "true" : "false",
			},
			icon(meta.icon, 14),
			document.createTextNode(meta.label),
		);
		if (ctx.current === tab) button.classList.add("active");
		if (tab === "inbox") button.append(unreadDot("有未读待办", "wb-unread-dot"));
		if (tab === "schedule") {
			const dot = unreadDot("有新的定时失败", "wb-schedule-dot");
			dot.hidden = !(Number(TABS.schedule?.unseenCount?.() ?? 0) > 0);
			button.append(dot);
		}
		button.addEventListener("click", () => {
			if (ctx.current === tab) return;
			location.hash = tab;
			void show(tab);
		});
		bar.append(button);
	}
	return bar;
}

function syncTopNav(tab = ctx.current) {
	const top = primaryTabFor(tab);
	for (const button of document.querySelectorAll("#tabs button")) {
		button.classList.toggle("active", button.dataset.tab === top);
	}
	const settingsButton = document.getElementById("settings");
	if (settingsButton) {
		settingsButton.classList.toggle("active", tab === "settings");
		settingsButton.setAttribute("aria-pressed", tab === "settings" ? "true" : "false");
	}
}

async function show(tab) {
	const seq = ++renderSeq;
	const requested = tab === "workbench" ? lastWorkbenchTab || "inbox" : tab;
	const next = Object.hasOwn(TABS, requested) ? requested : "inbox";
	const switching = next !== ctx.current;
	const previousTab = ctx.current;
	const previousScroll = switching ? 0 : content.scrollTop;
	if (switching && contentReady && !content.querySelector(".loading") && content.childNodes.length > 0) {
		tabCache.set(previousTab, { nodes: [...content.childNodes], scrollTop: content.scrollTop });
	}
	ctx.current = next;
	if (WORKBENCH_TABS.includes(next)) lastWorkbenchTab = next;
	ctx.resetSelection();
	syncTopNav(next);
	clearInterval(pollTimer);
	const meta = TABS[ctx.current];
	if (meta.pollEvery) {
		pollTimer = setInterval(() => {
			if (ctx.current !== next) return;
			meta.poll?.(ctx);
		}, meta.pollEvery);
	}
	const cached = switching ? tabCache.get(next) : undefined;
	if (cached) {
		content.replaceChildren(...cached.nodes);
		content.scrollTop = cached.scrollTop;
		contentReady = true;
		lastRenderAt = Date.now();
		if (ctx.focusSearch) {
			content.querySelector(".search")?.focus();
			ctx.focusSearch = false;
		}
		void refreshHeader();
		void refreshUnreadDots();
		try {
			if (meta.resume) await meta.resume(ctx);
			else if (meta.refresh) await meta.refresh(ctx);
		} catch {
			// Keep the cached view; the next poll/focus retries.
		}
		return;
	}
	meta.enter?.(ctx);
	if (switching) {
		contentReady = false;
		content.replaceChildren(
			el("div.loading", {}, el("span.spinner"), el("span", { text: "加载中…" })),
		);
	}
	try {
		const nodes = await meta.render(ctx);
		if (seq !== renderSeq) return;
		if (meta.hidden) {
			nodes.unshift(
				el("div.subnav", {}, el("button.link", { type: "button", text: "← 概况", onclick: () => void show("overview") })),
			);
		} else if (WORKBENCH_TABS.includes(next)) {
			nodes.unshift(workbenchNav());
		}
		content.replaceChildren(...nodes);
		contentReady = true;
		void refreshUnreadDots();
		// A save/re-render inside the same tab must not jump back to the top (settings is long).
		if (!switching) content.scrollTop = previousScroll;
		if (ctx.focusSearch) {
			content.querySelector(".search")?.focus();
			ctx.focusSearch = false;
		}
	} catch (error) {
		if (seq !== renderSeq) return;
		content.replaceChildren(emptyState("warn", "读取失败", errorText(error)));
		contentReady = false;
	}
	lastRenderAt = Date.now();
	void refreshHeader();
}

/** Settings keeps unsaved text; history/runs keep their paging. */
let focusRunning = false;
let pendingFocusItem = "";

function findFocusTarget(id) {
	return [...content.querySelectorAll("[data-item-id]")].find((node) => node.dataset.itemId === id);
}

function expandFocusTarget(target) {
	if (target.querySelector(".trace")) return;
	const button = target.querySelector('button[aria-label="查看过程"], button[aria-label="详情"]');
	button?.click();
}

function flashFocusTarget(target) {
	target.scrollIntoView?.({ behavior: "smooth", block: "center" });
	target.classList.add("focus-flash");
	expandFocusTarget(target);
	setTimeout(() => target.classList.remove("focus-flash"), 2200);
}

async function runFocus(id) {
	const itemId = String(id ?? "").trim();
	if (!itemId) return;
	pendingFocusItem = itemId;
	if (focusRunning) return;
	focusRunning = true;
	const originalTab = ctx.current;
	try {
		while (pendingFocusItem) {
			const targetId = pendingFocusItem;
			pendingFocusItem = "";
			ctx.locateItem = null;
			let target = findFocusTarget(targetId);
			if (!target) {
				TABS.activity.clearFiltersForFocus?.();
				ctx.search.activity = "";
				await show("activity");
				target = findFocusTarget(targetId);
			}
			if (!target) {
				try {
					const found = await ton("activity", "--query", targetId, "--limit", "20");
					const hit = (found.entries ?? []).find(
						(entry) => entry.item?.id === targetId || entry.item_id === targetId,
					);
					if (hit) {
						ctx.locateItem = {
							id: targetId,
							title: hit.item?.title || targetId,
							sourcePath: hit.item?.source_path || "",
							origin: hit.item?.origin || "",
						};
						ctx.search.activity = "";
						await show("activity");
						target = findFocusTarget(targetId);
					}
				} catch {
					// Older CLI may not support activity search; keep falling back.
				}
			}
			if (!target) {
				ctx.locateItem = null;
				TABS.inbox.clearFiltersForFocus?.();
				ctx.search.inbox = "";
				await show("inbox");
				target = findFocusTarget(targetId);
			}
			if (!target) {
				try {
					const found = await ton("inbox", "--history", "--limit", "20", "--query", targetId);
					const hit = (found.items ?? []).find((item) => item.id === targetId);
					if (hit) {
						ctx.locateItem = {
							id: targetId,
							title: hit.title || targetId,
							sourcePath: hit.source_path || "",
							origin: hit.origin || "",
						};
						ctx.search.history = "";
						await show("history");
						target = findFocusTarget(targetId);
					}
				} catch {
					// Older CLI may not support history search by id.
				}
			}
			if (!target) {
				ctx.locateItem = null;
				ctx.search.activity = "";
				ctx.search.history = "";
				await show(Object.hasOwn(TABS, originalTab) ? originalTab : "activity");
				ctx.toast("未找到这条事项，可能已被清理。");
			} else {
				flashFocusTarget(target);
			}
		}
	} finally {
		focusRunning = false;
	}
}

async function refreshLive(force = false) {
	if (!TABS[ctx.current]?.live || liveRefreshInFlight) return;
	if (document.visibilityState === "hidden") return;
	if (!force && Date.now() - lastRenderAt < 3 * 60_000) return;
	if (force && Date.now() - lastRenderAt < 5_000) return;
	liveRefreshInFlight = true;
	try {
		if (ctx.selectMode) return;
		const meta = TABS[ctx.current];
		if (meta?.refresh) {
			await meta.refresh(ctx);
			return;
		}
		// Never steal focus or wipe a draft while the user is typing.
		const active = document.activeElement;
		if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
		if (ctx.content.querySelector(".answer-box")) return;
		await show(ctx.current);
	} finally {
		liveRefreshInFlight = false;
	}
}

ctx.bindNavigate(show);
ctx.bindRefreshHeader(refreshHeader);

initTooltip();
initI18n();
bindLanguageButton();

document.getElementById("lang")?.replaceChildren(icon("language", 14));
const settingsButton = document.getElementById("settings");
settingsButton?.replaceChildren(icon("sliders", 16));
settingsButton?.addEventListener("click", () => {
	if (ctx.current === "settings") return;
	location.hash = "settings";
	void show("settings");
});
let chatUnreadDot = null;
let lastChatUnread = null;
const topNav = [
	{ tab: "overview", meta: overviewTab },
	{ tab: "chat", meta: chatTab },
	{ tab: "workbench", meta: { label: "工作台", title: "工作台", icon: "grid" } },
];
for (const item of topNav) {
	const meta = item.meta;
	const button = el(
		"button",
		{ type: "button", "data-tab": item.tab, title: meta.title ?? meta.label },
		icon(meta.icon, 14),
		document.createTextNode(meta.label),
	);
	if (item.tab === "chat") {
		chatUnreadDot = unreadDot("有未读对话消息");
		button.append(chatUnreadDot);
	}
	if (item.tab === "workbench") {
		button.append(unreadDot("有未读待办", "wb-unread-dot"), unreadDot("有新的定时失败", "wb-schedule-dot"));
	}
	button.addEventListener("click", () => {
		if (item.tab === "workbench") {
			const hasScheduleFailure = Number(TABS.schedule?.unseenCount?.() ?? 0) > 0;
			if (WORKBENCH_TABS.includes(ctx.current)) {
				if (!hasScheduleFailure || ctx.current === "schedule") return;
				location.hash = "schedule";
				void show("schedule");
				return;
			}
			const target = hasScheduleFailure ? "schedule" : lastWorkbenchTab || "inbox";
			location.hash = target;
			void show(target);
			return;
		}
		if (ctx.current === item.tab) return;
		location.hash = item.tab;
		void show(item.tab);
	});
	nav.append(button);
}

function setInboxUnreadDots(unread) {
	for (const dot of document.querySelectorAll(".wb-unread-dot")) dot.hidden = !unread;
}

function setScheduleUnseenDots(count) {
	for (const dot of document.querySelectorAll(".wb-schedule-dot")) dot.hidden = !(Number(count) > 0);
}

async function refreshUnreadDots() {
	const [chat, inbox] = await Promise.all([
		invoke("chat_unread").catch(() => null),
		invoke("inbox_unread").catch(() => null),
	]);
	if (chatUnreadDot && chat) chatUnreadDot.hidden = !(Number(chat.count ?? 0) > 0);
	if (inbox) setInboxUnreadDots(Number(inbox.count ?? 0) > 0);
	if (chat) {
		const count = Number(chat.count ?? 0);
		if (count !== lastChatUnread) {
			lastChatUnread = count;
			window.dispatchEvent(new CustomEvent("ton-chat-unread", { detail: { count } }));
		}
	}
}
if (typeof window !== "undefined") {
	setScheduleUnseenDots(Number(TABS.schedule?.unseenCount?.() ?? 0));
	if (typeof TABS.schedule?.watch === "function") {
		void TABS.schedule.watch();
		setInterval(() => void TABS.schedule.watch(), 15000);
	}
	window.addEventListener("ton-schedule-unseen", (event) => {
		setScheduleUnseenDots(Number(event.detail?.count ?? 0));
	});
	window.addEventListener("ton-chat-read", () => void refreshUnreadDots());
	window.addEventListener("ton-inbox-read", (event) => {
		setInboxUnreadDots(Number(event.detail?.unread ?? 0) > 0);
		setTimeout(() => void refreshUnreadDots(), 1500);
	});
}
setInterval(() => {
	if (document.visibilityState !== "hidden") void refreshUnreadDots();
}, 5000);
void refreshUnreadDots();
pauseButton.replaceChildren(icon("moon", 16));
pauseButton.title = "暂停";
for (let hours = 1; hours <= 8; hours += 1) {
	const option = el("button", { type: "button", text: `${hours} 小时` });
	option.addEventListener("click", () => {
		pauseMenu.hidden = true;
		void ctx.action(pauseButton, `已暂停 ${hours} 小时`, "pause", "--for", `${hours}h`);
	});
	pauseMenu.append(option);
}
pauseButton.addEventListener("click", (event) => {
	event.stopPropagation();
	if (pauseButton.dataset.paused === "1") {
		pauseMenu.hidden = true;
		void ctx.action(pauseButton, "已恢复", "resume");
		return;
	}
	pauseMenu.hidden = !pauseMenu.hidden;
});
document.addEventListener("click", (event) => {
	if (!pauseMenu.hidden && !pauseMenu.contains(event.target) && event.target !== pauseButton) pauseMenu.hidden = true;
});
tickButton.addEventListener("click", async () => {
	tickButton.disabled = true;
	tickButton.replaceChildren(icon("pulse", 16));
	await invoke("tick_now");
	ctx.toast("已开始刷新");
});

window.addEventListener("focus", () => {
	void refreshLive();
	void refreshUnreadDots();
});
window.addEventListener("keydown", (event) => {
	if (event.defaultPrevented) return;
	if (
		event.ctrlKey &&
		!event.altKey &&
		!event.metaKey &&
		(event.key === "PageDown" || event.key === "PageUp")
	) {
		const currentPrimary = primaryTabFor(ctx.current);
		const index = PRIMARY_TABS.indexOf(currentPrimary);
		if (index === -1) return;
		event.preventDefault();
		const delta = event.key === "PageDown" ? 1 : -1;
		const nextPrimary = PRIMARY_TABS[(index + delta + PRIMARY_TABS.length) % PRIMARY_TABS.length];
		const next = nextPrimary === "workbench" ? lastWorkbenchTab || "inbox" : nextPrimary;
		location.hash = next;
		void show(next);
		return;
	}
	if (
		!event.ctrlKey &&
		!event.altKey &&
		!event.metaKey &&
		!event.shiftKey &&
		(event.key === "ArrowLeft" || event.key === "ArrowRight") &&
		WORKBENCH_TABS.includes(ctx.current)
	) {
		const active = document.activeElement;
		const editing =
			active instanceof HTMLInputElement ||
			active instanceof HTMLTextAreaElement ||
			active instanceof HTMLSelectElement ||
			Boolean(active?.isContentEditable);
		if (editing) return;
		event.preventDefault();
		const index = WORKBENCH_TABS.indexOf(ctx.current);
		const delta = event.key === "ArrowRight" ? 1 : -1;
		const next = WORKBENCH_TABS[(index + delta + WORKBENCH_TABS.length) % WORKBENCH_TABS.length];
		location.hash = next;
		void show(next);
		return;
	}
	if (event.key !== "Escape") return;
	if (ctx.locateItem) {
		event.preventDefault();
		ctx.locateItem = null;
		ctx.search.activity = "";
		ctx.search.history = "";
		ctx.search.inbox = "";
		void show(ctx.current);
		return;
	}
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
await listen("panel-focus", (event) => void runFocus(event.payload));
await listen("assistant-state", (event) => {
	applyShell(event.payload);
	// Refresh after the tick finishes, when mood/narrative data is already written. The start
	// event only flips the tray state; refreshing there would show stale content.
	if (event.payload?.running !== true) void refreshLive(true);
	if (event.payload?.running !== true && ctx.current === "chat") void refreshSelfAvatar(true);
	void refreshGeneratedPortrait();
});

try {
	const loaded = await ton("settings");
	if (loaded?.settings?.assistantName) setAssistantName(loaded.settings.assistantName);
	if (loaded?.settings?.workAgentName) setWorkAgentName(loaded.settings.workAgentName);
} catch {
	// Older CLI builds may not return settings; keep the cached/default display name.
}

try {
	applyShell(await invoke("assistant_state"));
} catch {
	// Older shells have no assistant_state command; the activity tab still works.
}

const initialTab = location.hash.slice(1);
if (initialTab) {
	await show(initialTab);
} else {
	await show("chat");
}
const initialFocus = new URLSearchParams(location.search).get("focus");
if (initialFocus) void runFocus(initialFocus);
