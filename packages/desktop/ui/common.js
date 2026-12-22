// Shared helpers for the bubble and panel pages. Plain ES modules, no build step.

const tauri = window.__TAURI__;

export const invoke = (command, args) => tauri.core.invoke(command, args);
export const listen = (event, handler) => tauri.event.listen(event, handler);

/** `ton assistant <args> --json` through the desktop shell (whitelisted subcommands only). */
export const ton = (...args) => invoke("ton", { args });
export const schedule = (args, stdin) => invoke("schedule", { args, stdin });

const ASSISTANT_AVATAR_KEY = "ton-assistant-avatar";

/** Shui's generated portraits, refreshed by the assistant; loaded once per page. */
let generatedPortrait = "";
let generatedOverviewPortrait = "";
try {
	const portrait = await invoke("ton", { args: ["portrait", "data"] });
	if (portrait?.data) generatedPortrait = portrait.data;
	if (portrait?.overview_data) generatedOverviewPortrait = portrait.overview_data;
} catch {
	// The portrait is optional; the bundled asset or a user upload still works.
}

/** Generated portrait first, then a user-selected upload, then the bundled asset. */
export function assistantAvatarSrc(fallback) {
	try {
		return generatedPortrait || localStorage.getItem(ASSISTANT_AVATAR_KEY) || fallback;
	} catch {
		return generatedPortrait || fallback;
	}
}

/** The candid, transparent-background overview image, falling back to the main portrait. */
export function assistantOverviewSrc(fallback) {
	try {
		return (
			generatedOverviewPortrait ||
			generatedPortrait ||
			localStorage.getItem(ASSISTANT_AVATAR_KEY) ||
			fallback
		);
	} catch {
		return generatedOverviewPortrait || generatedPortrait || fallback;
	}
}

export function setAssistantAvatar(dataUrl) {
	localStorage.setItem(ASSISTANT_AVATAR_KEY, dataUrl);
}

/** Re-read the generated portrait; the assistant may change it during a daily tick. */
export async function refreshGeneratedPortrait() {
	try {
		const portrait = await invoke("ton", { args: ["portrait", "data"] });
		const nextOverview = portrait?.overview_data || "";
		if (portrait?.data && (portrait.data !== generatedPortrait || nextOverview !== generatedOverviewPortrait)) {
			setGeneratedPortrait(portrait.data, nextOverview);
			return true;
		}
	} catch {
		// Keep the current avatar if the portrait is not available yet.
	}
	return false;
}

/** Update the in-memory generated portraits and any avatar already on the page. */
export function setGeneratedPortrait(dataUrl, overviewDataUrl) {
	generatedPortrait = dataUrl || "";
	if (overviewDataUrl !== undefined) generatedOverviewPortrait = overviewDataUrl || "";
	if (!generatedPortrait) return;
	for (const img of document.querySelectorAll("img.assistant-avatar, img.assistant-badge, img.tile-avatar")) {
		img.src = generatedPortrait;
	}
	for (const img of document.querySelectorAll("img.ov-assistant-photo")) {
		img.src = generatedOverviewPortrait || generatedPortrait;
	}
	window.dispatchEvent(new CustomEvent("ton-portrait-updated", { detail: generatedPortrait }));
}

export function resetAssistantAvatar() {
	localStorage.removeItem(ASSISTANT_AVATAR_KEY);
}

const ASSISTANT_NAME_KEY = "ton-assistant-name";
export const DEFAULT_ASSISTANT_NAME = "Shui";

export function assistantName() {
	try {
		return localStorage.getItem(ASSISTANT_NAME_KEY)?.trim() || DEFAULT_ASSISTANT_NAME;
	} catch {
		return DEFAULT_ASSISTANT_NAME;
	}
}

export function setAssistantName(name) {
	const clean = String(name ?? "").trim().slice(0, 40) || DEFAULT_ASSISTANT_NAME;
	localStorage.setItem(ASSISTANT_NAME_KEY, clean);
	return clean;
}

export function resetAssistantName() {
	localStorage.removeItem(ASSISTANT_NAME_KEY);
}

export const STATE_LABEL = {
	new: "待判断",
	reported: "待处理",
	working: "处理中",
	later: "稍后",
	muted: "已静默",
	done: "已完成",
	expired: "已过期",
	dropped: "不打扰",
	ignored: "已忽略",
};

