/**
 * Lightweight UI localization for the desktop pages.
 *
 * The app strings are rendered by many small DOM builders, so the translator works on the
 * rendered text/attributes instead of forcing every call site through a key lookup. Switching
 * languages re-walks the page; a MutationObserver handles async renders and polling.
 */

import { STATIC_EN, TEMPLATES } from "./i18n-en.js";

const LANG_KEY = "ton-ui-lang";
const ATTRS = ["title", "placeholder", "aria-label", "data-tip"];
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEXTAREA", "PRE", "CODE"]);
const templateRules = TEMPLATES.map((rule) => ({
	regex: new RegExp(rule.pattern),
	replacement: rule.replacement,
}));

let lang = localStorage.getItem(LANG_KEY) === "en" ? "en" : "zh";
let applying = false;
let observer;

function translateCore(text) {
	if (!text) return text;
	const direct = STATIC_EN[text];
	if (direct) return direct;
	// Metadata lines are often "状态 · 来源 · 相对时间 · 数据": translate the label
	// segments without touching the user's title/body data.
	if (text.includes(" · ")) {
		let changed = false;
		const parts = text.split(" · ").map((part) => {
			const translated = STATIC_EN[part] ?? translateTemplates(part);
			if (translated !== part) changed = true;
			return translated;
		});
		if (changed) return parts.join(" · ");
	}
	return translateTemplates(text);
}

function translateTemplates(text) {
	for (const rule of templateRules) {
		if (rule.regex.test(text)) return text.replace(rule.regex, rule.replacement);
	}
	return text;
}

function hasCjk(text) {
	return /[㐀-鿿]/.test(text);
}

/** Translate one string, preserving surrounding whitespace. */
export function t(text) {
	if (lang !== "en" || typeof text !== "string" || !hasCjk(text)) return text;
	const lead = text.match(/^\s*/)?.[0] ?? "";
	const trail = text.match(/\s*$/)?.[0] ?? "";
	const core = text.slice(lead.length, text.length - trail.length);
	const translated = translateCore(core);
	return translated === core ? text : `${lead}${translated}${trail}`;
}

const textState = new WeakMap();
const attrState = new WeakMap();

const STATUS_PHRASES = [
	["鉴权失败", "authentication failed"],
	["认证失败", "authentication failed"],
	["连接超时", "connection timed out"],
	["请求超时", "request timed out"],
	["读取超时", "read timed out"],
	["服务不可用", "service unavailable"],
	["网络错误", "network error"],
	["未知错误", "unknown error"],
	["权限不足", "permission denied"],
	["重新登录", "log in again"],
	["连接中断", "connection lost"],
	["文件不存在", "file not found"],
	["无法读取", "unable to read"],
	["无法连接", "unable to connect"],
	["无法解析", "unable to parse"],
	["读取失败", "read failed"],
	["写入失败", "write failed"],
	["保存失败", "save failed"],
	["同步失败", "sync failed"],
	["连接失败", "connection failed"],
	["启动失败", "start failed"],
	["加载失败", "load failed"],
	["处理失败", "processing failed"],
	["删除失败", "delete failed"],
	["移除失败", "remove failed"],
	["添加失败", "add failed"],
	["重建失败", "rebuild failed"],
	["自检失败", "check failed"],
	["未配置", "not configured"],
	["未启用", "disabled"],
	["未运行", "not running"],
	["运行中", "running"],
	["已停止", "stopped"],
	["已启动", "started"],
	["已暂停", "paused"],
	["已恢复", "recovered"],
	["已保存", "saved"],
	["已更新", "updated"],
	["已删除", "deleted"],
	["已过期", "expired"],
	["已失效", "invalid"],
	["已忽略", "ignored"],
	["已关闭", "closed"],
	["待处理", "pending"],
	["处理中", "processing"],
	["超时", "timeout"],
	["失败", "failed"],
	["成功", "success"],
	["完成", "completed"],
];

function statusContext(node) {
	let element = node.parentElement;
	while (element) {
		const marker = `${typeof element.className === "string" ? element.className : ""} ${element.id ?? ""}`;
		if (/(?:item-title|item-body|act-title|act-body|excerpt|\bpre\b)/.test(marker)) return false;
		if (
			/(?:toast|collector|schedule|error|status|note|hint|metric|health|act-sub|activity|item-meta|ov-|result)/.test(
				marker,
			)
		) {
			return true;
		}
		element = element.parentElement;
	}
	return false;
}

