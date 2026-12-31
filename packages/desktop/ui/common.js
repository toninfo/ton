// Shared helpers for the bubble and panel pages. Plain ES modules, no build step.

const tauri = window.__TAURI__;

export const invoke = (command, args) => tauri.core.invoke(command, args);
export const listen = (event, handler) => tauri.event.listen(event, handler);

/** `ton assistant <args> --json` through the desktop shell (whitelisted subcommands only). */
export const ton = (...args) => invoke("ton", { args });
/** Same as `ton(...args)` but pipes `stdin` to the CLI (used by `chat upload`). */
export const tonStdin = (args, stdin) => invoke("ton", { args, stdin });
export const schedule = (args, stdin) => invoke("schedule", { args, stdin });

/** Open an http(s) or mailto URL in the system browser. */
export async function openExternalUrl(url) {
	return invoke("open_url", { url });
}

const ASSISTANT_AVATAR_KEY = "ton-assistant-avatar";

/** Shui's generated portraits, refreshed by the assistant; loaded once per page. */
let generatedPortrait = "";
let generatedOverviewPortrait = "";
let generatedSelfAvatar = "";
let selfMomentId = "";
let selfMoment = null;
let selfMoments = [];
let selfFullImage = "";
let selfFullImageId = "";
let selfFullImageNote = "";
let selfAvatarFetchedAt = 0;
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

/** The same avatar used by the current self moment in overview (falls back to the overview portrait). */
export function assistantSelfAvatarSrc(fallback) {
	return generatedSelfAvatar || assistantOverviewSrc(fallback);
}

export function currentSelfMomentId() {
	return selfMomentId;
}

export function currentSelfMoment() {
	return selfMoment;
}

export function currentSelfMoments() {
	return selfMoments;
}

/** Load the current self moment's avatar thumbnail and recent self updates. */
export async function refreshSelfAvatar(force = false) {
	const now = Date.now();
	if (!force && selfAvatarFetchedAt > 0 && now - selfAvatarFetchedAt < 30_000) return false;
	selfAvatarFetchedAt = now;
	try {
		const page = await ton("moment", "history", "--limit", "20");
		const items = Array.isArray(page?.items) ? page.items : [];
		if (items.length === 0) return false;
		const moments = items.map((item) => ({
			id: typeof item.id === "string" ? item.id : "",
			at: typeof item.at === "string" ? item.at : "",
			duty: typeof item.duty === "string" ? item.duty : "",
			activity: typeof item.activity === "string" ? item.activity : "",
			mood: typeof item.mood === "string" ? item.mood : "",
			narrative: typeof item.narrative === "string" ? item.narrative : "",
			image: typeof item.image === "string" ? item.image : "",
		}));
		const previous = JSON.stringify(selfMoments);
		const nextMoment = moments[0] || null;
		const image = nextMoment?.image || "";
		selfMoment = nextMoment;
		selfMoments = moments;
		selfMomentId = nextMoment?.id || "";
		if (selfFullImageId !== selfMomentId) {
			selfFullImage = "";
			selfFullImageId = "";
			selfFullImageNote = "";
		}
		const changed = image !== generatedSelfAvatar || JSON.stringify(moments) !== previous;
		if (image) generatedSelfAvatar = image;
		if (image) {
			// The large profile card resolves its own high-resolution image; thumbnail refreshes
			// must not overwrite it with the 256px avatar copy.
			for (const img of document.querySelectorAll("img.assistant-self-avatar:not(.chat-profile-avatar)")) {
				img.src = image;
			}
		}
		if (changed) {
			window.dispatchEvent(new CustomEvent("ton-self-avatar-updated", { detail: selfMoment }));
		}
		return changed;
	} catch {
		return false;
	}
}

