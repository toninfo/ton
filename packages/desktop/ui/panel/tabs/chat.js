// Chat tab: direct conversation with the assistant. Answers stay in the assistant's own voice; when something
// needs real work she hands it to Ton Agent / Work Agent in the background and the result
// lands back in the same conversation.

import {
	assistantName,
	assistantSelfAvatarSrc,
	bindAvatarZoom,
	currentSelfMoment,
	copyText,
	el,
	errorText,
	openAvatarLightbox,
	openExternalUrl,
	refreshSelfAvatar,
	resolveCurrentSelfImage,
	shortTime,
	ton,
	tonStdin,
	workAgentName,
} from "../../common.js";
import { icon } from "../../icons.js";
import { renderMarkdown } from "../../markdown.js";
import { confirmIconButton, formatBytes, iconButton } from "../../ui-kit.js";

const MAX_MESSAGE_CHARS = 2000;
const CHAT_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
const CHAT_ATTACHMENT_MAX_COUNT = 8;
const CHAT_PAGE_SIZE = 80;
const QUICK_PROMPTS = ["看看现在有什么要处理的", "最近有什么事没回？", "总结一下今天的进展"];
const QUESTION_RESOLUTION_LABELS = {
	approved: "已批准",
	rejected: "已拒绝",
	handled: "已处理",
	closed: "已关闭",
	deleted: "已删除",
};
/** Current chat DOM; polling and focus refresh update it in place without wiping the draft. */
let chatView = null;
let focusBound = false;
let identityProfile = null;
let identityLoadedAt = 0;
let identityLoading = false;

const CHAT_DRAFT_KEY = "ton-chat-draft";

function loadChatDraft() {
	try {
		return localStorage.getItem(CHAT_DRAFT_KEY) || "";
	} catch {
		return "";
	}
}

function saveChatDraft(value) {
	try {
		if (value.trim()) localStorage.setItem(CHAT_DRAFT_KEY, value);
		else localStorage.removeItem(CHAT_DRAFT_KEY);
	} catch {
		// Draft storage is optional.
	}
}

function clearChatDraft() {
	try {
		localStorage.removeItem(CHAT_DRAFT_KEY);
	} catch {
		// Draft storage is optional.
	}
}

function executorLabel(executor) {
	return executor === "work" ? workAgentName() : "Ton Agent";
}

function messageSignature(messages, tasks, queue = []) {
	const messagePart = messages
		.map(
			(message) =>
				`${message.id}:${message.author}:${message.kind || ""}:${message.answered_at || ""}:${message.resolved_at || ""}:${message.resolution || ""}:${message.pending ? "p" : ""}${message.interrupted ? "i" : ""}:${message.feedback ? `${message.feedback.status}:${message.feedback.summary || ""}` : ""}`,
		)
		.join(",");
	const taskPart = tasks.map((task) => `${task.id}:${task.status}`).join(",");
	const queuePart = queue.map((item) => `${item.id}:${item.text || ""}`).join(",");
	return `${messagePart}|${taskPart}|${queuePart}`;
}

function isNearBottom(view) {
	return view.scroll.scrollHeight - view.scroll.scrollTop - view.scroll.clientHeight < 96;
}

function scrollToBottom(view) {
	view.scroll.scrollTop = view.scroll.scrollHeight;
	view.stickToBottom = true;
	view.pendingNew = 0;
	updateJumpButton(view);
}

function scrollToTop(view) {
	view.stickToBottom = false;
	view.scroll.scrollTop = 0;
	view.savedScrollTop = 0;
	updateJumpButton(view);
}

async function jumpToChatLatest(view) {
	if (view.latestStale) {
		view.latestStale = false;
		const refreshed = await refreshChatData(view.ctx, { force: true, scroll: true, returnToLatest: true });
		if (!refreshed) view.latestStale = true;
		return;
	}
	view.pendingNew = 0;
	scrollToBottom(view);
	updateJumpButton(view);
	scheduleScrollSettle(view.ctx, view, [0, 80]);
}

function updateJumpButton(view) {
	const searching = chatSearchActive(view) || view.searchOpen;
	const button = view.jumpButton;
	if (button) {
		if (searching) {
			button.hidden = true;
		} else if (view.latestStale) {
			button.hidden = false;
			button.textContent = view.pendingNew > 0 ? `↓ ${view.pendingNew} 条新消息` : "↓ 回到最新";
		} else if (view.stickToBottom) {
			view.pendingNew = 0;
			button.hidden = true;
		} else {
			button.hidden = false;
			button.textContent = view.pendingNew > 0 ? `↓ ${view.pendingNew} 条新消息` : "↓ 最新消息";
		}
	}
	if (view.earliestButton) view.earliestButton.hidden = searching || view.scroll.scrollTop < 160;
}

function handleChatKeydown(event) {
	if (event.defaultPrevented || event.isComposing) return;
	const view = chatView;
	if (!view?.ctx || view.ctx.current !== "chat" || !view.scroll?.isConnected) return;
	if (document.querySelector(".avatar-lightbox")) return;
	const mod = event.ctrlKey || event.metaKey;
	const key = event.key;
	if (mod && !event.altKey && !event.shiftKey && (key === "End" || key === "Home")) {
		event.preventDefault();
		if (key === "End") {
			void jumpToChatLatest(view);
		} else {
			scrollToTop(view);
		}
		return;
	}
	if (!mod && !event.altKey && !event.shiftKey && (key === "PageDown" || key === "PageUp")) {
		event.preventDefault();
		const step = Math.max(80, view.scroll.clientHeight * 0.85);
		const delta = key === "PageDown" ? step : -step;
		view.scroll.scrollTop = Math.max(0, view.scroll.scrollTop + delta);
		view.stickToBottom = isNearBottom(view);
		view.savedScrollTop = view.scroll.scrollTop;
		updateJumpButton(view);
	}
}

function afterLayout(fn) {
	let ran = false;
	const run = () => {
		if (ran) return;
		ran = true;
		try {
			fn();
		} catch {
			// The tab may have been replaced while the frame was pending.
		}
	};
	setTimeout(run, 0);
	if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
		window.requestAnimationFrame(run);
	}
}

/** Layout/fonts/markdown can settle a few frames after attach; keep a sticky reader at bottom. */
function scheduleScrollSettle(ctx, view, delays = [60, 180, 420]) {
	for (const delay of delays) {
		setTimeout(() => {
			if (ctx.current !== "chat" || chatView !== view || !view.stickToBottom) return;
			scrollToBottom(view);
		}, delay);
	}
}

function chatIsOpen(ctx) {
	if (!ctx || ctx.current !== "chat" || !chatView) return false;
	if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
	if (typeof document !== "undefined" && typeof document.hasFocus === "function" && !document.hasFocus()) return false;
	return true;
}

let markingChatRead = false;
let markChatReadAgain = false;
async function markChatReadIfOpen(ctx) {
	if (!chatIsOpen(ctx)) return;
	if (markingChatRead) {
		markChatReadAgain = true;
		return;
	}
	markingChatRead = true;
	try {
		await ton("chat", "read", "--json");
		if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("ton-chat-read"));
	} catch {
		// Marking read is best-effort; the unread summary keeps its old value.
	} finally {
		markingChatRead = false;
	}
	if (markChatReadAgain) {
		markChatReadAgain = false;
		if (chatIsOpen(ctx)) void markChatReadIfOpen(ctx);
	}
}

function autosize(input) {
	input.style.height = "auto";
	input.style.height = `${Math.min(132, Math.max(40, input.scrollHeight || 0))}px`;
}

function readyChatAttachments(view) {
	return (view.uploads || [])
		.filter((item) => item.status === "ready" && item.attachment?.id)
		.map((item) => item.attachment);
}

function chatUploadsBusy(view) {
	return (view.uploads || []).some((item) => item.status === "uploading");
}

function updateComposer(view) {
	const hasContent = view.input.value.trim().length > 0 || readyChatAttachments(view).length > 0;
	const label = view.sending ? "加入队列" : "发送";
	view.send.disabled = chatUploadsBusy(view) || !hasContent;
	view.send.title = label;
	view.send.setAttribute("aria-label", label);
}

function applyChatQueue(view, result) {
	if (Array.isArray(result?.queue)) view.queue = result.queue;
	renderChatQueue(view);
	updateComposer(view);
}

function renderChatQueue(view) {
	const bar = view.queueBar;
	if (!bar) return;
	const queue = view.queue || [];
	bar.hidden = queue.length === 0;
	if (queue.length === 0) {
		bar.replaceChildren();
		return;
	}
	const updateQueue = (result, label) => {
		applyChatQueue(view, result);
		if (label) view.ctx.toast(label);
	};
	const head = el(
		"div.chat-queue-head",
		{},
		el("span", { text: `排队中 ${queue.length} 条` }),
		el(
			"span.chat-queue-actions",
			{},
			!view.sending
				? el("button.link", {
						type: "button",
						text: "继续",
						onclick: () => {
							void ton("chat", "queue-kick", "--json").catch((error) => view.ctx.toast(`启动失败：${errorText(error)}`));
						},
					})
				: null,
			el("button.link", {
				type: "button",
				text: "清空",
				onclick: () => {
					void ton("chat", "queue-clear", "--json")
						.then((result) => updateQueue(result, "已清空队列"))
						.catch((error) => view.ctx.toast(`清空失败：${errorText(error)}`));
				},
			}),
		),
	);
	const rows = queue.map((item) => {
		const preview = item.text || chatAttachmentLabel(item.attachments || []);
		if (view.editingQueueId === item.id) {
			const input = el("input.chat-queue-edit", { type: "text", value: item.text || "", "aria-label": "编辑排队消息" });
			const save = el("button.link", {
				type: "button",
				text: "保存",
				onclick: () => {
					const text = input.value.trim();
					if (!text && !item.attachments?.length) return;
					void ton("chat", "queue-edit", "--id", item.id, "--text", text, "--json")
						.then((result) => {
							view.editingQueueId = null;
							updateQueue(result, "已修改排队消息");
						})
						.catch((error) => view.ctx.toast(`保存失败：${errorText(error)}`));
				},
			});
			const cancel = el("button.link", {
				type: "button",
				text: "取消",
				onclick: () => {
					view.editingQueueId = null;
					renderChatQueue(view);
				},
			});
			return el("div.chat-queue-item.editing", {}, input, save, cancel);
		}
		const metaParts = [];
		if (item.quote?.text) metaParts.push(`引用：${item.quote.text.replace(/\s+/g, " ").slice(0, 40)}`);
		if (item.attachments?.length) metaParts.push(`${item.attachments.length} 个附件`);
		const edit = el(
			"button.chat-queue-remove",
			{
				type: "button",
				title: "编辑",
				"aria-label": "编辑",
				onclick: () => {
					view.editingQueueId = item.id;
					renderChatQueue(view);
				},
			},
			icon("draft", 12),
		);
		const remove = el(
			"button.chat-queue-remove",
			{
				type: "button",
				title: "移出队列",
				"aria-label": "移出队列",
				onclick: () => {
					void ton("chat", "queue-remove", "--id", item.id, "--json")
						.then((result) => updateQueue(result))
						.catch((error) => view.ctx.toast(`移除失败：${errorText(error)}`));
				},
			},
			icon("x", 12),
		);
		return el(
			"div.chat-queue-item",
			{},
			el("span.chat-queue-text", { text: preview, title: preview }),
			metaParts.length > 0 ? el("span.chat-queue-meta", { text: metaParts.join(" · ") }) : null,
			edit,
			remove,
		);
	});
	bar.replaceChildren(head, el("div.chat-queue-list", {}, ...rows));
}