export function relativeTime(value, now = Date.now()) {
	if (value === undefined || value === null || value === "") return "";
	const time = new Date(value).getTime();
	if (Number.isNaN(time)) return "";
	const minutes = Math.round((now - time) / 60000);
	if (minutes < 1) return "刚刚";
	if (minutes < 60) return `${minutes} 分钟前`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} 小时前`;
	const days = Math.round(hours / 24);
	return days < 30 ? `${days} 天前` : new Date(time).toLocaleDateString();
}

export function shortTime(value) {
	if (!value) return "";
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return String(value);
	const pad = (number) => String(number).padStart(2, "0");
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `el("div.card.p1", { onclick }, child, "text")` */
export function el(spec, props = {}, ...children) {
	const [tag, ...classes] = spec.split(".");
	const node = document.createElement(tag || "div");
	if (classes.length > 0) node.className = classes.join(" ");
	for (const [key, value] of Object.entries(props ?? {})) {
		if (value === undefined || value === null || value === false) continue;
		if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
		else if (key === "dataset") Object.assign(node.dataset, value);
		else if (key === "text") node.textContent = value;
		else node.setAttribute(key, value === true ? "" : value);
	}
	for (const child of children.flat()) {
		if (child === undefined || child === null || child === false) continue;
		node.append(child instanceof Node ? child : document.createTextNode(String(child)));
	}
	return node;
}

/** Shared image viewer for assistant avatars and portraits. */
export function openAvatarLightbox(src, alt = "", options = {}) {
	if (!src) return;
	const previousFocus = document.activeElement;
	let overlay;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		overlay?.remove();
		window.removeEventListener("keydown", onKey, true);
		try {
			previousFocus?.focus?.({ preventScroll: true });
		} catch {
			previousFocus?.focus?.();
		}
	};
	const onKey = (event) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		event.stopImmediatePropagation();
		close();
	};
	const figure = el("figure.avatar-lightbox-figure", {}, el("img", { src, alt, draggable: "false" }));
	const captionParts = [];
	if (options.caption) captionParts.push(el("div.avatar-lightbox-title", { text: options.caption }));
	if (options.meta) captionParts.push(el("div.avatar-lightbox-meta", { text: options.meta }));
	if (options.actionLabel && typeof options.onAction === "function") {
		const action = el("button.small.primary.avatar-lightbox-action", {
			type: "button",
			text: options.actionLabel,
		});
		action.addEventListener("click", () => {
			close();
			options.onAction();
		});
		captionParts.push(action);
	}
	if (captionParts.length > 0) figure.append(el("figcaption.avatar-lightbox-caption", {}, ...captionParts));
	const closeButton = el("button.avatar-lightbox-close", {
		type: "button",
		title: "关闭",
		"aria-label": "关闭",
		text: "×",
	});
	overlay = el(
		"div.avatar-lightbox",
		{
			role: "dialog",
			"aria-modal": "true",
			"aria-label": options.caption ? `${options.caption} 大图` : alt || "查看大图",
		},
		closeButton,
		figure,
	);
	overlay.addEventListener("click", (event) => {
		if (event.target === overlay) close();
	});
	closeButton.addEventListener("click", close);
	window.addEventListener("keydown", onKey, true);
	document.body.append(overlay);
	try {
		closeButton.focus({ preventScroll: true });
	} catch {
		closeButton.focus();
	}
}

/** Make an avatar image clickable/keyboard-accessible to open the shared lightbox. */
export function bindAvatarZoom(img, options = {}) {
	img.classList.add("avatar-zoomable");
	img.draggable = false;
	img.setAttribute("role", "button");
	img.setAttribute("tabindex", options.tabIndex ?? "0");
	img.setAttribute("aria-label", options.ariaLabel ?? "查看大图");
	const open = () => openAvatarLightbox(img.src, img.alt || options.alt || "", options);
	img.addEventListener("click", open);
	img.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		event.preventDefault();
		open();
	});
	return img;
}

export async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		const area = el("textarea", { style: "position:fixed;opacity:0" });
		area.value = text;
		document.body.append(area);
		area.select();
		const ok = document.execCommand("copy");
		area.remove();
		return ok;
	}
}

export function errorText(error) {
	return typeof error === "string" ? error : error instanceof Error ? error.message : JSON.stringify(error);
}
