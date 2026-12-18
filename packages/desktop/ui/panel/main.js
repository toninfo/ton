// Panel entry: tab registry, render/poll loop and bootstrap wiring.

import { el, errorText, invoke, listen, refreshGeneratedPortrait, ton } from "../common.js";
import { bindLanguageButton, initI18n } from "../i18n.js";
import { icon } from "../icons.js";
import { emptyState } from "../ui-kit.js";
import { createPanelContext } from "./context.js";
import { activityTab } from "./tabs/activity.js";
import { chatTab } from "./tabs/chat.js";
import { collectorTab } from "./tabs/collector.js";
import { historyTab } from "./tabs/history.js";
import { inboxTab } from "./tabs/inbox.js";
import { knowledgeTab } from "./tabs/knowledge.js";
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
	settings: settingsTab,
};

async function show(tab) {
	const seq = ++renderSeq;
	const next = Object.hasOwn(TABS, tab) ? tab : "inbox";
	const switching = next !== ctx.current;
	const previousTab = ctx.current;
	const previousScroll = switching ? 0 : content.scrollTop;
	if (switching && contentReady && !content.querySelector(".loading") && content.childNodes.length > 0) {
		tabCache.set(previousTab, { nodes: [...content.childNodes], scrollTop: content.scrollTop });
	}
	ctx.current = next;
	ctx.resetSelection();
	for (const button of document.querySelectorAll("#tabs button")) {
		button.classList.toggle("active", button.dataset.tab === ctx.current);
	}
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
		}
		content.replaceChildren(...nodes);
		contentReady = true;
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

document.getElementById("lang")?.replaceChildren(icon("language", 16));
let chatUnreadDot = null;
let inboxUnreadDot = null;
for (const [tab, meta] of Object.entries(TABS)) {
	if (meta.hidden) continue;
	const button = el(
		"button",
		{ type: "button", "data-tab": tab, title: meta.title ?? meta.label },
		icon(meta.icon, 14),
		document.createTextNode(meta.label),
	);
	if (tab === "chat") {
		chatUnreadDot = el("span.nav-unread-dot", { hidden: true, "aria-label": "有未读对话消息" });
		button.append(chatUnreadDot);
	}
	if (tab === "inbox") {
		inboxUnreadDot = el("span.nav-unread-dot", { hidden: true, "aria-label": "有未读待办" });
		button.append(inboxUnreadDot);
	}
	button.addEventListener("click", () => {
		location.hash = tab;
		void show(tab);
	});
	nav.append(button);
}

async function refreshUnreadDots() {
	const [chat, inbox] = await Promise.all([
		invoke("chat_unread").catch(() => null),
		invoke("inbox_unread").catch(() => null),
	]);
	if (chatUnreadDot && chat) chatUnreadDot.hidden = !(Number(chat.count ?? 0) > 0);
	if (inboxUnreadDot && inbox) inboxUnreadDot.hidden = !(Number(inbox.count ?? 0) > 0);
}
if (typeof window !== "undefined") {
	window.addEventListener("ton-chat-read", () => void refreshUnreadDots());
	window.addEventListener("ton-inbox-read", (event) => {
		if (inboxUnreadDot) inboxUnreadDot.hidden = !(Number(event.detail?.unread ?? 0) > 0);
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
		const visible = Object.entries(TABS)
			.filter(([, meta]) => !meta.hidden)
			.map(([key]) => key);
		const index = visible.indexOf(ctx.current);
		if (index === -1) return;
		event.preventDefault();
		const delta = event.key === "PageDown" ? 1 : -1;
		const next = visible[(index + delta + visible.length) % visible.length];
		location.hash = next;
		void show(next);
		return;
	}
	if (event.key !== "Escape") return;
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
		const unread = await invoke("chat_unread");
		if (Number(unread?.count ?? 0) > 0) tab = "chat";
	} catch {
		// Older shells may not expose chat_unread.
	}
	if (tab !== "chat") {
		try {
			const status = await ton("status");
			if ((status.counts?.pending ?? 0) === 0) tab = "overview";
		} catch {
			// Status unavailable; keep the inbox.
		}
	}
	await show(tab);
}