function readChatFileBase64(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const raw = String(reader.result ?? "");
			const comma = raw.indexOf(",");
			resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
		};
		reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
		reader.readAsDataURL(file);
	});
}

function uploadIsImage(item) {
	const mime = item.mime || item.attachment?.mime || item.file?.type || "";
	return mime.startsWith("image/") || item.attachment?.kind === "image";
}

const CHAT_IMAGE_COMPRESS_MAX_EDGE = 2048;
const CHAT_IMAGE_COMPRESS_MIN_BYTES = 1024 * 1024;
const CHAT_IMAGE_COMPRESS_QUALITY = 0.86;

function canCompressChatImage(file) {
	const type = String(file?.type || "");
	return (
		type.startsWith("image/") &&
		!/^image\/(?:gif|svg\+xml)$/i.test(type) &&
		Number(file.size) > CHAT_IMAGE_COMPRESS_MIN_BYTES
	);
}

function loadChatImageForCompression(file) {
	return new Promise((resolve, reject) => {
		const api = uploadUrlApi();
		const url = api?.createObjectURL?.(file);
		if (!url) {
			reject(new Error("image decode unavailable"));
			return;
		}
		const image = new Image();
		image.onload = () => resolve({ image, url });
		image.onerror = () => {
			try {
				api.revokeObjectURL?.(url);
			} catch {
				// Object URLs are best-effort.
			}
			reject(new Error("decode failed"));
		};
		image.src = url;
	});
}

function chatCanvasToBlob(canvas, type, quality) {
	return new Promise((resolve) => {
		if (typeof canvas.toBlob !== "function") {
			resolve(null);
			return;
		}
		canvas.toBlob((blob) => resolve(blob), type, quality);
	});
}

async function compressChatImageFile(file) {
	if (!canCompressChatImage(file)) return file;
	let source = null;
	let release = () => {};
	let width = 0;
	let height = 0;
	try {
		if (typeof createImageBitmap === "function") {
			try {
				source = await createImageBitmap(file);
				release = () => source?.close?.();
				width = source.width;
				height = source.height;
			} catch {
				source = null;
			}
		}
		if (!source) {
			const loaded = await loadChatImageForCompression(file);
			source = loaded.image;
			width = loaded.image.naturalWidth || loaded.image.width;
			height = loaded.image.naturalHeight || loaded.image.height;
			release = () => {
				try {
					uploadUrlApi()?.revokeObjectURL?.(loaded.url);
				} catch {
					// Object URLs are best-effort.
				}
			};
		}
		if (!width || !height) return file;
		const scale = Math.min(1, CHAT_IMAGE_COMPRESS_MAX_EDGE / Math.max(width, height));
		if (scale >= 1) return file;
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(width * scale));
		canvas.height = Math.max(1, Math.round(height * scale));
		const context = canvas.getContext("2d");
		if (!context) return file;
		context.imageSmoothingEnabled = true;
		context.imageSmoothingQuality = "high";
		context.drawImage(source, 0, 0, canvas.width, canvas.height);
		const outputType = file.type === "image/png" ? "image/png" : "image/jpeg";
		const blob = await chatCanvasToBlob(canvas, outputType, CHAT_IMAGE_COMPRESS_QUALITY);
		if (!blob || blob.size >= file.size) return file;
		const base = file.name.replace(/\.[^./\\]+$/, "");
		const name =
			outputType === file.type ? file.name : `${base || "图片"}${outputType === "image/png" ? ".png" : ".jpg"}`;
		return new File([blob], name, { type: outputType, lastModified: file.lastModified });
	} catch {
		return file;
	} finally {
		release();
	}
}

function uploadUrlApi() {
	try {
		if (typeof window !== "undefined" && window.URL) return window.URL;
	} catch {
		// Fall through to the global URL implementation.
	}
	return typeof URL !== "undefined" ? URL : undefined;
}

function uploadPreviewSrc(item) {
	if (!uploadIsImage(item) || item.status === "error") return "";
	const api = uploadUrlApi();
	if (!item.previewUrl && item.file && api && typeof api.createObjectURL === "function") {
		try {
			item.previewUrl = api.createObjectURL(item.file);
		} catch {
			item.previewUrl = "";
		}
	}
	return item.previewUrl || "";
}

function revokeUploadPreview(item) {
	if (!item?.previewUrl) return;
	try {
		uploadUrlApi()?.revokeObjectURL?.(item.previewUrl);
	} catch {
		// Object URLs are best-effort.
	}
	item.previewUrl = "";
}