/** Resolve the full-size image for the current self moment (for the lightbox). */
export async function resolveCurrentSelfImage() {
	if (!selfMomentId) await refreshSelfAvatar(true);
	if (!selfMomentId) return { src: "", note: "" };
	if (selfFullImageId === selfMomentId && selfFullImage) {
		return { src: selfFullImage, note: selfFullImageNote };
	}
	try {
		const data = await ton("moment", "image", "--id", selfMomentId);
		const src = typeof data?.image === "string" ? data.image : "";
		const note = data?.source === "thumb" ? "旧记录仅保留缩略图" : "";
		if (src) {
			selfFullImage = src;
			selfFullImageId = selfMomentId;
			selfFullImageNote = note;
		}
		return { src, note };
	} catch {
		return { src: "", note: "" };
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
		if (img.classList.contains("assistant-self-avatar")) continue;
		img.src = generatedPortrait;
	}
	for (const img of document.querySelectorAll("img.assistant-self-avatar")) {
		img.src = assistantSelfAvatarSrc("assistant-avatar.png");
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

const WORK_AGENT_NAME_KEY = "ton-work-agent-name";
export const DEFAULT_WORK_AGENT_NAME = "翠花";

export function workAgentName() {
	try {
		return localStorage.getItem(WORK_AGENT_NAME_KEY)?.trim() || DEFAULT_WORK_AGENT_NAME;
	} catch {
		return DEFAULT_WORK_AGENT_NAME;
	}
}

export function setWorkAgentName(name) {
	const clean = String(name ?? "").trim().slice(0, 40) || DEFAULT_WORK_AGENT_NAME;
	localStorage.setItem(WORK_AGENT_NAME_KEY, clean);
	return clean;
}

export function resetWorkAgentName() {
	localStorage.removeItem(WORK_AGENT_NAME_KEY);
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

export function freshnessLabel(value, now = Date.now()) {
	const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""));
	if (!Number.isFinite(ms)) return "";
	const seconds = Math.max(0, Math.round((now - ms) / 1000));
	if (seconds < 5) return "刚刚更新";
	if (seconds < 60) return `${seconds} 秒前更新`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} 分钟前更新`;
	const hours = Math.floor(minutes / 60);
	return `${hours} 小时前更新`;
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
	let token = 0;
	const image = el("img", { src, alt, draggable: "false" });
	const titleNode = el("div.avatar-lightbox-title");
	const metaNode = el("div.avatar-lightbox-meta");
	const noteNode = el("div.avatar-lightbox-note");
	const indexNode = el("div.avatar-lightbox-index");
	const captionNode = el("figcaption.avatar-lightbox-caption", {}, titleNode, metaNode, noteNode, indexNode);
	captionNode.hidden = true;
	const sizeImage = () => {
		const naturalW = image.naturalWidth || 1024;
		const naturalH = image.naturalHeight || 1024;
		const maxW = Math.min(window.innerWidth * 0.88, 1100);
		const maxH = Math.max(180, window.innerHeight * 0.72);
		const scale = Math.min(maxW / naturalW, maxH / naturalH, 1);
		image.style.width = `${Math.max(1, Math.round(naturalW * scale))}px`;
		image.style.height = `${Math.max(1, Math.round(naturalH * scale))}px`;
	};
	const gallery = typeof options.gallery === "function" ? options.gallery() : options.gallery;
	const entries =
		Array.isArray(gallery) && gallery.length > 0
			? gallery
			: [
					{
						src,
						alt,
						caption: options.caption || "",
						meta: options.meta || "",
						resolveImage: options.resolveImage,
					},
				];
	let entryIndex = 0;
	if (Array.isArray(gallery) && gallery.length > 0) {
		const byId = options.galleryId ? entries.findIndex((entry) => entry.id === options.galleryId) : -1;
		if (byId >= 0) entryIndex = byId;
		else {
			const bySrc = entries.findIndex((entry) => entry.src === src);
			if (bySrc >= 0) entryIndex = bySrc;
		}
	}
	const saveButton =
		typeof options.onSave === "function"
			? el("button.avatar-lightbox-save", {
					type: "button",
					title: options.saveLabel || "保存",
					text: options.saveLabel || "保存",
				})
			: null;
	if (saveButton) {
		saveButton.addEventListener("click", async (event) => {
			event.stopPropagation();
			if (saveButton.disabled) return;
			saveButton.disabled = true;
			try {
				await options.onSave(entries[entryIndex] || entries[0]);
			} finally {
				saveButton.disabled = false;
			}
		});
		captionNode.append(saveButton);
	}
	const close = () => {
		if (closed) return;
		closed = true;
		overlay?.remove();
		window.removeEventListener("keydown", onKey, true);
		window.removeEventListener("resize", sizeImage);
		try {
			previousFocus?.focus?.({ preventScroll: true });
		} catch {
			previousFocus?.focus?.();
		}
	};
	const closeButton = el("button.avatar-lightbox-close", {
		type: "button",
		title: "关闭",
		"aria-label": "关闭",
		text: "×",
	});
	const prevButton = el("button.avatar-lightbox-prev", {
		type: "button",
		title: "上一条",
		"aria-label": "上一条",
		text: "‹",
	});
	const nextButton = el("button.avatar-lightbox-next", {
		type: "button",
		title: "下一条",
		"aria-label": "下一条",
		text: "›",
	});
	const updateNav = () => {
		const multiple = entries.length > 1;
		prevButton.hidden = !multiple;
		nextButton.hidden = !multiple;
		prevButton.disabled = !multiple || entryIndex <= 0;
		nextButton.disabled = !multiple || entryIndex >= entries.length - 1;
		indexNode.hidden = !multiple;
		indexNode.textContent = multiple ? `${entryIndex + 1} / ${entries.length}` : "";
	};
	const applyEntry = (entry, resolve = true) => {
		token += 1;
		const currentToken = token;
		image.src = entry.src || "";
		image.alt = entry.alt || "";
		const caption = entry.caption || "";
		const meta = entry.meta || "";
		const note = entry.note || "";
		titleNode.textContent = caption;
		metaNode.textContent = meta;
		noteNode.textContent = note;
		titleNode.hidden = !caption;
		metaNode.hidden = !meta;
		noteNode.hidden = !note;
		captionNode.hidden = !caption && !meta && !note && entries.length <= 1 && !saveButton;
		updateNav();
		overlay?.setAttribute("aria-label", caption ? `${caption} 大图` : entry.alt || "查看大图");
		sizeImage();
		if (resolve && typeof entry.resolveImage === "function") {
			Promise.resolve(entry.resolveImage())
				.then((result) => {
					if (closed || currentToken !== token) return;
					const fullSrc = typeof result === "string" ? result : result?.src;
					const fullNote = typeof result === "object" && result ? result.note : "";
					if (fullNote !== undefined) {
						noteNode.textContent = fullNote || "";
						noteNode.hidden = !fullNote;
						captionNode.hidden = !titleNode.textContent && !metaNode.textContent && !fullNote && !saveButton;
					}
					if (
						typeof fullSrc === "string" &&
						fullSrc &&
						fullSrc !== image.src &&
						fullSrc !== image.getAttribute("src")
					) {
						image.src = fullSrc;
						if (image.complete) sizeImage();
					}
				})
				.catch(() => undefined);
		}
	};
	const step = (delta) => {
		const next = entryIndex + delta;
		if (next < 0 || next >= entries.length) return;
		entryIndex = next;
		applyEntry(entries[entryIndex]);
	};
	const onKey = (event) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();
			close();
			return;
		}
		if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && entries.length > 1) {
			const next = event.key === "ArrowLeft" ? entryIndex - 1 : entryIndex + 1;
			if (next < 0 || next >= entries.length) return;
			event.preventDefault();
			event.stopPropagation();
			step(event.key === "ArrowLeft" ? -1 : 1);
		}
	};
	image.addEventListener("load", sizeImage);
	const figure = el("figure.avatar-lightbox-figure", {}, image, captionNode);
	overlay = el(
		"div.avatar-lightbox",
		{
			role: "dialog",
			"aria-modal": "true",
			"aria-label": options.caption ? `${options.caption} 大图` : alt || "查看大图",
		},
		closeButton,
		prevButton,
		nextButton,
		figure,
	);
	overlay.addEventListener("click", (event) => {
		if (event.target === overlay) close();
	});
	closeButton.addEventListener("click", close);
	prevButton.addEventListener("click", () => step(-1));
	nextButton.addEventListener("click", () => step(1));
	window.addEventListener("keydown", onKey, true);
	window.addEventListener("resize", sizeImage);
	document.body.append(overlay);
	applyEntry(entries[entryIndex] || entries[0]);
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