function translateStatusPhrases(text) {
	let out = text;
	for (const [from, to] of STATUS_PHRASES) out = out.replaceAll(from, to);
	return out;
}

function skipped(node) {
	let element = node.parentElement;
	while (element) {
		if (element.hasAttribute?.("data-i18n-skip")) return true;
		element = element.parentElement;
	}
	return false;
}

function applyTextNode(node) {
	if (SKIP_TAGS.has(node.parentElement?.tagName ?? "") || skipped(node)) return;
	const current = node.textContent ?? "";
	const state = textState.get(node);
	if (lang === "en") {
		if (state && state.translated === current) return;
		let translated = t(current);
		if (statusContext(node) && hasCjk(translated)) translated = translateStatusPhrases(translated);
		if (translated === current) return;
		textState.set(node, { original: current, translated });
		node.textContent = translated;
	} else if (state && state.translated === current) {
		node.textContent = state.original;
		textState.delete(node);
	}
}

function applyElement(el) {
	if (el.hasAttribute?.("data-i18n-skip")) return;
	let state = attrState.get(el);
	if (!state) {
		state = {};
		attrState.set(el, state);
	}
	for (const attr of ATTRS) {
		if (!el.hasAttribute(attr)) continue;
		const current = el.getAttribute(attr) ?? "";
		const previous = state[attr];
		if (lang === "en") {
			if (previous && previous.translated === current) continue;
			const translated = t(current);
			if (translated === current) continue;
			state[attr] = { original: current, translated };
			el.setAttribute(attr, translated);
		} else if (previous && previous.translated === current) {
			el.setAttribute(attr, previous.original);
			delete state[attr];
		}
	}
}

function walk(root) {
	if (root.nodeType === Node.TEXT_NODE) {
		applyTextNode(root);
		return;
	}
	if (root.nodeType !== Node.ELEMENT_NODE) return;
	const element = root;
	if (SKIP_TAGS.has(element.tagName) || element.hasAttribute?.("data-i18n-skip")) return;
	applyElement(element);
	const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	let node = walker.nextNode();
	while (node) {
		applyTextNode(node);
		node = walker.nextNode();
	}
	for (const child of element.querySelectorAll("*")) applyElement(child);
}

/** Switch, persist and re-apply the language. */
export function setLang(next) {
	lang = next === "en" ? "en" : "zh";
	localStorage.setItem(LANG_KEY, lang);
	document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
	applying = true;
	try {
		walk(document.body);
	} finally {
		applying = false;
	}
	updateButton();
}

export function getLang() {
	return lang;
}

/** Call once from each page script. */
export function initI18n() {
	document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
	if (observer) observer.disconnect();
	observer = new MutationObserver((mutations) => {
		if (applying) return;
		for (const mutation of mutations) {
			if (mutation.type === "characterData") {
				applyTextNode(mutation.target);
			} else {
				for (const node of mutation.addedNodes) walk(node);
			}
		}
	});
	observer.observe(document.body, { childList: true, subtree: true, characterData: true });
	applying = true;
	try {
		walk(document.body);
	} finally {
		applying = false;
	}
	updateButton();
}

function languageIcon() {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", "16");
	svg.setAttribute("height", "16");
	svg.setAttribute("fill", "currentColor");
	svg.setAttribute("stroke", "none");
	svg.setAttribute("aria-hidden", "true");
	svg.classList.add("lang-icon");
	const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
	path.setAttribute(
		"d",
		"M12.87 15.07l-2.54-2.51.03-.03c1.74-1.94 2.98-4.17 3.71-6.53H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l2.62-7 2.62 7h-5.24z",
	);
	svg.append(path);
	return svg;
}

export function updateButton() {
	const button = document.getElementById("lang");
	if (!button) return;
	button.replaceChildren(languageIcon());
	button.title = lang === "en" ? "Switch to Chinese" : "切换到英文";
	button.setAttribute("aria-label", button.title);
}

export function bindLanguageButton() {
	const button = document.getElementById("lang");
	if (!button) return;
	button.setAttribute("data-i18n-skip", "");
	button.addEventListener("click", () => setLang(lang === "en" ? "zh" : "en"));
	updateButton();
}