function renderChatUploads(view) {
	const bar = view.uploadBar;
	if (!bar) return;
	const uploads = view.uploads || [];
	bar.hidden = uploads.length === 0;
	let draggingKey = "";
	const moveUpload = (fromIndex, delta) => {
		const to = fromIndex + delta;
		if (fromIndex < 0 || to < 0 || to >= uploads.length) return;
		const key = uploads[fromIndex]?.key;
		const [moved] = uploads.splice(fromIndex, 1);
		if (!moved) return;
		uploads.splice(to, 0, moved);
		renderChatUploads(view);
		const restored = [...bar.querySelectorAll(".chat-upload-chip")].find(
			(node) => node.dataset.uploadKey === key,
		);
		restored?.focus?.({ preventScroll: true });
	};
	const chips = uploads.map((item, index) => {
		const statusText =
			item.status === "uploading"
				? item.stage === "compress"
					? "压缩中…"
					: "上传中…"
				: item.status === "error"
					? "上传失败，点击重试"
					: formatBytes(item.attachment?.size ?? item.size ?? 0);
		const preview = uploadPreviewSrc(item);
		const lead = preview
			? el(
					"button.chat-upload-thumb-btn",
					{
						type: "button",
						title: "预览图片",
						"aria-label": `预览图片 ${item.name}`,
						onclick: (event) => {
							event.stopPropagation();
							openAvatarLightbox(preview, item.name, { caption: item.name });
						},
					},
					el("img.chat-upload-thumb", { src: preview, alt: "" }),
				)
			: icon("paperclip", 12);
		const chipTitle =
			item.status === "error"
				? `${item.error || "上传失败"}，点击重试`
				: item.compressed && item.originalSize
					? `${item.name} · ${formatBytes(item.originalSize)} → ${formatBytes(item.size)}`
					: item.name;
		const chip = el(
			`div.chat-upload-chip.${item.status}`,
			{
				title: chipTitle,
				dataset: { uploadKey: item.key },
			},
			lead,
			el("span.chat-upload-name", { text: item.name }),
			el("span.chat-upload-status", { text: statusText }),
		);
		if (uploads.length > 1) {
			chip.tabIndex = 0;
			chip.setAttribute("aria-keyshortcuts", "Alt+ArrowLeft Alt+ArrowRight");
			chip.addEventListener("keydown", (event) => {
				if (!event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
				if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
				event.preventDefault();
				event.stopPropagation();
				moveUpload(index, event.key === "ArrowLeft" ? -1 : 1);
			});
			chip.draggable = true;
			chip.addEventListener("dragstart", (event) => {
				draggingKey = item.key;
				chip.classList.add("dragging");
				event.dataTransfer?.setData("text/plain", item.key);
				if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
			});
			const clearDropMarks = () => {
				for (const node of bar.querySelectorAll(".chat-upload-chip")) {
					node.classList.remove("drop-before", "drop-after");
				}
			};
			chip.addEventListener("dragend", () => {
				draggingKey = "";
				chip.classList.remove("dragging");
				clearDropMarks();
			});
			chip.addEventListener("dragover", (event) => {
				if (!draggingKey || draggingKey === item.key) return;
				event.preventDefault();
				if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
				const rect = chip.getBoundingClientRect();
				const after = event.clientX > rect.left + rect.width / 2;
				for (const node of bar.querySelectorAll(".chat-upload-chip")) {
					if (node !== chip) node.classList.remove("drop-before", "drop-after");
				}
				chip.classList.toggle("drop-before", !after);
				chip.classList.toggle("drop-after", after);
			});
			chip.addEventListener("dragleave", (event) => {
				if (event.relatedTarget instanceof Node && chip.contains(event.relatedTarget)) return;
				chip.classList.remove("drop-before", "drop-after");
			});
			chip.addEventListener("drop", (event) => {
				event.preventDefault();
				const fromKey = draggingKey || event.dataTransfer?.getData("text/plain") || "";
				const after = chip.classList.contains("drop-after");
				clearDropMarks();
				if (!fromKey || fromKey === item.key) return;
				const from = uploads.findIndex((entry) => entry.key === fromKey);
				if (from < 0) return;
				const [moved] = uploads.splice(from, 1);
				if (!moved) return;
				const anchor = uploads.findIndex((entry) => entry.key === item.key);
				if (anchor < 0) {
					uploads.splice(from, 0, moved);
					return;
				}
				uploads.splice(anchor + (after ? 1 : 0), 0, moved);
				renderChatUploads(view);
			});
			chip.append(
				el(
					"button.chat-upload-move.move-left",
					{
						type: "button",
						"data-tip": "左移",
						"aria-label": `左移 ${item.name}`,
						tabindex: "-1",
						disabled: index === 0,
						onclick: (event) => {
							event.stopPropagation();
							moveUpload(index, -1);
						},
					},
					icon("chevron", 11),
				),
				el(
					"button.chat-upload-move.move-right",
					{
						type: "button",
						"data-tip": "右移",
						"aria-label": `右移 ${item.name}`,
						tabindex: "-1",
						disabled: index === uploads.length - 1,
						onclick: (event) => {
							event.stopPropagation();
							moveUpload(index, 1);
						},
					},
					icon("chevron", 11),
				),
			);
		}
		if (item.status === "error") {
			chip.setAttribute("role", "button");
			chip.tabIndex = 0;
			chip.addEventListener("click", () => void uploadChatFile(view, item));
		}
		const remove = el("button.chat-upload-remove", {
			type: "button",
			title: "移除附件",
			"aria-label": `移除附件 ${item.name}`,
			text: "×",
			onclick: (event) => {
				event.stopPropagation();
				removeChatFile(view, item);
			},
		});
		chip.append(remove);
		return chip;
	});
	const head = el(
		"div.chat-upload-head",
		{},
		el("span.chat-upload-hint", { text: `附件 ${uploads.length}/${CHAT_ATTACHMENT_MAX_COUNT}` }),
		uploads.length > 1
			? el("button.chat-upload-clear", {
					type: "button",
					text: "清空",
					title: "清空附件",
					"aria-label": "清空附件",
					onclick: () => {
						for (const item of uploads) revokeUploadPreview(item);
						view.uploads = [];
						renderChatUploads(view);
					},
				})
			: null,
	);
	bar.replaceChildren(head, ...chips);
	updateComposer(view);
}

function removeChatFile(view, item) {
	const index = (view.uploads || []).indexOf(item);
	if (index < 0) return;
	revokeUploadPreview(item);
	view.uploads.splice(index, 1);
	renderChatUploads(view);
}

async function uploadChatFile(view, item) {
	if (!item?.file) return;
	item.status = "uploading";
	item.error = "";
	item.stage = canCompressChatImage(item.file) && !item.compressed ? "compress" : "upload";
	renderChatUploads(view);
	try {
		if (item.stage === "compress") {
			const prepared = await compressChatImageFile(item.file);
			if (!view.uploads.includes(item)) return;
			if (prepared && prepared !== item.file) {
				item.file = prepared;
				item.name = prepared.name || item.name;
				item.mime = prepared.type || item.mime;
				item.size = prepared.size;
				item.compressed = true;
				revokeUploadPreview(item);
			}
		}
		if (!view.uploads.includes(item)) return;
		item.stage = "upload";
		renderChatUploads(view);
		const base64 = await readChatFileBase64(item.file);
		const data = await tonStdin(
			[
				"chat",
				"upload",
				"--name",
				item.name,
				"--mime",
				item.mime || "application/octet-stream",
				"--json",
			],
			base64,
		);
		if (!view.uploads.includes(item)) return;
		const attachment = data?.attachment;
		if (!attachment?.id) throw new Error("上传失败");
		item.attachment = attachment;
		item.status = "ready";
	} catch (error) {
		if (!view.uploads.includes(item)) return;
		item.status = "error";
		item.error = errorText(error);
	}
	if (chatView === view) renderChatUploads(view);
}

function addChatFiles(view, files) {
	const list = [...(files || [])].filter(Boolean);
	if (list.length === 0) return;
	for (const file of list) {
		if (view.uploads.length >= CHAT_ATTACHMENT_MAX_COUNT) {
			view.ctx.toast(`最多添加 ${CHAT_ATTACHMENT_MAX_COUNT} 个附件`);
			break;
		}
		if (Number(file.size) > CHAT_ATTACHMENT_MAX_BYTES) {
			view.ctx.toast(
				`文件太大：${file.name || "附件"}（最大 ${Math.floor(CHAT_ATTACHMENT_MAX_BYTES / (1024 * 1024))} MB）`,
			);
			continue;
		}
		const item = {
			key: `up-${Date.now()}-${(view.uploadCounter = (view.uploadCounter || 0) + 1)}`,
			name: file.name || (file.type?.startsWith("image/") ? "粘贴图片.png" : "文件"),
			mime: file.type || "",
			size: Number(file.size) || 0,
			originalSize: Number(file.size) || 0,
			file,
			status: "uploading",
			stage: canCompressChatImage(file) ? "compress" : "upload",
			compressed: false,
			attachment: null,
			error: "",
		};
		view.uploads.push(item);
		void uploadChatFile(view, item);
	}
	renderChatUploads(view);
}

function chatAttachmentLabel(attachments) {
	return attachments.length > 0 ? `[附件：${attachments.map((item) => item.name).join("、")}]` : "";
}

function shuiAvatar(name, extraClass = "") {
	return bindAvatarZoom(
		el(`img.chat-avatar.assistant-avatar.assistant-self-avatar${extraClass}`, {
			src: assistantSelfAvatarSrc("assistant-avatar.png"),
			alt: name,
		}),
		{ caption: name, resolveImage: resolveCurrentSelfImage },
	);
}

function typingRow(name, view) {
	const stopButton = el("button.chat-stop-btn", {
		type: "button",
		title: "停止",
		"aria-label": "停止",
		onclick: (event) => {
			const button = event.currentTarget;
			if (button instanceof HTMLButtonElement) button.disabled = true;
			const activity = view?.scroll?.querySelector(".chat-typing-activity");
			if (activity) {
				activity.textContent = "正在停止…";
				activity.hidden = false;
			}
			void cancelChatTurn(view);
		},
	}, icon("stop", 12));
	return el(
		"div.chat-row.shui.chat-typing-row",
		{ role: "status", "aria-label": `${name} 正在输入…` },
		shuiAvatar(name),
		el(
			"div.chat-body",
			{},
			el(
				"div.chat-bubble.chat-typing-bubble",
				{},
				el("span.chat-typing-dots", { "aria-hidden": "true" }, el("i"), el("i"), el("i")),
				el("span.chat-typing-activity", { hidden: true }),
				el("span.chat-typing-stream", { hidden: true }),
				stopButton,
			),
		),
	);
}

function messageTimeLabel(value) {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "";
	const now = new Date();
	const pad = (number) => String(number).padStart(2, "0");
	const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	if (
		date.getFullYear() === now.getFullYear() &&
		date.getMonth() === now.getMonth() &&
		date.getDate() === now.getDate()
	) {
		return hm;
	}
	if (date.getFullYear() === now.getFullYear()) {
		return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`;
	}
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`;
}

function dayKey(at) {
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "";
	const pad = (value) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function chatDateLabel(at) {
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "";
	const now = new Date();
	const dayStart = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
	const diff = Math.round((dayStart(now) - dayStart(date)) / 86_400_000);
	if (diff === 0) return "今天";
	if (diff === 1) return "昨天";
	if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
	return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function firstSentences(text, max = 3) {
	const clean = String(text || "").replace(/\s+/g, " ").trim();
	if (!clean) return "";
	const sentences = clean.match(/[^。！？!?]+[。！？!?]?/g) || [];
	return sentences.slice(0, max).join("").trim();
}

function parseAssistantProfile(text, self) {
	const sections = new Map();
	let current = "";
	for (const raw of String(text || "").split(/\r?\n/)) {
		const line = raw.trim();
		const heading = line.match(/^##\s+(.+?)\s*$/);
		if (heading) {
			current = heading[1];
			if (!sections.has(current)) sections.set(current, []);
			continue;
		}
		if (!line || !current) continue;
		if (current === "我是谁") {
			sections.get(current).push(line.replace(/^-\s+|^\d+\.\s+/, "").trim());
			continue;
		}
		if (!line.startsWith("- ") && !/^\d+\.\s+/.test(line)) continue;
		sections.get(current).push(line.replace(/^-\s+|^\d+\.\s+/, "").trim());
	}
	const who = (sections.get("我是谁") || []).join(" ").replace(/\s+/g, " ").trim();
	const roleMatch = who.match(/的(私人特助|特助|助理)/) || who.match(/(私人特助|特助)/);
	const selfIntro = typeof self?.intro === "string" ? self.intro.trim() : "";
	const fallbackIntro =
		selfIntro ||
		firstSentences(typeof self?.narrative === "string" ? self.narrative : "") ||
		who;
	return {
		role: roleMatch ? roleMatch[1] : "特助",
		intro: fallbackIntro,
	};
}

async function refreshIdentityProfile(force = false) {
	const now = Date.now();
	if (!force && identityProfile && now - identityLoadedAt < 60_000) return;
	if (identityLoading) return;
	identityLoading = true;
	try {
		const [identity, self] = await Promise.all([
			ton("identity", "show").catch(() => null),
			ton("self", "show").catch(() => null),
		]);
		if (!identity && !self) return;
		identityProfile = parseAssistantProfile(
			typeof identity?.text === "string" ? identity.text : "",
			self?.self && typeof self.self === "object" ? self.self : null,
		);
		identityLoadedAt = Date.now();
		if (chatView) updateProfilePanel(chatView);
	} finally {
		identityLoading = false;
	}
}

function updateProfilePanel(view) {
	if (!view.profilePanel) return;
	const name = assistantName();
	const profile = identityProfile || { role: "特助", intro: "" };
	const portrait = bindAvatarZoom(
		el("img.chat-profile-avatar.assistant-self-avatar", {
			src: assistantSelfAvatarSrc("assistant-avatar.png"),
			alt: name,
		}),
		{ caption: name, resolveImage: resolveCurrentSelfImage },
	);
	void resolveCurrentSelfImage()
		.then((result) => {
			if (portrait.isConnected && typeof result?.src === "string" && result.src) portrait.src = result.src;
		})
		.catch(() => undefined);
	const children = [
		el("div.chat-profile-portrait-wrap", {}, portrait),
		el(
			"div.chat-profile-head",
			{},
			el("h3", { text: name }),
			el("span.chat-profile-role", { text: profile.role || "特助" }),
		),
		profile.intro ? el("p.chat-profile-intro", { text: profile.intro }) : null,
	];
	view.profilePanel.replaceChildren(...children.filter(Boolean));
}

function useQuickPrompt(view, text) {
	view.input.value = text;
	autosize(view.input);
	updateComposer(view);
	view.input.focus();
}

function chatSearchActive(view) {
	return Boolean(view.search?.query);
}

function focusComposer(view) {
	try {
		view.input.focus({ preventScroll: true });
	} catch {
		view.input.focus();
	}
}

/** Leave search results and return to the live conversation, optionally keeping the search row open. */
function resetChatSearch(view, ctx, options = {}) {
	const { keepRow = false, focus = "composer", scroll = true } = options;
	const wasSearching = chatSearchActive(view);
	view.search = null;
	view.searchToken = (view.searchToken || 0) + 1;
	if (!keepRow) {
		view.searchOpen = false;
		if (view.searchRow) view.searchRow.hidden = true;
		if (view.searchInput) view.searchInput.value = "";
		if (view.searchToggle) view.searchToggle.setAttribute("aria-expanded", "false");
	} else if (view.searchInput) {
		view.searchInput.value = "";
	}
	if (wasSearching && chatView === view) {
		renderChatMessages(view);
		if (scroll) {
			view.stickToBottom = true;
			scrollToBottom(view);
			updateJumpButton(view);
			scheduleScrollSettle(ctx, view, [0, 80]);
		}
	}
	if (focus === "search" && view.searchInput) view.searchInput.focus();
	else if (focus === "composer" && chatView === view) focusComposer(view);
	updateJumpButton(view);
}

async function runChatSearch(view, ctx, rawQuery) {
	const query = String(rawQuery ?? "").trim();
	if (!query) {
		resetChatSearch(view, ctx, { keepRow: true, focus: "search" });
		return;
	}
	view.searchOpen = true;
	if (view.searchRow) view.searchRow.hidden = false;
	if (view.searchToggle) view.searchToggle.setAttribute("aria-expanded", "true");
	const token = (view.searchToken = (view.searchToken || 0) + 1);
	view.search = { query, loading: true, matches: [], total: 0, error: "" };
	renderChatMessages(view);
	updateJumpButton(view);
	if (view.scroll) view.scroll.scrollTop = 0;
	try {
		const data = await ton("chat", "search", "--query", query, "--limit", "200", "--json");
		if (chatView !== view || view.searchToken !== token) return;
		const matches = Array.isArray(data?.messages) ? data.messages : [];
		const totalRaw = Number(data?.total);
		view.search = {
			query,
			loading: false,
			matches,
			total: Number.isFinite(totalRaw) ? totalRaw : matches.length,
			error: "",
		};
		renderChatMessages(view);
		updateJumpButton(view);
		if (view.scroll) view.scroll.scrollTop = 0;
	} catch (error) {
		if (chatView !== view || view.searchToken !== token) return;
		view.search = { query, loading: false, matches: [], total: 0, error: errorText(error) };
		renderChatMessages(view);
		updateJumpButton(view);
	}
}

function highlightChatSearchHits(root, rawQuery) {
	const needle = String(rawQuery || "").trim().toLowerCase();
	if (!root || !needle) return;
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const nodes = [];
	let combined = "";
	while (walker.nextNode()) {
		const node = walker.currentNode;
		const parent = node.parentElement;
		if (!node.nodeValue) continue;
		if (parent?.closest?.("mark.search-hit, script, style")) continue;
		const start = combined.length;
		combined += node.nodeValue;
		nodes.push({ node, start, end: combined.length });
	}
	if (!combined) return;
	const lower = combined.toLowerCase();
	const matches = [];
	let index = lower.indexOf(needle);
	while (index >= 0) {
		matches.push({ start: index, end: index + needle.length });
		index = lower.indexOf(needle, index + needle.length);
	}
	if (matches.length === 0) return;
	const rangesByNode = new Map();
	for (const match of matches) {
		for (const entry of nodes) {
			if (entry.end <= match.start) continue;
			if (entry.start >= match.end) break;
			const localStart = Math.max(match.start, entry.start) - entry.start;
			const localEnd = Math.min(match.end, entry.end) - entry.start;
			if (localEnd <= localStart) continue;
			let ranges = rangesByNode.get(entry.node);
			if (!ranges) {
				ranges = [];
				rangesByNode.set(entry.node, ranges);
			}
			const previous = ranges[ranges.length - 1];
			if (previous && previous[1] >= localStart) previous[1] = Math.max(previous[1], localEnd);
			else ranges.push([localStart, localEnd]);
		}
	}
	for (const [node, ranges] of rangesByNode) {
		const text = node.nodeValue || "";
		const fragment = document.createDocumentFragment();
		let cursor = 0;
		for (const [start, end] of ranges) {
			if (start > cursor) fragment.append(document.createTextNode(text.slice(cursor, start)));
			const mark = document.createElement("mark");
			mark.className = "search-hit";
			mark.textContent = text.slice(start, end);
			fragment.append(mark);
			cursor = end;
		}
		if (cursor < text.length) fragment.append(document.createTextNode(text.slice(cursor)));
		node.replaceWith(fragment);
	}
}

async function jumpToChatSearchMatch(view, message, query) {
	const id = typeof message?.id === "string" ? message.id : "";
	if (!id) return;
	if (!view.messages.some((entry) => entry.id === id)) {
		try {
			const data = await ton(
				"chat",
				"history",
				"--limit",
				String(CHAT_PAGE_SIZE),
				"--around",
				id,
				"--json",
			);
			if (chatView !== view) return;
			const loaded = Array.isArray(data?.messages) ? data.messages : [];
			if (!loaded.some((entry) => entry.id === id)) {
				view.ctx.toast("消息已不存在");
				return;
			}
			if (!view.latestStale) view.latestTailId = view.messages.at(-1)?.id ?? null;
			view.messages = loaded;
			view.loadedEarlier = [];
			view.latestStale = true;
			const total = Number(data?.total);
			view.total = Number.isFinite(total) ? total : loaded.length;
			view.hasMore = data?.has_more === true;
			if (Array.isArray(data?.tasks)) view.tasks = data.tasks;
			if (Array.isArray(data?.queue)) view.queue = data.queue;
			view.signature = messageSignature(view.messages, view.tasks || [], view.queue || []);
			renderChatQueue(view);
			updateComposer(view);
		} catch (error) {
			view.ctx.toast(`定位失败：${errorText(error)}`);
			return;
		}
	}
	resetChatSearch(view, view.ctx, { keepRow: false, focus: "composer", scroll: false });
	const row = [...view.list.querySelectorAll("[data-message-id]")].find(
		(entry) => entry.dataset.messageId === id,
	);
	if (row) highlightChatSearchHits(row.querySelector(".chat-bubble"), query);
	scrollToMessage(view, id);
	updateJumpButton(view);
}

async function loadEarlierMessages(view, ctx) {
	if (view.loadingEarlier || !view.hasMore) return;
	const oldest = view.messages.find((message) => message.id);
	if (!oldest) return;
	view.loadingEarlier = true;
	const button = view.list.querySelector(".chat-load-earlier");
	if (button) {
		button.disabled = true;
		button.textContent = "载入中…";
	}
	let reloaded = false;
	try {
		const data = await ton("chat", "history", "--limit", String(CHAT_PAGE_SIZE), "--before", oldest.id, "--json");
		if (chatView !== view) return;
		const loaded = Array.isArray(data?.messages) ? data.messages : [];
		const known = new Set(view.messages.map((message) => message.id));
		const earlier = loaded.filter((message) => !known.has(message.id));
		const totalRaw = Number(data?.total);
		if (Number.isFinite(totalRaw)) view.total = totalRaw;
		view.loadingEarlier = false;
		if (earlier.length > 0) {
			const scrollHeight = view.scroll.scrollHeight;
			const scrollTop = view.scroll.scrollTop;
			view.loadedEarlier = [...earlier, ...(view.loadedEarlier || [])];
			view.messages = [...earlier, ...view.messages];
			view.hasMore = view.total > view.messages.length;
			renderChatMessages(view);
			view.scroll.scrollTop = scrollTop + (view.scroll.scrollHeight - scrollHeight);
			view.stickToBottom = isNearBottom(view);
			updateJumpButton(view);
		} else {
			view.hasMore = view.total > view.messages.length;
			renderChatMessages(view);
			updateJumpButton(view);
		}
		reloaded = true;
	} catch (error) {
		if (chatView === view) ctx.toast(`载入失败：${errorText(error)}`);
	} finally {
		view.loadingEarlier = false;
		if (!reloaded && chatView === view) {
			const current = view.list.querySelector(".chat-load-earlier");
			if (current) {
				current.disabled = false;
				current.textContent = "载入更早的消息";
			}
		}
	}
}

function selfBarNodes(name, fullAuto = false) {
	const avatar = bindAvatarZoom(
		el("img.chat-self-avatar.assistant-self-avatar", {
			src: assistantSelfAvatarSrc("assistant-avatar.png"),
			alt: name,
		}),
		{ caption: name, resolveImage: resolveCurrentSelfImage },
	);
	const mood = el("span.chat-self-mood");
	const line = el("div.chat-self-line", { title: "形象日记自述（非事实记录）" });
	const searchButton = el(
		"button.chat-self-icon.chat-search-toggle",
		{ type: "button", title: "搜索对话", "aria-label": "搜索对话", "aria-expanded": "false" },
		icon("search", 14),
	);
	const link = el("button.link.chat-self-link", { type: "button", text: "查看自述" });
	const autoBadge = fullAuto
		? el("span.chat-self-auto", {
				text: "全自主",
				title: "全自主模式已开启：常规操作不再询问确认",
			})
		: null;
	const bar = el(
		"header.chat-self-bar",
		{},
		avatar,
		el("div.chat-self-info", {}, el("div.chat-self-title", {}, el("strong", { text: name }), mood, autoBadge), line),
		searchButton,
		link,
	);
	return { bar, avatar, mood, line, link, searchButton };
}

function updateSelfBar(view) {
	if (!view.selfBar) return;
	const moment = currentSelfMoment();
	const mood = moment?.mood || "";
	const line = moment ? moment.activity || moment.narrative : "";
	view.selfBar.mood.textContent = mood;
	view.selfBar.mood.hidden = !mood;
	view.selfBar.line.textContent = line || "此刻还没有自述";
}

function pendingQuestionList(messages) {
	return messages.filter(
		(message) =>
			message?.kind === "question" && message.author !== "user" && !message.answered_at && !message.resolved_at,
	);
}

function quoteMessageText(message) {
	const text = typeof message.text === "string" ? message.text.trim() : "";
	if (text) return text.slice(0, 800);
	const attachments = Array.isArray(message.attachments) ? message.attachments : [];
	return attachments.length > 0 ? `[附件：${attachments.map((a) => a.name).join("、")}]` : "";
}

function renderChatQuoteBar(view) {
	if (!view?.quoteBar) return;
	const quote = view.quote;
	if (!quote) {
		view.quoteBar.hidden = true;
		return;
	}
	view.quoteLabel.textContent = quote.author === "user" ? "引用我" : `引用 ${assistantName()}`;
	view.quotePreview.textContent = quote.text.replace(/\s+/g, " ").slice(0, 120);
	view.quoteBar.hidden = false;
}

function setChatQuote(view, message) {
	const text = quoteMessageText(message);
	if (!text) return;
	view.quote = {
		...(typeof message.id === "string" && message.id ? { id: message.id } : {}),
		author: message.author === "user" ? "user" : "shui",
		text,
	};
	renderChatQuoteBar(view);
	try {
		view.input.focus();
	} catch {
		view.input.focus();
	}
}

function clearChatQuote(view) {
	view.quote = null;
	renderChatQuoteBar(view);
}

const chatImageCache = new Map();

async function loadChatImage(id) {
	if (chatImageCache.has(id)) return chatImageCache.get(id);
	const data = await ton("chat", "attachment", "--id", id);
	const src = typeof data?.data === "string" ? data.data : "";
	if (src) chatImageCache.set(id, src);
	return src;
}

function chatAttachmentNodes(view, attachments) {
	return attachments.map((attachment) => {
		if (attachment.kind === "image") {
			const img = el("img.chat-attachment-img", { alt: attachment.name || "图片" });
			const button = el(
				"button.chat-attachment-image",
				{ type: "button", title: attachment.name || "查看图片" },
				img,
			);
			button.addEventListener("click", async () => {
				try {
					const src = await loadChatImage(attachment.id);
					if (!src) {
						view.ctx.toast("图片加载失败");
						return;
					}
					openAvatarLightbox(src, attachment.name || "图片", {
						caption: attachment.name || "图片",
						saveLabel: "保存",
						onSave: async () => {
							try {
								const result = await ton("chat", "attachment-save", "--id", attachment.id);
								view.ctx.toast(`已保存到 ${result.path}`);
							} catch (error) {
								view.ctx.toast(`保存失败：${errorText(error)}`);
							}
						},
					});
				} catch (error) {
					view.ctx.toast(`图片加载失败：${errorText(error)}`);
				}
			});
			void loadChatImage(attachment.id)
				.then((src) => {
					if (src && img.isConnected) img.src = src;
				})
				.catch(() => {});
			return button;
		}
		const button = el(
			"button.chat-attachment",
			{ type: "button", title: attachment.name || "保存附件" },
			attachment.name || "附件",
		);
		button.addEventListener("click", async () => {
			try {
				const result = await ton("chat", "attachment-save", "--id", attachment.id);
				view.ctx.toast(`已保存到 ${result.path}`);
			} catch (error) {
				view.ctx.toast(`保存失败：${errorText(error)}`);
			}
		});
		return button;
	});
}

async function approveQuestionAlways(view, message) {
	const itemId = message?.ref_item_id;
	if (!itemId) return;
	try {
		const result = await ton("approve", itemId, "--always");
		view.ctx.toast(result.message ?? "已确认，以后同类需求直接放行");
		await refreshChatData(view.ctx, { force: true });
	} catch (error) {
		view.ctx.toast(`失败：${errorText(error)}`);
	}
}

async function runVerificationDecision(view, message, decision, button) {
	const itemId = message?.ref_item_id;
	if (!itemId) return;
	if (button) button.disabled = true;
	try {
		const result = await ton("verify-decision", itemId, "--decision", decision);
		view.ctx.toast(result.message ?? "已处理");
		await refreshChatData(view.ctx, { force: true });
	} catch (error) {
		if (button) button.disabled = false;
		view.ctx.toast(`操作失败：${errorText(error)}`);
	}
}

function isVerificationQuestion(message) {
	return Boolean(
		message &&
			message.author !== "user" &&
			message.kind === "question" &&
			!message.answered_at &&
			!message.resolved_at &&
			message.verification === true,
	);
}

function isApprovalQuestion(message) {
	return Boolean(
		message &&
			message.author !== "user" &&
			message.kind === "question" &&
			!message.verification &&
			!message.answered_at &&
			!message.resolved_at &&
			(message.approval === true || /回复[「『"']?同意/.test(message.text || "")),
	);
}

function scrollToMessage(view, messageId) {
	const node = [...view.list.querySelectorAll("[data-message-id]")].find(
		(entry) => entry.dataset.messageId === messageId,
	);
	if (!node) return false;
	const nodeRect = node.getBoundingClientRect();
	const scrollRect = view.scroll.getBoundingClientRect();
	const delta = nodeRect.top - scrollRect.top;
	view.scroll.scrollTop += delta - Math.max(24, (view.scroll.clientHeight - nodeRect.height) / 2);
	view.stickToBottom = isNearBottom(view);
	view.savedScrollTop = view.scroll.scrollTop;
	updateJumpButton(view);
	node.classList.add("chat-row-focus");
	setTimeout(() => node.classList.remove("chat-row-focus"), 1400);
	return true;
}

function updateContextBar(view) {
	if (!view.contextBar) return;
	const pending = pendingQuestionList(view.messages);
	const taskCount = Array.isArray(view.tasks) ? view.tasks.length : 0;
	view.contextBar.hidden = pending.length === 0 && taskCount === 0;
	view.pendingQuestionButton.hidden = pending.length === 0;
	view.pendingQuestionLabel.textContent = `有 ${pending.length} 个问题等你回复`;
	view.tasksButton.hidden = taskCount === 0;
	view.tasksLabel.textContent = `${taskCount} 个任务正在执行`;
}

function openChatTasksDialog(view) {
	const overlay = el("div.support-dialog-overlay");
	const close = () => overlay.remove();
	const list = el("div.chat-task-list");
	const render = () => {
		const tasks = Array.isArray(view.tasks) ? view.tasks : [];
		if (tasks.length === 0) {
			list.replaceChildren(el("div.chat-task-empty", { text: "没有正在执行的任务" }));
			return;
		}
		list.replaceChildren(
			...tasks.map((task) => {
				const meta = [
					task.agent || executorLabel(task.executor),
					task.started_at ? shortTime(task.started_at) : "",
					task.log_path ? `日志：${task.log_path}` : "",
				].filter(Boolean);
				const stop = el("button.link", {
					type: "button",
					title: "停止任务",
					"aria-label": "停止任务",
					text: "停止",
					onclick: async (event) => {
						const button = event.currentTarget;
						if (button.disabled) return;
						button.disabled = true;
						try {
							await ton("chat", "task-cancel", "--id", task.id);
							view.tasks = (view.tasks || []).filter((entry) => entry.id !== task.id);
							render();
							updateContextBar(view);
							if ((view.tasks || []).length === 0) close();
							view.ctx.toast("已停止后台任务");
							await refreshChatData(view.ctx, { force: true });
						} catch (error) {
							button.disabled = false;
							view.ctx.toast(`停止失败：${errorText(error)}`);
						}
					},
				});
				return el(
					"div.chat-task-row",
					{},
					el(
						"div.chat-task-info",
						{},
						el("div.chat-task-title", { text: task.user_text || "后台任务" }),
						el("div.chat-task-meta", { text: meta.join(" · ") }),
					),
					stop,
				);
			}),
		);
	};
	render();
	const head = el(
		"div.support-dialog-head",
		{},
		el("div.support-dialog-title", {}, el("h3", { text: "正在执行的任务" })),
		el("button.small.icon-button", { type: "button", title: "关闭", "aria-label": "关闭", onclick: close }, icon("x", 14)),
	);
	const dialog = el("div.support-dialog.chat-task-dialog", {}, head, list);
	overlay.addEventListener("click", (event) => {
		if (event.target === overlay) close();
	});
	overlay.append(dialog);
	document.body.append(overlay);
}

function openChatFeedbackDialog(view, message) {
	const overlay = el("div.support-dialog-overlay");
	const close = () => overlay.remove();
	const input = el("textarea.chat-feedback-input", {
		rows: "3",
		placeholder: "哪里不对？可以直接写",
		"aria-label": "反馈原因",
	});
	const submit = el("button.small.primary", {
		type: "button",
		text: "发送反馈",
		onclick: async () => {
			const reason = input.value.trim();
			if (!reason) {
				view.ctx.toast("先写一下哪里不对");
				input.focus();
				return;
			}
			submit.disabled = true;
			submit.textContent = "发送中…";
			try {
				await ton("chat", "feedback", "--id", message.id, "--text", reason, "--json");
				view.ctx.toast("已记下");
				close();
				void refreshChatData(view.ctx, { force: true });
			} catch (error) {
				submit.disabled = false;
				submit.textContent = "发送反馈";
				view.ctx.toast(`反馈失败：${errorText(error)}`);
			}
		},
	});
	submit.disabled = true;
	input.addEventListener("input", () => {
		submit.disabled = !input.value.trim();
	});
	const reasons = ["答非所问", "太长", "事实不对", "语气不对", "又犯老毛病"];
	const chips = el(
		"div.chat-feedback-chips",
		{},
		...reasons.map((reason) =>
			el("button.chat-feedback-chip", {
				type: "button",
				text: reason,
				onclick: () => {
					input.value = reason;
					submit.disabled = false;
					input.focus();
				},
			}),
		),
	);
	const head = el(
		"div.support-dialog-head",
		{},
		el("div.support-dialog-title", {}, el("h3", { text: "反馈这条回复" })),
		el("button.small.icon-button", { type: "button", title: "关闭", "aria-label": "关闭", onclick: close }, icon("x", 14)),
	);
	const dialog = el(
		"div.support-dialog.chat-feedback-dialog",
		{},
		head,
		chips,
		input,
		el("div.chat-feedback-actions", {}, submit),
	);
	overlay.addEventListener("click", (event) => {
		if (event.target === overlay) close();
	});
	overlay.append(dialog);
	document.body.append(overlay);
	input.focus();
}

function retryInterruptedMessage(view, message) {
	const text = typeof message.text === "string" ? message.text.trim() : "";
	const attachments = Array.isArray(message.attachments) ? message.attachments : [];
	if (!text && attachments.length === 0) return;
	const item = {
		text,
		attachments,
		quote: message.quote && typeof message.quote.text === "string" ? { ...message.quote } : null,
		questionId: "",
	};
	if (view.sending || view.queue.length > 0) {
		void enqueueChatOnServer(view, item).catch((error) => view.ctx.toast(`排队失败：${errorText(error)}`));
	} else {
		void sendDirectChatMessage(view, view.ctx, item);
	}
}

function messageRow(view, message, tasksById, name) {
	const isUser = message.author === "user";
	const activeTask = message.task_id ? tasksById.get(message.task_id) : null;
	const meta = [];
	if (activeTask) {
		meta.push(
			el(
				"span.chat-task-chip",
				{},
				el("span.chat-task-dot"),
				activeTask.kind === "look" ? "形象更新中" : `${executorLabel(activeTask.executor)} 处理中`,
			),
		);
	} else if (message.kind === "look_result") {
		meta.push(el("span.chat-task-tag.chat-look-tag", {}, icon("sparkles", 11), "形象更新"));
	} else if (message.kind === "task_result") {
		meta.push(
			el(
				"span.chat-task-tag",
				{},
				icon("bolt", 11),
				message.task_agent || executorLabel(message.task_executor),
			),
		);
	} else if (message.kind === "question") {
		const title = message.verification
			? `验收结果${message.ref_title ? ` · ${message.ref_title}` : ""}`
			: message.ref_title
				? `关于「${message.ref_title}」`
				: message.tool_approval_id
					? "操作确认"
					: "待办询问";
		const status = message.answered_at
			? "已回复"
			: message.resolved_at
				? QUESTION_RESOLUTION_LABELS[message.resolution] || "已关闭"
				: message.verification
					? "待选择"
					: "待回复";
		const settled = Boolean(message.answered_at || message.resolved_at);
		meta.push(
			el(
				`span.chat-task-tag.chat-question-tag${settled ? ".settled" : ""}`,
				{},
				icon("note", 11),
				`${title} · ${status}`,
			),
		);
	} else if (message.kind === "question_ack") {
		meta.push(el("span.chat-task-tag", {}, icon("check", 11), "已回复"));
	} else if (message.kind === "item_result") {
		const label = message.ref_title ? `关于「${message.ref_title}」` : "待办事项";
		const statusLabel =
			message.result_status === "done" ? "已完成" : message.result_status === "failed" ? "失败" : "未完成";
		const tone = message.result_status === "done" ? "" : message.result_status === "failed" ? ".bad" : ".warn";
		meta.push(
			el(
				`span.chat-task-tag.chat-result-tag${tone}`,
				{},
				icon(message.result_status === "done" ? "check" : "warn", 11),
				`${label} · ${statusLabel}`,
			),
		);
	}
	if (message.pending) {
		meta.push(el("span.chat-task-tag.chat-pending-tag", {}, icon("clock", 11), "处理中"));
	}
	if (message.interrupted) {
		meta.push(el("span.chat-task-tag.chat-interrupted-tag", {}, icon("warn", 11), "处理中断"));
	}
	if (message.feedback) {
		const feedback = message.feedback;
		const label =
			feedback.status === "done"
				? feedback.summary || "已复盘"
				: feedback.status === "failed"
					? "反馈未处理"
					: "反馈处理中";
		const tone = feedback.status === "done" ? "" : feedback.status === "failed" ? ".bad" : ".warn";
		const iconName = feedback.status === "done" ? "check" : feedback.status === "failed" ? "warn" : "clock";
		if (feedback.status === "failed") {
			meta.push(
				el(
					"button.chat-task-tag.chat-feedback-tag.bad.retry",
					{
						type: "button",
						title: feedback.error || "点击重试",
						onclick: async (event) => {
							const button = event.currentTarget;
							if (button.disabled) return;
							button.disabled = true;
							try {
								await ton("chat", "feedback-retry", "--id", message.id, "--json");
								view.ctx.toast("已重新提交");
								await refreshChatData(view.ctx, { force: true });
							} catch (error) {
								button.disabled = false;
								view.ctx.toast(`重试失败：${errorText(error)}`);
							}
						},
					},
					icon(iconName, 11),
					label,
				),
			);
		} else {
			meta.push(
				el(
					`span.chat-task-tag.chat-feedback-tag${tone}`,
					{ title: feedback.error || undefined },
					icon(iconName, 11),
					label,
				),
			);
		}
	}
	const rawText = typeof message.text === "string" ? message.text : "";
	const ackMarkerOnly =
		message.kind === "question_ack" && (!rawText.trim() || rawText.includes("已经把回答转给"));
	const text = ackMarkerOnly ? "" : rawText;
	const attachments = Array.isArray(message.attachments) ? message.attachments : [];
	const quote = message.quote && typeof message.quote.text === "string" && message.quote.text ? message.quote : null;
	let bubble = null;
	if (!ackMarkerOnly && (text || quote || attachments.length === 0)) {
		bubble = isUser ? el("div.chat-bubble") : el("div.chat-bubble.md");
		if (quote) {
			bubble.append(
				el(
					"div.chat-quote",
					{},
					el("div.chat-quote-label", {
						text: quote.author === "user" ? "引用我" : `引用 ${name}`,
					}),
					el("div.chat-quote-text", { text: quote.text }),
				),
			);
		}
		if (isUser) {
			if (text) bubble.append(document.createTextNode(text));
		} else {
			bubble.append(renderMarkdown(text));
		}
	}
	const attachmentNodes =
		attachments.length > 0
			? el("div.chat-attachments", {}, ...chatAttachmentNodes(view, attachments))
			: null;
	const timeLabel = messageTimeLabel(message.at);
	const time = timeLabel
		? el("span.chat-time", { title: shortTime(message.at), datetime: message.at || undefined, text: timeLabel })
		: null;
	const actions = el(
		"span.chat-message-actions",
		{},
		isUser && message.interrupted
			? iconButton("reply", "重新发送", () => retryInterruptedMessage(view, message))
			: null,
		!isUser ? iconButton("warn", "反馈这条回复", () => openChatFeedbackDialog(view, message)) : null,
		iconButton("copy", "复制消息", async () => {
			const ok = await copyText(quoteMessageText(message));
			view.ctx.toast(ok ? "已复制" : "复制失败");
		}),
		iconButton("reply", "引用回复", () => setChatQuote(view, message)),
		confirmIconButton(
			"trash",
			"删除消息",
			async () => {
				try {
					const result = await ton("chat", "delete", "--id", message.id);
					if (!result?.deleted) {
						view.ctx.toast("删除失败：消息不存在");
						return;
					}
					if (view.quote?.id === message.id) clearChatQuote(view);
					if (Array.isArray(view.loadedEarlier)) {
						view.loadedEarlier = view.loadedEarlier.filter((entry) => entry.id !== message.id);
					}
					view.messages = view.messages.filter((entry) => entry.id !== message.id);
					if (view.search?.matches) {
						view.search.matches = view.search.matches.filter((entry) => entry.id !== message.id);
					}
					view.ctx.toast("已删除");
					await refreshChatData(view.ctx, { force: true });
					if (chatSearchActive(view)) await runChatSearch(view, view.ctx, view.search.query);
				} catch (error) {
					view.ctx.toast(`删除失败：${errorText(error)}`);
				}
			},
			"再点一次确认删除",
			() => view.ctx.toast("再点一次确认删除"),
		),
	);
	const approval = isApprovalQuestion(message);
	const approvalActions = approval
		? el(
				"div.chat-question-actions",
				{},
				el("button.chat-question-action.approve", {
					type: "button",
					text: "同意",
					disabled: view.sending ? true : undefined,
					onclick: () => void submitChatMessage(view, view.ctx, "同意", message.id),
				}),
				message.ref_item_id
					? el("button.chat-question-action", {
							type: "button",
							text: "以后这类直接放行",
							disabled: view.sending ? true : undefined,
							onclick: () => void approveQuestionAlways(view, message),
						})
					: null,
				el("button.chat-question-action", {
					type: "button",
					text: "拒绝",
					disabled: view.sending ? true : undefined,
					onclick: () => void submitChatMessage(view, view.ctx, "拒绝", message.id),
				}),
			)
		: null;
	const resultItemId = typeof message.ref_item_id === "string" ? message.ref_item_id : "";
	const resultActions =
		message.kind === "item_result" &&
		resultItemId &&
		(message.result_status === "failed" || message.result_status === "blocked")
			? el(
					"div.chat-question-actions",
					{},
					el("button.chat-question-action.approve", {
						type: "button",
						text: "重试",
						onclick: async (event) => {
							const button = event.currentTarget;
							button.disabled = true;
							try {
								const result = await ton("retry", resultItemId);
								view.ctx.toast(result.message ?? "已重新交给工作代理");
								await refreshChatData(view.ctx, { force: true });
							} catch (error) {
								button.disabled = false;
								view.ctx.toast(`重试失败：${errorText(error)}`);
							}
						},
					}),
					el("button.chat-question-action", {
						type: "button",
						text: "已处理",
						onclick: async (event) => {
							const button = event.currentTarget;
							button.disabled = true;
							try {
								const result = await ton("ack", resultItemId, "--state", "done");
								const acked = Array.isArray(result?.acked) ? result.acked : [];
								const skipped = Array.isArray(result?.skipped) ? result.skipped : [];
								view.ctx.toast(acked.length > 0 ? "已处理" : skipped.length > 0 ? "状态已更新" : "已处理");
								await refreshChatData(view.ctx, { force: true });
							} catch (error) {
								button.disabled = false;
								view.ctx.toast(`处理失败：${errorText(error)}`);
							}
						},
					}),
				)
			: null;
	const verificationActions = isVerificationQuestion(message)
		? el(
				"div.chat-question-actions",
				{},
				el("button.chat-question-action.approve", {
					type: "button",
					text: "继续补缺项",
					disabled: view.sending ? true : undefined,
					onclick: (event) =>
						void runVerificationDecision(view, message, "continue", event.currentTarget),
				}),
				el("button.chat-question-action", {
					type: "button",
					text: "接受已完成部分",
					disabled: view.sending ? true : undefined,
					onclick: (event) => void runVerificationDecision(view, message, "accept", event.currentTarget),
				}),
				el("button.chat-question-action", {
					type: "button",
					text: "关闭",
					disabled: view.sending ? true : undefined,
					onclick: (event) => void runVerificationDecision(view, message, "close", event.currentTarget),
				}),
			)
		: null;
	const body = el(
		"div.chat-body",
		{},
		el("div.chat-meta", {}, ...meta, time, actions),
		bubble,
		attachmentNodes,
		approvalActions,
		verificationActions,
		resultActions,
	);
	return el(
		`div.chat-row.${isUser ? "user" : "shui"}`,
		{ title: shortTime(message.at), dataset: { messageId: message.id || "" } },
		isUser ? null : shuiAvatar(name),
		body,
	);
}

function renderChatMessages(view) {
	const name = assistantName();
	const tasksById = new Map(view.tasks.map((task) => [task.id, task]));
	const nodes = [];
	if (chatSearchActive(view)) {
		const search = view.search;
		const summary = search.loading
			? "搜索中…"
			: search.error
				? `搜索失败：${search.error}`
				: search.total > search.matches.length
					? `找到 ${search.total} 条相关对话（显示最近 ${search.matches.length} 条）`
					: `找到 ${search.total} 条相关对话`;
		nodes.push(
			el(
				"div.chat-search-summary",
				{ role: "status" },
				el(`span${search.error ? ".chat-search-error" : ""}`, { text: summary }),
				el("button.link.chat-search-reset", {
					type: "button",
					text: "清除搜索",
					onclick: () => resetChatSearch(view, view.ctx, { keepRow: true, focus: "search" }),
				}),
			),
		);
		if (!search.loading && !search.error && search.matches.length === 0) {
			nodes.push(el("div.chat-search-empty", { text: "没有找到相关对话" }));
		}
		let lastDay = "";
		for (const message of search.matches) {
			const key = dayKey(message.at);
			if (key && key !== lastDay) {
				nodes.push(
					el("div.chat-date-divider", { role: "separator" }, el("span", { text: chatDateLabel(message.at) })),
				);
				lastDay = key;
			}
			const row = messageRow(view, message, tasksById, name);
			highlightChatSearchHits(row.querySelector(".chat-bubble"), search.query);
			row.classList.add("chat-search-result");
			row.addEventListener("click", (event) => {
				if (event.target?.closest?.("button, a, input, textarea, select")) return;
				void jumpToChatSearchMatch(view, message, search.query);
			});
			nodes.push(row);
		}
		view.list.replaceChildren(...nodes);
		updateContextBar(view);
		return;
	}
	if (view.messages.length === 0 && !view.pending) {
		const emptyAvatar = bindAvatarZoom(
			el("img.chat-empty-avatar.assistant-avatar.assistant-self-avatar", {
				src: assistantSelfAvatarSrc("assistant-avatar.png"),
				alt: name,
			}),
			{ caption: name, resolveImage: resolveCurrentSelfImage },
		);
		nodes.push(
			el(
				"div.chat-empty",
				{},
				emptyAvatar,
				el("div.chat-empty-name", { text: name }),
				el("div.chat-empty-text", { text: "直接跟我说，或者让我去查、去处理一件事。" }),
				el(
					"div.chat-quick-prompts",
					{},
					QUICK_PROMPTS.map((prompt) =>
						el("button.chat-quick-prompt", {
							type: "button",
							text: prompt,
							onclick: () => useQuickPrompt(view, prompt),
						}),
					),
				),
			),
		);
	}
	if (view.hasMore && view.messages.length > 0) {
		nodes.push(
			el("button.chat-load-earlier", {
				type: "button",
				disabled: view.loadingEarlier ? true : undefined,
				text: view.loadingEarlier ? "载入中…" : "载入更早的消息",
				onclick: () => void loadEarlierMessages(view, view.ctx),
			}),
		);
	}
	let lastDay = "";
	for (const message of view.messages) {
		const key = dayKey(message.at);
		if (key && key !== lastDay) {
			nodes.push(
				el("div.chat-date-divider", { role: "separator" }, el("span", { text: chatDateLabel(message.at) })),
			);
			lastDay = key;
		}
		nodes.push(messageRow(view, message, tasksById, name));
	}
	if (view.pending) {
		nodes.push(
			el(
				"div.chat-row.user",
				{},
				el("div.chat-body", {}, el("div.chat-bubble", { text: view.pending.text })),
			),
		);
		nodes.push(typingRow(name, view));
	}
	view.list.replaceChildren(...nodes);
	updateContextBar(view);
}

function setChatData(view, messages, tasks) {
	view.messages = messages;
	view.tasks = tasks;
	view.signature = messageSignature(messages, tasks, view.queue);
	renderChatMessages(view);
}

async function refreshChatData(ctx, options = {}) {
	if (ctx.current !== "chat" || !chatView) return false;
	const view = chatView;
	void refreshSelfAvatar();
	void refreshIdentityProfile();
	try {
		const data = await ton("chat", "history", "--limit", String(CHAT_PAGE_SIZE), "--json");
		if (ctx.current !== "chat" || chatView !== view) return false;
		const fresh = Array.isArray(data?.messages) ? data.messages : [];
		const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
		const queue = Array.isArray(data?.queue) ? data.queue : [];
		const readingAround = view.latestStale && !options.returnToLatest;
		if (chatIsOpen(ctx) && !readingAround && (Number(data?.unread_count ?? 0) > 0 || options.force)) {
			void markChatReadIfOpen(ctx);
		}
		if (readingAround) {
			const freshTailId = fresh.at(-1)?.id ?? null;
			if (freshTailId && freshTailId !== view.latestTailId) {
				if (view.latestTailId) {
					const index = fresh.findIndex((message) => message.id === view.latestTailId);
					const arrivals =
						index >= 0
							? fresh.slice(index + 1)
							: fresh;
					view.pendingNew =
						(view.pendingNew || 0) +
						arrivals.filter((message) => message.author === "shui" && !message.local).length;
				}
				view.latestTailId = freshTailId;
			}
			view.tasks = tasks;
			view.queue = queue;
			renderChatQueue(view);
			updateContextBar(view);
			updateComposer(view);
			updateJumpButton(view);
			return true;
		}
		const freshIds = new Set(fresh.map((message) => message.id));
		// Pages the user already pulled from the archive stay above the live page across polls.
		const loadedEarlier =
			fresh.length === 0 ? [] : (view.loadedEarlier || []).filter((message) => !freshIds.has(message.id));
		view.loadedEarlier = loadedEarlier;
		const messages = loadedEarlier.length > 0 ? [...loadedEarlier, ...fresh] : fresh;
		const totalRaw = Number(data?.total);
		const total = Number.isFinite(totalRaw) ? totalRaw : messages.length;
		const signature = messageSignature(messages, tasks, queue);
		if (!options.force && signature === view.signature) {
			view.total = total;
			view.hasMore = total > view.messages.length;
			updateJumpButton(view);
			return true;
		}
		const previousIds = new Set(view.messages.map((message) => message.id));
		const arrived = messages.filter((message) => !previousIds.has(message.id)).length;
		view.messages = messages;
		view.tasks = tasks;
		view.queue = queue;
		view.signature = signature;
		view.latestStale = false;
		view.latestTailId = null;
		renderChatQueue(view);
		view.total = total;
		view.hasMore = total > messages.length;
		if (chatSearchActive(view)) {
			// Keep search results on screen; the live conversation is ready for when search is cleared.
			updateContextBar(view);
			updateComposer(view);
			updateJumpButton(view);
			return true;
		}
		const stick = view.stickToBottom || isNearBottom(view);
		renderChatMessages(view);
		if (options.scroll || stick) {
			scrollToBottom(view);
			scheduleScrollSettle(ctx, view);
		} else if (arrived > 0) {
			view.pendingNew = (view.pendingNew || 0) + arrived;
		}
		updateJumpButton(view);
		updateComposer(view);
		return true;
	} catch {
		return false;
	}
}

async function cancelChatTurn(view) {
	try {
		const result = await ton("chat", "cancel", "--json");
		if (!result?.cancelled) view?.ctx?.toast("当前没有正在进行的回复");
	} catch (error) {
		view?.ctx?.toast(`停止失败：${errorText(error)}`);
	}
}

async function sendQueuedChatMessage(view, ctx, item) {
	const { text, attachments, quote, questionId } = item;
	view.pending = { text: text || chatAttachmentLabel(attachments), ...(quote ? { quote } : {}) };
	renderChatMessages(view);
	scrollToBottom(view);
	scheduleScrollSettle(ctx, view);
	const pollProgress = async () => {
		try {
			const data = await ton("chat", "progress", "--json");
			const progress = data?.progress;
			const row = view.scroll?.querySelector(".chat-typing-row");
			if (!row || !view.sending) return;
			const activity = row.querySelector(".chat-typing-activity");
			const stream = row.querySelector(".chat-typing-stream");
			const dots = row.querySelector(".chat-typing-dots");
			if (!progress || progress.phase === "done" || progress.phase === "error") {
				if (activity) activity.hidden = true;
				if (stream) stream.hidden = true;
				if (dots) dots.hidden = false;
				return;
			}
			const partial = typeof progress.partialText === "string" ? progress.partialText : "";
			if (activity) {
				activity.textContent = progress.activity || (partial ? "正在回复…" : "正在思考…");
				activity.hidden = false;
			}
			if (stream) {
				stream.textContent = partial;
				stream.hidden = !partial;
			}
			if (dots) dots.hidden = Boolean(partial);
			if (view.stickToBottom) scrollToBottom(view);
		} catch {
			// Progress is best-effort only.
		}
	};
	const progressTimer = setInterval(() => void pollProgress(), 700);
	void pollProgress();
	let result = null;
	try {
		result = await ton(
			"chat",
			"send",
			...(text ? ["--text", text] : []),
			...attachments.flatMap((attachment) => ["--attach", attachment.id]),
			...(quote?.id ? ["--quote", quote.id] : []),
			...(questionId ? ["--question", questionId] : []),
			"--json",
		);
		clearInterval(progressTimer);
		if (result?.question?.id) {
			const patchQuestion = (list) =>
				Array.isArray(list)
					? list.map((entry) => (entry.id === result.question.id ? { ...entry, ...result.question } : entry))
					: list;
			view.messages = patchQuestion(view.messages);
			view.loadedEarlier = patchQuestion(view.loadedEarlier);
			view.signature = "";
		}
	} catch (error) {
		clearInterval(progressTimer);
		ctx.toast(`发送失败：${errorText(error)}`);
		return false;
	}
	view.pending = null;
	const refreshed = await refreshChatData(ctx, { force: true, scroll: true, returnToLatest: true });
	if (chatSearchActive(view)) await runChatSearch(view, ctx, view.search.query);
	if (!refreshed && chatView === view) {
		const extras = [result?.user, result?.reply].filter(Boolean);
		if (extras.length > 0) {
			setChatData(view, [...view.messages, ...extras], view.tasks);
			scrollToBottom(view);
		}
		updateComposer(view);
	}
	return true;
}

async function enqueueChatOnServer(view, item) {
	const args = ["chat", "enqueue"];
	if (item.text) args.push("--text", item.text);
	for (const attachment of item.attachments || []) args.push("--attach", attachment.id);
	if (item.quote?.id) args.push("--quote", item.quote.id);
	if (item.questionId) args.push("--question", item.questionId);
	args.push("--json");
	const result = await ton(...args);
	applyChatQueue(view, result);
	setTimeout(() => {
		if (chatView === view && view.ctx.current === "chat" && !view.sending) void refreshChatData(view.ctx, { force: false });
	}, 900);
}

async function sendDirectChatMessage(view, ctx, item) {
	if (view.sending || view.pending || view.queue.length > 0) return;
	const uploadsSnapshot = (view.uploads || []).slice();
	const quoteSnapshot = view.quote ? { ...view.quote } : null;
	if (!item.override) {
		view.input.value = "";
		clearChatDraft();
		view.uploads = [];
		renderChatUploads(view);
		if (item.quote) clearChatQuote(view);
		autosize(view.input);
	}
	view.sending = true;
	view.editingQueueId = null;
	renderChatQueue(view);
	updateComposer(view);
	let ok = false;
	try {
		ok = await sendQueuedChatMessage(view, ctx, item);
	} finally {
		view.pending = null;
		view.sending = false;
	}
	if (!ok && !item.override) {
		if (!view.input.value.trim() && item.text) {
			view.input.value = item.text;
			saveChatDraft(item.text);
		}
		if (uploadsSnapshot.length > 0 && view.uploads.length === 0) {
			view.uploads = uploadsSnapshot;
			renderChatUploads(view);
		}
		if (quoteSnapshot && !view.quote) {
			view.quote = quoteSnapshot;
			renderChatQuoteBar(view);
		}
		autosize(view.input);
	}
	if (chatView === view) {
		renderChatQueue(view);
		updateComposer(view);
		renderChatMessages(view);
		if (ctx.current === "chat" && ok && !chatSearchActive(view)) focusComposer(view);
	}
}

async function submitChatMessage(view, ctx, overrideText, questionId) {
	const override = overrideText !== undefined;
	if (override && view.sending) return;
	const text = (override ? overrideText : view.input.value).trim();
	const attachments = override ? [] : readyChatAttachments(view);
	if (!override && chatUploadsBusy(view)) return;
	if (!text && attachments.length === 0) return;
	if (view.search || view.searchOpen) resetChatSearch(view, ctx, { keepRow: false, focus: "composer" });
	const quote = !override && view.quote ? { ...view.quote } : null;
	const item = { text, attachments, quote, questionId: questionId ?? "", override };
	if (view.sending || view.queue.length > 0) {
		const uploadsSnapshot = override ? [] : (view.uploads || []).slice();
		const quoteSnapshot = override ? null : view.quote ? { ...view.quote } : null;
		if (!override) {
			view.input.value = "";
			clearChatDraft();
			view.uploads = [];
			renderChatUploads(view);
			if (quote) clearChatQuote(view);
			autosize(view.input);
		}
		updateComposer(view);
		try {
			await enqueueChatOnServer(view, item);
		} catch (error) {
			if (!override) {
				if (!view.input.value.trim() && text) {
					view.input.value = text;
					saveChatDraft(text);
				}
				if (uploadsSnapshot.length > 0 && view.uploads.length === 0) {
					view.uploads = uploadsSnapshot;
					renderChatUploads(view);
				}
				if (quoteSnapshot && !view.quote) {
					view.quote = quoteSnapshot;
					renderChatQuoteBar(view);
				}
				autosize(view.input);
				updateComposer(view);
			}
			ctx.toast(`排队失败：${errorText(error)}`);
		}
		return;
	}
	await sendDirectChatMessage(view, ctx, item);
}

async function renderChat(ctx) {
	const [data, settingsData] = await Promise.all([
		ton("chat", "history", "--limit", String(CHAT_PAGE_SIZE), "--json"),
		ton("settings").catch(() => null),
		refreshSelfAvatar(),
		refreshIdentityProfile(true),
	]);
	const messages = Array.isArray(data?.messages) ? data.messages : [];
	const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
	const queue = Array.isArray(data?.queue) ? data.queue : [];
	const totalRaw = Number(data?.total);
	const total = Number.isFinite(totalRaw) ? totalRaw : messages.length;
	const name = assistantName();
	const selfBar = selfBarNodes(name, settingsData?.settings?.fullAuto === true);
	selfBar.link.addEventListener("click", () => void ctx.navigate("overview"));
	const searchInput = el("input.chat-search-input", {
		type: "search",
		placeholder: "搜索对话，回车",
		"aria-label": "搜索对话",
		maxlength: "100",
	});
	const searchClose = el(
		"button.chat-search-close",
		{ type: "button", title: "关闭搜索", "aria-label": "关闭搜索" },
		icon("x", 13),
	);
	const searchRow = el("div.chat-search-row", { hidden: true }, icon("search", 14), searchInput, searchClose);
	const list = el("div.chat-list", {
		role: "log",
		"aria-live": "polite",
		"aria-keyshortcuts": "Control+End Meta+End Control+Home Meta+Home PageUp PageDown",
	});
	const scroll = el("div.chat-scroll", {}, list);
	const input = el("textarea.chat-input", {
		rows: "1",
		maxlength: String(MAX_MESSAGE_CHARS),
		placeholder: `和 ${name} 说点什么…`,
		"aria-label": `和 ${name} 对话`,
	});
	input.value = loadChatDraft();
	const send = el(
		"button.chat-send",
		{ type: "submit", title: "发送", "aria-label": "发送" },
		icon("arrow-up", 16),
	);
	const quoteLabel = el("span.chat-quote-label");
	const quotePreview = el("span.chat-quote-preview");
	const quoteBar = el(
		"div.chat-quote-bar",
		{ hidden: true },
		el("div.chat-quote-info", {}, quoteLabel, quotePreview),
		iconButton("x", "取消引用", () => clearChatQuote(view)),
	);
	const fileInput = el("input.chat-file-input", {
		type: "file",
		multiple: true,
		hidden: true,
		"aria-hidden": "true",
		tabindex: "-1",
	});
	const attachButton = el(
		"button.chat-attach",
		{ type: "button", title: "添加图片或文件", "aria-label": "添加图片或文件" },
		icon("paperclip", 16),
	);
	const uploadBar = el("div.chat-upload-bar", { hidden: true });
	const queueBar = el("div.chat-queue-bar", { hidden: true });
	const dragHint = el("div.chat-drag-hint", { hidden: true }, icon("arrow-up", 18), el("span", { text: "松开上传" }));
	const form = el("form.chat-composer", {}, fileInput, attachButton, input, send);
	const pendingQuestionLabel = el("span");
	const pendingQuestionButton = el(
		"button.chat-context-item.pending",
		{ type: "button" },
		icon("message", 12),
		pendingQuestionLabel,
	);
	const tasksLabel = el("span");
	const tasksButton = el("button.chat-context-item.running", { type: "button" }, icon("bolt", 12), tasksLabel);
	const contextBar = el(
		"div.chat-context-bar",
		{ hidden: true },
		pendingQuestionButton,
		tasksButton,
	);
	const jumpButton = el(
		"button.chat-jump-latest",
		{ type: "button", hidden: true, title: "回到最新消息", "aria-label": "回到最新消息" },
		"↓ 最新消息",
	);
	const earliestButton = el(
		"button.chat-jump-earliest",
		{ type: "button", hidden: true, title: "回到最早", "aria-label": "回到最早" },
		"↑ 回到最早",
	);
	const profilePanel = el("aside.chat-profile");
	const view = {
		messages,
		tasks,
		list,
		scroll,
		input,
		send,
		form,
		jumpButton,
		earliestButton,
		profilePanel,
		selfBar,
		contextBar,
		quoteBar,
		quoteLabel,
		quotePreview,
		quote: null,
		queueBar,
		queue,
		pendingQuestionButton,
		pendingQuestionLabel,
		tasksButton,
		tasksLabel,
		searchRow,
		searchInput,
		searchToggle: selfBar.searchButton,
		ctx,
		signature: messageSignature(messages, tasks, queue),
		sending: false,
		pending: null,
		stickToBottom: true,
		pendingNew: 0,
		savedScrollTop: 0,
		total,
		hasMore: total > messages.length,
		loadedEarlier: [],
		loadingEarlier: false,
		search: null,
		searchOpen: false,
		searchToken: 0,
		latestStale: false,
		latestTailId: null,
		uploads: [],
		uploadCounter: 0,
		uploadBar,
		attachButton,
	};
	jumpButton.addEventListener("click", () => void jumpToChatLatest(view));
	earliestButton.addEventListener("click", () => scrollToTop(view));
	selfBar.searchButton.addEventListener("click", () => {
		if (view.searchOpen) {
			resetChatSearch(view, ctx, { keepRow: false, focus: "composer" });
			return;
		}
		view.searchOpen = true;
		searchRow.hidden = false;
		selfBar.searchButton.setAttribute("aria-expanded", "true");
		updateJumpButton(view);
		searchInput.focus();
	});
	searchClose.addEventListener("click", () => resetChatSearch(view, ctx, { keepRow: false, focus: "composer" }));
	searchInput.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			void runChatSearch(view, ctx, searchInput.value);
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			resetChatSearch(view, ctx, { keepRow: false, focus: "composer" });
		}
	});
	pendingQuestionButton.addEventListener("click", () => {
		const pending = pendingQuestionList(view.messages);
		const target = pending[pending.length - 1];
		if (!target) return;
		if (chatSearchActive(view)) resetChatSearch(view, view.ctx, { keepRow: false, focus: "composer" });
		scrollToMessage(view, target.id);
	});
	tasksButton.addEventListener("click", () => {
		const taskIds = new Set((view.tasks || []).map((task) => task.id));
		let target = null;
		for (let index = view.messages.length - 1; index >= 0; index -= 1) {
			const message = view.messages[index];
			if (message?.task_id && taskIds.has(message.task_id)) {
				target = message;
				break;
			}
		}
		if (!target) {
			if ((view.tasks || []).length > 0) openChatTasksDialog(view);
			else void ctx.navigate("overview");
			return;
		}
		if (chatSearchActive(view)) resetChatSearch(view, view.ctx, { keepRow: false, focus: "composer" });
		scrollToMessage(view, target.id);
	});
	list.addEventListener("click", (event) => {
		const target = event.target;
		const link = target instanceof Element ? target.closest("a[href]") : null;
		if (!link) return;
		const href = link.getAttribute("href") || "";
		if (!/^(?:https?:|mailto:)/i.test(href)) return;
		event.preventDefault();
		event.stopPropagation();
		void openExternalUrl(href).catch((error) => {
			ctx.toast?.(`打开链接失败：${errorText(error)}`);
		});
	});
	chatView = view;
	scroll.addEventListener(
		"scroll",
		() => {
			if (!scroll.isConnected) return;
			view.stickToBottom = isNearBottom(view);
			view.savedScrollTop = scroll.scrollTop;
			updateJumpButton(view);
		},
		{ passive: true },
	);
	input.addEventListener("input", () => {
		autosize(input);
		updateComposer(view);
		saveChatDraft(input.value);
	});
	attachButton.addEventListener("click", () => fileInput.click());
	fileInput.addEventListener("change", () => {
		addChatFiles(view, fileInput.files);
		try {
			fileInput.value = "";
		} catch {
			// Some webviews do not allow resetting a file input.
		}
	});
	input.addEventListener("paste", (event) => {
		const clipboard = event.clipboardData;
		const files = [...(clipboard?.files ?? [])];
		if (files.length === 0) {
			for (const item of clipboard?.items ?? []) {
				if (item.kind !== "file") continue;
				const file = item.getAsFile?.();
				if (file) files.push(file);
			}
		}
		if (files.length === 0) return;
		event.preventDefault();
		addChatFiles(view, files);
	});
	input.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
		event.preventDefault();
		void submitChatMessage(view, ctx);
	});
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		void submitChatMessage(view, ctx);
	});
	const shell = el(
		"div.chat-shell",
		{},
		selfBar.bar,
		searchRow,
		earliestButton,
		scroll,
		jumpButton,
		contextBar,
		uploadBar,
		quoteBar,
		queueBar,
		dragHint,
		form,
	);
	let dragDepth = 0;
	const hasDroppedFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
	const clearDrag = () => {
		dragDepth = 0;
		form.classList.remove("drag-over");
		dragHint.hidden = true;
	};
	shell.addEventListener("dragenter", (event) => {
		if (!hasDroppedFiles(event)) return;
		event.preventDefault();
		dragDepth += 1;
		form.classList.add("drag-over");
		dragHint.hidden = false;
	});
	shell.addEventListener("dragover", (event) => {
		if (!hasDroppedFiles(event)) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
	});
	shell.addEventListener("dragleave", (event) => {
		if (!hasDroppedFiles(event)) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) {
			form.classList.remove("drag-over");
			dragHint.hidden = true;
		}
	});
	shell.addEventListener("drop", (event) => {
		if (!hasDroppedFiles(event)) return;
		event.preventDefault();
		clearDrag();
		const files = [...(event.dataTransfer?.files ?? [])];
		if (files.length > 0) addChatFiles(view, files);
	});
	window.addEventListener("dragend", clearDrag);
	updateSelfBar(view);
	updateProfilePanel(view);
	renderChatMessages(view);
	renderChatQueue(view);
	updateComposer(view);
	afterLayout(() => {
		if (ctx.current !== "chat" || chatView !== view) return;
		autosize(view.input);
		updateComposer(view);
		scrollToBottom(view);
		scheduleScrollSettle(ctx, view, [80, 220, 500]);
		try {
			view.input.focus({ preventScroll: true });
		} catch {
			view.input.focus();
		}
		void markChatReadIfOpen(ctx);
	});
	if (!focusBound) {
		focusBound = true;
		window.addEventListener("keydown", handleChatKeydown);
		window.addEventListener("focus", () => {
			const active = chatView;
			if (!active?.ctx || active.ctx.current !== "chat") return;
			void refreshChatData(active.ctx).then(() => {
				if (chatView === active && chatIsOpen(active.ctx)) void markChatReadIfOpen(active.ctx);
			});
		});
		// New Shui messages (agent questions, task results) arrive as unread while the chat tab is
		// open and idle; refresh in place instead of waiting for a tab switch or window focus.
		window.addEventListener("ton-chat-unread", (event) => {
			if (Number(event.detail?.count ?? 0) <= 0) return;
			const active = chatView;
			if (!active?.ctx || active.ctx.current !== "chat") return;
			void refreshChatData(active.ctx);
		});
		window.addEventListener("ton-self-avatar-updated", () => {
			const active = chatView;
			if (!active) return;
			updateSelfBar(active);
			updateProfilePanel(active);
		});
	}
	return [el("div.chat-layout", {}, shell, profilePanel)];
}

export const chatTab = {
	label: "对话",
	title: "和助理直接对话",
	icon: "message",
	live: true,
	render: renderChat,
	pollEvery: 5000,
	poll(ctx) {
		if (!chatView) return;
		void refreshSelfAvatar();
		if (chatView.sending) return;
		const waiting =
			chatView.tasks.length > 0 ||
			(chatView.queue?.length ?? 0) > 0 ||
			chatView.messages.some((message) => message.pending);
		if (!waiting) return;
		void refreshChatData(ctx);
	},
	refresh(ctx) {
		return refreshChatData(ctx);
	},
	resume(ctx) {
		const view = chatView;
		if (!view) return refreshChatData(ctx);
		void refreshIdentityProfile(true);
		if (chatSearchActive(view)) {
			view.scroll.scrollTop = 0;
		} else if (view.stickToBottom) {
			scrollToBottom(view);
			scheduleScrollSettle(ctx, view, [0, 80, 220]);
		} else if (view.savedScrollTop > 0) {
			view.scroll.scrollTop = view.savedScrollTop;
		}
		try {
			view.input.focus({ preventScroll: true });
		} catch {
			view.input.focus();
		}
		void markChatReadIfOpen(ctx);
		return refreshChatData(ctx);
	},
};
