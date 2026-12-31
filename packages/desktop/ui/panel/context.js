// Shared panel runtime: DOM handles, tab state, list selection and late-bound navigation.

import { el, errorText, ton } from "../common.js";
import { icon } from "../icons.js";

export const PAGE = 50;
/** The service refuses more than this many ids per bulk call (delete or ack). */
export const BULK_CHUNK = 200;

/**
 * Holds the state every tab shares. `navigate` and `refreshHeader` are bound by main.js after the
 * module graph is built, so tabs never import the entry module (no ESM cycle).
 */
export function createPanelContext(dom) {
	const { content, toastEl, tickButton, pauseButton, pauseMenu, nav } = dom;
	/** Per-list search terms; Enter re-renders with the server-side query. */
	const search = { inbox: "", history: "", activity: "" };
	const selected = new Set();
	let current = "inbox";
	let toastTimer;
	/** Selection mode for the five list tabs; every render starts with it off. */
	let selectMode = false;
	let focusSearch = false;
	let navigate = (tab) => {};
	let refreshHeader = () => {};

	const ctx = {
		content,
		toastEl,
		tickButton,
		pauseButton,
		pauseMenu,
		nav,
		search,
		selected,
		/** Temporary locate mode: { id, title } shows only that item with a clearable bar. */
		locateItem: null,
		/** Scheduler runtime state (`assistant-state` event / `assistant_state` snapshot). */
		shell: null,
		get current() {
			return current;
		},
		set current(next) {
			current = next;
		},
		get selectMode() {
			return selectMode;
		},
		set selectMode(value) {
			selectMode = value;
		},
		get focusSearch() {
			return focusSearch;
		},
		set focusSearch(value) {
			focusSearch = value;
		},
		bindNavigate(fn) {
			navigate = fn;
		},
		bindRefreshHeader(fn) {
			refreshHeader = fn;
		},
		navigate(tab) {
			return navigate(tab);
		},
		refreshHeader() {
			return refreshHeader();
		},
		toast(text) {
			clearTimeout(toastTimer);
			toastEl.textContent = text;
			toastEl.hidden = false;
			toastTimer = setTimeout(() => {
				toastEl.hidden = true;
			}, 3000);
		},
		/** Search box for a list; Enter applies the term (the page is rebuilt, so keep focus). */
		searchField(tab, placeholder) {
			const input = el("input.search", { type: "search", placeholder, value: search[tab] });
			input.addEventListener("input", () => {
				search[tab] = input.value;
			});
			input.addEventListener("keydown", (event) => {
				if (event.key !== "Enter") return;
				event.preventDefault();
				search[tab] = input.value.trim();
				ctx.locateItem = null;
				ctx.focusSearch = true;
				void ctx.navigate(tab);
			});
			return input;
		},
		/** Run a command with the button disabled; refresh the tab afterwards. */
		async action(button, label, ...args) {
			button.disabled = true;
			try {
				const result = await ton(...args);
				const command = args[0];
				let toastLabel = label;
				if (result?.already === true) {
					toastLabel = String(result.message ?? "已经处理过了");
				} else if (command === "ack" && Array.isArray(result?.acked)) {
					const acked = result.acked.length;
					const skipped = Array.isArray(result.skipped) ? result.skipped : [];
					if (acked === 0 && skipped.length > 0) {
						const reason = skipped[0]?.reason;
						toastLabel =
							reason === "waiting"
								? "等待确认或回复"
								: reason === "unchanged"
									? "状态未变"
									: reason === "deleted"
										? "已删除"
										: "已处理";
					}
				} else if (command === "dismiss" && result?.changed === false) {
					toastLabel = "已处理";
				}
				ctx.toast(toastLabel);
				await ctx.navigate(current);
				return result;
			} catch (error) {
				ctx.toast(`失败：${errorText(error)}`);
				return undefined;
			} finally {
				// Header buttons survive the content re-render; without this they stay disabled after use.
				button.disabled = false;
			}
		},
		/** 保存后不整页重渲染：那会丢掉另一张卡里还没保存的输入。 */
		async saveWith(button, label, task) {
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
				ctx.toast(label);
				if (target) {
					target.classList.remove("saving");
					target.classList.add("saved");
					target.replaceChildren(icon("check", 15));
				}
			} catch (error) {
				ctx.toast(`失败：${errorText(error)}`);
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
		},
		async save(button, label, ...args) {
			return ctx.saveWith(button, label, () => ton(...args));
		},
		resetSelection() {
			selectMode = false;
			selected.clear();
			content.classList.remove("selecting");
		},
	};
	return ctx;
}
