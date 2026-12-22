// Chat tab: direct conversation with Shui. Shui answers in her own voice; when something
// needs real work she hands it to Ton Agent / Work Agent in the background and the result
// lands back in the same conversation.

import {
	assistantAvatarSrc,
	assistantName,
	assistantSelfAvatarSrc,
	bindAvatarZoom,
	currentSelfMoment,
	el,
	errorText,
	refreshSelfAvatar,
	resolveCurrentSelfImage,
	shortTime,
	ton,
} from "../../common.js";
import { icon } from "../../icons.js";
import { renderMarkdown } from "../../markdown.js";

const MAX_MESSAGE_CHARS = 2000;
const QUICK_PROMPTS = ["看看现在有什么要处理的", "最近有什么事没回？", "总结一下今天的进展"];
const QUESTION_RESOLUTION_LABELS = {
	approved: "已批准",
	rejected: "已拒绝",
	closed: "已关闭",
	deleted: "已删除",
};
/** Current chat DOM; polling and focus refresh update it in place without wiping the draft. */
let chatView = null;
let focusBound = false;
let identityProfile = null;
let identityLoadedAt = 0;
let identityLoading = false;

function executorLabel(executor) {
	return executor === "work" ? "Work Agent" : "Ton Agent";
}

function messageSignature(messages, tasks) {
	const messagePart = messages.map((message) => `${message.id}:${message.author}`).join(",");
	const taskPart = tasks.map((task) => `${task.id}:${task.status}`).join(",");
	return `${messagePart}|${taskPart}`;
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

function updateJumpButton(view) {
	const button = view.jumpButton;
	if (button) {
		if (view.stickToBottom) {
			view.pendingNew = 0;
			button.hidden = true;
		} else {
			button.hidden = false;
			button.textContent = view.pendingNew > 0 ? `↓ ${view.pendingNew} 条新消息` : "↓ 最新消息";
		}
	}
	if (view.earliestButton) view.earliestButton.hidden = view.scroll.scrollTop < 160;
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
			view.pendingNew = 0;
			scrollToBottom(view);
			updateJumpButton(view);
			scheduleScrollSettle(view.ctx, view, [0, 80]);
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

function updateComposer(view) {
	view.send.disabled = view.sending || view.input.value.trim().length === 0;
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

function typingRow(name) {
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

function parseAssistantProfile(text) {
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
		if (!line.startsWith("- ") && !/^\d+\.\s+/.test(line)) continue;
		if (!current) continue;
		sections.get(current).push(line.replace(/^-\s+|^\d+\.\s+/, "").trim());
	}
	const bullets = (heading) => sections.get(heading) || [];
	const who = (sections.get("我是谁") || []).join(" ").replace(/\s+/g, " ").trim();
	const roleMatch = who.match(/的(私人特助|特助|助理)/) || who.match(/(私人特助|特助)/);
	const basic = bullets("基本资料").flatMap((line) => {
		const match = line.match(/^([^：:]+)[：:]\s*(.*)$/);
		if (!match) return [];
		const label = match[1].trim();
		return label ? [[label, match[2].trim()]] : [];
	});
	return {
		role: roleMatch ? roleMatch[1] : "私人特助",
		intro: who,
		traits: bullets("性格").slice(0, 4),
		voice: bullets("说话方式").slice(0, 3),
		basic,
	};
}

async function refreshIdentityProfile(force = false) {
	const now = Date.now();
	if (!force && identityProfile && now - identityLoadedAt < 60_000) return;
	if (identityLoading) return;
	identityLoading = true;
	try {
		const data = await ton("identity", "show").catch(() => null);
		if (!data) return;
		identityProfile = parseAssistantProfile(typeof data.text === "string" ? data.text : "");
		identityLoadedAt = Date.now();
		if (chatView) updateProfilePanel(chatView);
	} finally {
		identityLoading = false;
	}
}

function updateProfilePanel(view) {
	if (!view.profilePanel) return;
	const name = assistantName();
	const profile = identityProfile || { role: "私人特助", intro: "", traits: [], voice: [], basic: [] };
	const portrait = bindAvatarZoom(
		el("img.chat-profile-avatar", { src: assistantAvatarSrc("assistant-portrait.png"), alt: name }),
		{ caption: name },
	);
	const children = [
		el("div.chat-profile-portrait-wrap", {}, portrait),
		el(
			"div.chat-profile-head",
			{},
			el("h3", { text: name }),
			el("span.chat-profile-role", { text: profile.role || "私人特助" }),
		),
		profile.intro ? el("p.chat-profile-intro", { text: profile.intro }) : null,
	];
	if (profile.basic.length > 0) {
		children.push(
			el(
				"dl.chat-profile-facts",
				{},
				profile.basic.map(([label, value]) =>
					el(
						"div.chat-profile-fact",
						{},
						el("dt", { text: label }),
						el("dd", { text: value || "—" }),
					),
				),
			),
		);
	}
	const section = (title, items) =>
		el(
			"section.chat-profile-section",
			{},
			el("h4", { text: title }),
			el("ul", {}, items.map((item) => el("li", { text: item }))),
		);
	if (profile.traits.length > 0) children.push(section("性格", profile.traits));
	if (profile.voice.length > 0) children.push(section("说话方式", profile.voice));
	children.push(
		el("button.link.chat-profile-edit", {
			type: "button",
			text: "编辑简介",
			onclick: () => void view.ctx.navigate("settings"),
		}),
	);
	view.profilePanel.replaceChildren(...children.filter(Boolean));
}

function useQuickPrompt(view, text) {
	view.input.value = text;
	autosize(view.input);
	updateComposer(view);
	view.input.focus();
}

function selfBarNodes(name) {
	const avatar = bindAvatarZoom(
		el("img.chat-self-avatar.assistant-self-avatar", {
			src: assistantSelfAvatarSrc("assistant-avatar.png"),
			alt: name,
		}),
		{ caption: name, resolveImage: resolveCurrentSelfImage },
	);
	const mood = el("span.chat-self-mood");
	const line = el("div.chat-self-line");
	const link = el("button.link.chat-self-link", { type: "button", text: "查看自述" });
	const bar = el(
		"header.chat-self-bar",
		{},
		avatar,
		el("div.chat-self-info", {}, el("div.chat-self-title", {}, el("strong", { text: name }), mood), line),
		link,
	);
	return { bar, avatar, mood, line, link };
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

function messageRow(message, tasksById, name) {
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
		const title = message.ref_title ? `关于「${message.ref_title}」` : "待办询问";
		const status = message.answered_at
			? "已回复"
			: message.resolved_at
				? QUESTION_RESOLUTION_LABELS[message.resolution] || "已关闭"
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
		meta.push(el("span.chat-task-tag", {}, icon("check", 11), "已转给 Agent"));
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
	const bubble = isUser ? el("div.chat-bubble", { text: message.text }) : el("div.chat-bubble.md");
	if (!isUser) bubble.append(renderMarkdown(message.text));
	const timeLabel = messageTimeLabel(message.at);
	const time = timeLabel
		? el("span.chat-time", { title: shortTime(message.at), datetime: message.at || undefined, text: timeLabel })
		: null;
	const body = el(
		"div.chat-body",
		{},
		bubble,
		meta.length > 0 || time ? el("div.chat-meta", {}, ...meta, time) : null,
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
	let lastDay = "";
	for (const message of view.messages) {
		const key = dayKey(message.at);
		if (key && key !== lastDay) {
			nodes.push(
				el("div.chat-date-divider", { role: "separator" }, el("span", { text: chatDateLabel(message.at) })),
			);
			lastDay = key;
		}
		nodes.push(messageRow(message, tasksById, name));
	}
	if (view.pending) {
		nodes.push(
			el(
				"div.chat-row.user",
				{},
				el("div.chat-body", {}, el("div.chat-bubble", { text: view.pending.text })),
			),
		);
		nodes.push(typingRow(name));
	}
	view.list.replaceChildren(...nodes);
	updateContextBar(view);
}

function setChatData(view, messages, tasks) {
	view.messages = messages;
	view.tasks = tasks;
	view.signature = messageSignature(messages, tasks);
	renderChatMessages(view);
}

async function refreshChatData(ctx, options = {}) {
	if (ctx.current !== "chat" || !chatView) return false;
	const view = chatView;
	void refreshSelfAvatar();
	void refreshIdentityProfile();
	try {
		const data = await ton("chat", "history", "--limit", "200", "--json");
		if (ctx.current !== "chat" || chatView !== view) return false;
		const messages = Array.isArray(data?.messages) ? data.messages : [];
		const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
		if (chatIsOpen(ctx) && (Number(data?.unread_count ?? 0) > 0 || options.force)) void markChatReadIfOpen(ctx);
		const signature = messageSignature(messages, tasks);
		if (!options.force && signature === view.signature) return true;
		const previousIds = new Set(view.messages.map((message) => message.id));
		const arrived = messages.filter((message) => !previousIds.has(message.id)).length;
		const stick = view.stickToBottom || isNearBottom(view);
		setChatData(view, messages, tasks);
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

async function submitChatMessage(view, ctx) {
	if (view.sending) return;
	const text = view.input.value.trim();
	if (!text) return;
	view.sending = true;
	view.pending = { text };
	view.input.value = "";
	autosize(view.input);
	updateComposer(view);
	renderChatMessages(view);
	scrollToBottom(view);
	scheduleScrollSettle(ctx, view);
	let result = null;
	try {
		result = await ton("chat", "send", "--text", text, "--json");
	} catch (error) {
		view.pending = null;
		view.sending = false;
		if (!view.input.value) view.input.value = text;
		autosize(view.input);
		updateComposer(view);
		if (chatView === view) {
			renderChatMessages(view);
			scrollToBottom(view);
			scheduleScrollSettle(ctx, view);
			view.input.focus();
		}
		ctx.toast(`发送失败：${errorText(error)}`);
		return;
	}
	view.pending = null;
	view.sending = false;
	const refreshed = await refreshChatData(ctx, { force: true, scroll: true });
	if (!refreshed && chatView === view) {
		const extras = [result?.user, result?.reply].filter(Boolean);
		if (extras.length > 0) {
			setChatData(view, [...view.messages, ...extras], view.tasks);
			scrollToBottom(view);
		}
		updateComposer(view);
	}
	if (chatView === view) view.input.focus();
}

async function renderChat(ctx) {
	const [data] = await Promise.all([
		ton("chat", "history", "--limit", "200", "--json"),
		refreshSelfAvatar(),
		refreshIdentityProfile(true),
	]);
	const messages = Array.isArray(data?.messages) ? data.messages : [];
	const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
	const name = assistantName();
	const selfBar = selfBarNodes(name);
	selfBar.link.addEventListener("click", () => void ctx.navigate("overview"));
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
	const send = el(
		"button.chat-send",
		{ type: "submit", title: "发送", "aria-label": "发送" },
		icon("arrow-up", 16),
	);
	const form = el("form.chat-composer", {}, input, send);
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
		pendingQuestionButton,
		pendingQuestionLabel,
		tasksButton,
		tasksLabel,
		ctx,
		signature: messageSignature(messages, tasks),
		sending: false,
		pending: null,
		stickToBottom: true,
		pendingNew: 0,
		savedScrollTop: 0,
	};
	jumpButton.addEventListener("click", () => {
		view.pendingNew = 0;
		scrollToBottom(view);
		updateJumpButton(view);
		scheduleScrollSettle(ctx, view, [0, 80]);
	});
	earliestButton.addEventListener("click", () => scrollToTop(view));
	pendingQuestionButton.addEventListener("click", () => {
		const pending = pendingQuestionList(view.messages);
		const target = pending[pending.length - 1];
		if (target) scrollToMessage(view, target.id);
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
		if (target) scrollToMessage(view, target.id);
		else void ctx.navigate("overview");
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
	updateSelfBar(view);
	updateProfilePanel(view);
	renderChatMessages(view);
	updateComposer(view);
	afterLayout(() => {
		if (ctx.current !== "chat" || chatView !== view) return;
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
			if (active) updateSelfBar(active);
		});
	}
	return [
		el(
			"div.chat-layout",
			{},
			el(
				"div.chat-shell",
				{},
				selfBar.bar,
				earliestButton,
				scroll,
				jumpButton,
				contextBar,
				form,
			),
			profilePanel,
		),
	];
}

export const chatTab = {
	label: "对话",
	title: "和 Shui 直接对话",
	icon: "message",
	live: true,
	render: renderChat,
	pollEvery: 5000,
	poll(ctx) {
		if (!chatView) return;
		void refreshSelfAvatar();
		if (chatView.sending || chatView.tasks.length === 0) return;
		void refreshChatData(ctx);
	},
	refresh(ctx) {
		return refreshChatData(ctx);
	},
	resume(ctx) {
		const view = chatView;
		if (!view) return refreshChatData(ctx);
		void refreshIdentityProfile(true);
		if (view.stickToBottom) {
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
