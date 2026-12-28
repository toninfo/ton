// Overview tab: assistant portrait, usage, status, health and running work.

import {
	assistantName,
	assistantOverviewSrc,
	bindAvatarZoom,
	el,
	errorText,
	invoke,
	relativeTime,
	shortTime,
	ton,
} from "../../common.js";
import { icon } from "../../icons.js";
import { confirmIconButton, formatBytes, healthRow } from "../../ui-kit.js";
import { AGENT_STATUS_LABEL, AGENT_STATUS_TONE } from "../items.js";
import { usageSection } from "./usage.js";

const RUNNING_STATUS = new Set(["launched", "running", "progress"]);
const MAINTENANCE_TASK_LABEL = {
	mood: "心情更新",
	"self-review": "每日复盘",
	moment: "此刻自述",
	"moment-reply": "自述留言回复",
	"portrait-direction": "形象方向",
};
const MEMORY_KIND_LABEL = {
	summary: "摘要",
	preference: "偏好",
	followup: "跟进",
	fact: "事实",
	note: "备注",
};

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

function ovField(label, value, options = {}) {
	const dt = el("dt");
	if (label instanceof Node) dt.append(label);
	else dt.textContent = String(label ?? "");
	const dd = el("dd", options.title ? { title: options.title } : {});
	if (value instanceof Node) dd.append(value);
	else dd.textContent = value == null ? "" : String(value);
	return el(options.wide ? "div.ov-field.wide" : "div.ov-field", {}, dt, dd);
}

let momentPending = false;
let replyWatch = null;
const MOMENT_PAGE_SIZE = 20;
let momentFeed = null;
let momentObserver = null;
let overviewView = null;

function momentDataSignature(momentData) {
	const state = momentData?.state;
	const replies = Array.isArray(momentData?.replies)
		? momentData.replies.map((reply) => reply.id).join(",")
		: "";
	return [
		state?.id ?? state?.updated_at ?? "",
		state?.image_at ?? "",
		state?.mood ?? "",
		momentData?.replies_pending ? "1" : "0",
		replies,
		String(momentData?.likes ?? 0),
	].join("|");
}

function disconnectMomentObserver() {
	momentObserver?.disconnect();
	momentObserver = null;
}

function momentParagraphs(narrative) {
	return String(narrative ?? "")
		.split(/\n{2,}/)
		.flatMap((paragraph) => paragraph.split(/\n/))
		.map((paragraph) => paragraph.trim())
		.filter(Boolean);
}

function momentTimeLabel(at) {
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "";
	const pad = (value) => String(value).padStart(2, "0");
	const sameYear = date.getFullYear() === new Date().getFullYear();
	const dateText = sameYear
		? `${date.getMonth() + 1}月${date.getDate()}日`
		: `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
	return `${dateText} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function momentReplyNode(reply, name) {
	return el(
		"div.ov-reply",
		{ dataset: { author: reply.author } },
		el("span.ov-reply-author", { text: reply.author === "user" ? "我" : name }),
		el("span.ov-reply-text", { text: reply.text }),
		el("time.ov-reply-time", { text: momentTimeLabel(reply.at) }),
	);
}

function momentReplyArea(item, name, ctx) {
	const replies = Array.isArray(item.replies) ? item.replies : [];
	const typing = Boolean(item.pending) || replyWatch?.id === item.id;
	const typingNode = typing
		? el(
				"div.ov-reply-typing",
				{ role: "status", "aria-label": `${name} 正在输入…` },
				el("span.ov-reply-author", { text: name }),
				el("span.ov-typing-dots", { "aria-hidden": "true" }, el("i"), el("i"), el("i")),
			)
		: null;
	const replyList = el(
		"div.ov-moment-replies",
		{ hidden: replies.length === 0 && !typing },
		...replies.map((reply) => momentReplyNode(reply, name)),
		typingNode,
	);
	const input = el("input.ov-reply-input", {
		type: "text",
		maxlength: "1000",
		placeholder: `回复 ${name}…`,
		autocomplete: "off",
		"aria-label": `回复 ${name}`,
	});
	const send = el(
		"button.ov-reply-send",
		{ type: "submit", title: "发送", "aria-label": "发送" },
		icon("arrow-up", 14),
	);
	const form = el(
		"form.ov-reply-form",
		{ hidden: true },
		el("div.ov-reply-field", {}, input, send),
	);
	const toggle = el(
		"button.ov-reply-toggle",
		{ type: "button", title: "回复", "aria-label": "回复" },
		icon("message", 14),
	);
	toggle.addEventListener("click", () => {
		form.hidden = !form.hidden;
		if (!form.hidden) input.focus();
	});
	const likeCount = el("span.ov-like-count", { text: "", hidden: true });
	const likeButton = el(
		"button.ov-like-toggle",
		{ type: "button", title: "喜欢", "aria-label": "喜欢", "aria-pressed": "false" },
		icon("heart", 14),
		likeCount,
	);
	let likes = Math.max(0, Math.min(9999, Math.trunc(Number(item.likes) || 0)));
	const applyLike = (count) => {
		likes = Math.max(0, Math.min(9999, Math.trunc(Number(count) || 0)));
		likeButton.dataset.likes = String(likes);
		likeButton.classList.toggle("liked", likes > 0);
		likeButton.setAttribute("aria-pressed", likes > 0 ? "true" : "false");
		likeButton.title = likes > 0 ? `已喜欢 ${likes} 次` : "喜欢";
		likeButton.setAttribute("aria-label", likes > 0 ? `喜欢，已点 ${likes} 次` : "喜欢");
		likeCount.hidden = likes === 0;
		likeCount.textContent = likes > 0 ? String(likes) : "";
		if (likes > 0) {
			const level = Math.min(10, likes);
			const t = (level - 1) / 9;
			const r = Math.round(225 - 35 * t);
			const g = Math.round(125 - 85 * t);
			const b = Math.round(140 - 90 * t);
			likeButton.style.color = `rgb(${r}, ${g}, ${b})`;
		} else {
			likeButton.style.removeProperty("color");
		}
	};
	applyLike(likes);
	likeButton.addEventListener("click", async () => {
		if (likeButton.disabled) return;
		likeButton.disabled = true;
		try {
			const result = await ton("moment", "like", "--id", item.id, "--json");
			const next = Number(result?.likes ?? likes + 1);
			item.likes = next;
			applyLike(next);
		} catch (error) {
			ctx.toast(`点赞失败：${errorText(error)}`);
		} finally {
			likeButton.disabled = false;
		}
	});
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const message = input.value.trim();
		if (!message || send.disabled) return;
		send.disabled = true;
		try {
			await ton("moment", "reply", "--id", item.id, "--text", message, "--json");
			input.value = "";
			replyWatch = { id: item.id, startedAt: Date.now() };
			momentFeed = null;
			ctx.toast(`已发送，等 ${name} 回你…`);
			if (!(await refreshOverviewAssistant(ctx, { force: true }))) await ctx.navigate("overview");
		} catch (error) {
			ctx.toast(`回复失败：${errorText(error)}`);
		} finally {
			send.disabled = false;
		}
	});
	return el(
		"div.ov-moment-interaction",
		{},
		replyList,
		el(
			"div.ov-moment-reply-actions",
			{},
			el("div.ov-moment-action-buttons", {}, toggle, likeButton),
			form,
		),
	);
}

async function resolveMomentImage(id) {
	try {
		const data = await ton("moment", "image", "--id", id);
		return {
			src: typeof data?.image === "string" ? data.image : "",
			note: data?.source === "thumb" ? "旧记录仅保留缩略图" : "",
		};
	} catch {
		return { src: "", note: "" };
	}
}

function momentGalleryEntry(item, name, fallbackPhoto) {
	return {
		id: item.id,
		src: item.image || fallbackPhoto,
		alt: name,
		caption: name,
		meta: [item.mood, momentTimeLabel(item.at)].filter(Boolean).join(" · "),
		resolveImage: () => resolveMomentImage(item.id),
	};
}

function momentPost(item, name, fallbackPhoto, ctx, gallery) {
	const paragraphs = momentParagraphs(item.narrative);
	const entry = momentGalleryEntry(item, name, fallbackPhoto);
	const avatar = bindAvatarZoom(
		el("img.ov-moment-avatar", {
			src: entry.src,
			alt: name,
			loading: "lazy",
		}),
		{
			...entry,
			gallery,
			galleryId: item.id,
		},
	);
	return el(
		"article.ov-moment",
		{ dataset: { momentId: item.id } },
		avatar,
		el(
			"div.ov-moment-main",
			{},
			el(
				"div.ov-moment-head",
				{},
				el("h3", { text: name }),
				item.mood ? el("span.ov-moment-mood", { text: item.mood }) : null,
				el("span.ov-moment-time", { text: momentTimeLabel(item.at) }),
			),
			el(
				"div.ov-moment-story",
				{},
				paragraphs.length > 0
					? paragraphs.map((paragraph) => el("p", { text: paragraph }))
					: el("p", { text: "—" }),
			),
			momentReplyArea(item, name, ctx),
		),
	);
}

function fallbackMomentItem(momentData, selfData, onDuty) {
	const self = selfData?.self;
	const moment = momentData?.state;
	return {
		id: moment?.id ?? "current",
		at: moment?.updated_at ?? new Date().toISOString(),
		duty: moment?.duty ?? (onDuty ? "on" : "off"),
		activity: moment?.activity ?? "",
		mood: moment?.mood?.trim() || (onDuty ? self?.mood?.trim() || "平静" : "下班中"),
		narrative:
			moment?.narrative?.trim() ||
			(onDuty ? (self?.narrative ?? "").trim() : "") ||
			(onDuty ? "我还没什么好讲的，等等我 🌱" : "下班啦，让我想想这会儿做点什么… 🌱"),
		scene: moment?.scene ?? "",
		is_current: true,
		image: momentData?.image || null,
		replies: Array.isArray(momentData?.replies) ? momentData.replies : [],
		likes: Number(momentData?.likes ?? 0) || 0,
		pending: Boolean(momentData?.replies_pending),
	};
}

async function ensureMomentFeed(signature, momentData, selfData, onDuty) {
	if (momentFeed?.signature === signature) return momentFeed;
	const next = { signature, items: [], total: 0, hasMore: false, offset: 0, loading: false };
	try {
		const page = await ton("moment", "history", "--limit", String(MOMENT_PAGE_SIZE), "--offset", "0");
		next.items = Array.isArray(page?.items) ? page.items : [];
		next.total = Number(page?.total ?? next.items.length);
		next.hasMore = Boolean(page?.has_more);
		next.offset = Number(page?.offset ?? 0) + next.items.length;
	} catch {
		// Fall back to the current moment if history cannot be read.
	}
	if (next.items.length === 0) {
		next.items = [fallbackMomentItem(momentData, selfData, onDuty)];
		next.total = 1;
		next.hasMore = false;
		next.offset = 1;
	}
	momentFeed = next;
	return momentFeed;
}

function attachMomentPagination(scrollRoot, sentinel, onLoadMore) {
	disconnectMomentObserver();
	if (!sentinel || sentinel.hidden) return;
	if (typeof IntersectionObserver === "undefined") {
		sentinel.addEventListener("click", onLoadMore);
		return;
	}
	momentObserver = new IntersectionObserver(
		(entries) => {
			if (entries.some((entry) => entry.isIntersecting)) void onLoadMore();
		},
		{ root: scrollRoot, rootMargin: "120px 0px" },
	);
	momentObserver.observe(sentinel);
	sentinel.addEventListener("click", onLoadMore);
}

async function assistantOverview(ctx, selfData, momentData, onDuty) {
	const name = assistantName();
	const fallbackPhoto = assistantOverviewSrc("assistant-portrait.png");
	const photo = momentData?.image || fallbackPhoto;
	const state = momentData?.state;
	const signature = momentDataSignature(momentData);
	const feed = await ensureMomentFeed(signature, momentData, selfData, onDuty);
	disconnectMomentObserver();
	const gallery = () => feed.items.map((item) => momentGalleryEntry(item, name, fallbackPhoto));
	const list = el("div.ov-moment-list", {});
	for (const item of feed.items) list.append(momentPost(item, name, fallbackPhoto, ctx, gallery));
	const sentinel = el("button.ov-moment-more", { type: "button" });
	const status = el("span.ov-moment-status", { text: "" });
	const scroll = el("div.ov-moment-scroll.ov-assistant-timeline", {}, list, sentinel);
	const updateSentinel = () => {
		if (!momentFeed?.hasMore) {
			sentinel.hidden = true;
			return;
		}
		sentinel.hidden = false;
		sentinel.disabled = Boolean(momentFeed.loading);
		sentinel.textContent = momentFeed.loading ? "加载中…" : "加载更多";
	};
	const loadMore = async () => {
		if (!momentFeed || momentFeed.loading || !momentFeed.hasMore) return;
		const currentFeed = momentFeed;
		currentFeed.loading = true;
		status.textContent = "";
		updateSentinel();
		try {
			const page = await ton(
				"moment",
				"history",
				"--limit",
				String(MOMENT_PAGE_SIZE),
				"--offset",
				String(currentFeed.offset),
			);
			if (!document.contains(list) || momentFeed !== currentFeed) return;
			const items = Array.isArray(page?.items) ? page.items : [];
			const existing = new Set(currentFeed.items.map((item) => item.id));
			const fresh = items.filter((item) => !existing.has(item.id));
			currentFeed.items.push(...fresh);
			currentFeed.total = Number(page?.total ?? currentFeed.total);
			currentFeed.hasMore = Boolean(page?.has_more);
			currentFeed.offset = Number(page?.offset ?? currentFeed.offset) + items.length;
			for (const item of fresh) list.append(momentPost(item, name, fallbackPhoto, ctx, gallery));
		} catch {
			if (document.contains(list)) status.textContent = "加载失败，请稍后重试";
		} finally {
			currentFeed.loading = false;
			updateSentinel();
			if (document.contains(sentinel) && currentFeed.hasMore) {
				momentObserver?.unobserve(sentinel);
				momentObserver?.observe(sentinel);
			}
		}
	};
	updateSentinel();
	attachMomentPagination(scroll, sentinel, loadMore);
	const photoNode = el("img.ov-assistant-photo", {
		src: photo,
		alt: name,
		role: "button",
		tabindex: "0",
		"aria-label": `和 ${name} 对话`,
	});
	const openChat = () => void ctx.navigate("chat");
	photoNode.addEventListener("dblclick", openChat);
	photoNode.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		event.preventDefault();
		openChat();
	});
	return el(
		"section.ov-group.ov-assistant",
		{},
		photoNode,
		el(
			"div.ov-assistant-content",
			{},
			el("div.ov-moment-note", {
				text: "形象日记 · 以下均为她的自由自述（非事实记录，不代表真实做过或已发出的工作）",
			}),
			scroll,
			status,
		),
	);
}

async function refreshOverviewAssistant(ctx, options = {}) {
	if (ctx.current !== "overview" || !overviewView) return false;
	const view = overviewView;
	try {
		const [selfData, momentData] = await Promise.all([
			ton("self", "show").catch(() => view.selfData),
			ton("moment", "show").catch(() => null),
		]);
		if (!momentData || ctx.current !== "overview" || overviewView !== view) return true;
		const pending = Boolean(momentData.pending);
		momentPending = pending;
		if (pending && !momentData.running) {
			void ton("moment", "refresh", "--detach").catch(() => {});
		}
		const signature = momentDataSignature(momentData);
		if (!options.force && signature === view.signature && pending === view.pending) return true;
		const oldScroll = view.assistant.querySelector(".ov-assistant-timeline")?.scrollTop ?? 0;
		const nextAssistant = await assistantOverview(ctx, selfData, momentData, view.onDuty);
		if (ctx.current !== "overview" || overviewView !== view || !view.assistant.isConnected) return true;
		view.assistant.replaceWith(nextAssistant);
		const timeline = nextAssistant.querySelector(".ov-assistant-timeline");
		if (timeline && oldScroll) timeline.scrollTop = oldScroll;
		view.assistant = nextAssistant;
		view.selfData = selfData;
		view.momentData = momentData;
		view.signature = signature;
		view.pending = pending;
		return true;
	} catch {
		return false;
	}
}

function pollReplyWatch(ctx) {
	if (!replyWatch) return;
	const watch = replyWatch;
	if (Date.now() - watch.startedAt > 180_000) {
		replyWatch = null;
		momentFeed = null;
		return;
	}
	void ton("moment", "replies", "--id", watch.id)
		.then((data) => {
			if (replyWatch !== watch) return;
			const replies = Array.isArray(data?.replies) ? data.replies : [];
			const last = replies[replies.length - 1];
			const done = last?.author === "shui" || (!data?.pending && Date.now() - watch.startedAt > 8_000);
			if (!done) return;
			replyWatch = null;
			momentFeed = null;
			void refreshOverviewAssistant(ctx, { force: true }).then((ok) => {
				if (!ok) void ctx.navigate("overview");
			});
		})
		.catch(() => {});
}

async function renderOverview(ctx) {
	const [status, activity, infraRows, selfData, momentData, maintenanceLog, memoryData, evolutionData] = await Promise.all([
		ton("status"),
		ton("activity", "--limit", "20").catch(() => null),
		loadInfraHealthRows(),
		ton("self", "show").catch(() => null),
		ton("moment", "show").catch(() => null),
		ton("self", "log", "--limit", "8").catch(() => null),
		ton("self", "memory").catch(() => null),
		ton("self", "evolution").catch(() => null),
	]);
	const assistantOnDuty = status.enabled !== false && !status.paused_until;
	momentPending = Boolean(momentData?.pending);
	if (momentData?.pending && !momentData?.running) {
		void ton("moment", "refresh", "--detach").catch(() => {});
	}
	const assistant = await assistantOverview(ctx, selfData, momentData, assistantOnDuty);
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
						el("button.link", { type: "button", text: "查看汇报", onclick: () => void ctx.navigate("activity") }),
					),
				)
			: null;
	const evolutionGoals = Array.isArray(evolutionData?.goals) ? evolutionData.goals : [];
	const evolutionReflections = Array.isArray(evolutionData?.reflections) ? evolutionData.reflections : [];
	const evolutionSummary = typeof evolutionData?.weekly_summary === "string" ? evolutionData.weekly_summary : "";
	const snapshotCounts = evolutionData?.snapshots?.counts ?? {};
	const snapshotText = Object.entries(snapshotCounts)
		.map(([category, count]) => `${category} ${count}`)
		.join(" · ");
	const evolutionGroup =
		evolutionSummary || evolutionGoals.length || evolutionReflections.length
			? el(
					"details.ov-group.ov-fold",
					{},
					el("summary.ov-summary", {}, el("h3", { text: "进化" })),
					el(
						"div.ov-runs",
						{},
						evolutionSummary
							? el(
									"article.ov-run",
									{},
									el("div.ov-run-note.ov-memory-text", { text: evolutionSummary }),
								)
							: null,
						evolutionGoals.length
							? el(
									"article.ov-run",
									{},
									el("div.ov-run-meta", { text: "长期目标" }),
									el("div.ov-run-note.ov-memory-text", { text: evolutionGoals.join("；") }),
								)
							: null,
						...evolutionReflections
							.slice(-3)
							.reverse()
							.map((entry) =>
								el(
									"article.ov-run",
									{},
									el(
										"div.ov-run-head",
										{},
										el("span.ov-run-title", { text: "反思" }),
										el("span.ov-run-meta", { text: String(entry?.at ?? "").slice(0, 10) }),
									),
									el("div.ov-run-note", { text: String(entry?.text ?? "") }),
								),
							),
						snapshotText
							? el("div.ov-run-meta", { text: `快照：${snapshotText}` })
							: null,
					),
				)
			: null;
	const memoryEntries = Array.isArray(memoryData?.entries) ? memoryData.entries : [];
	const memoryList = el("div.ov-runs", {});
	const memoryGroup =
		memoryEntries.length > 0
			? el(
					"details.ov-group.ov-fold",
					{ open: true },
					el("summary.ov-summary", {}, el("h3", { text: "长期记忆" })),
					memoryList,
				)
			: null;
	for (const entry of memoryEntries) {
		const when = new Date(entry.at);
		const time = Number.isFinite(when.getTime()) ? shortTime(entry.at) : entry.at || "";
		const article = el("article.ov-run.ov-memory");
		const remove = confirmIconButton("trash", "删除这条记忆", () => {
			void ton("self", "memory", "forget", "--id", entry.id)
				.then(() => {
					article.remove();
					if (!memoryList.querySelector(".ov-run")) memoryGroup?.remove();
					ctx.toast("已删除这条长期记忆");
				})
				.catch((error) => ctx.toast(`删除失败：${errorText(error)}`));
		});
		article.append(
			el(
				"div.ov-run-head",
				{},
				el("span.badge.muted", { text: MEMORY_KIND_LABEL[entry.kind] ?? entry.kind ?? "备注" }),
				el("span.spacer"),
				el("span.ov-run-meta", { text: time }),
				remove,
			),
			el("div.ov-run-note.ov-memory-text", { text: entry.text || "" }),
		);
		memoryList.append(article);
	}
	const maintenanceEntries = Array.isArray(maintenanceLog?.entries) ? maintenanceLog.entries : [];
	const maintenanceGroup =
		maintenanceEntries.length > 0
			? el(
					"details.ov-group.ov-fold",
					{ open: true },
					el("summary.ov-summary", {}, el("h3", { text: "最近维护" })),
					el(
						"div.ov-runs",
						{},
						maintenanceEntries.map((entry) => {
							const when = new Date(entry.at);
							const time = Number.isFinite(when.getTime()) ? shortTime(entry.at) : entry.at || "";
							const tools = (entry.tools ?? [])
								.map((call) => `${call.name}${call.ok === false ? "（失败）" : ""}`)
								.join("、");
							const note = entry.ok ? entry.reply || "" : entry.error || "失败";
							return el(
								"article.ov-run",
								{},
								el(
									"div.ov-run-head",
									{},
									el("span.ov-run-title", { text: MAINTENANCE_TASK_LABEL[entry.task] ?? entry.task ?? "维护" }),
									el("span.ov-run-meta", { text: entry.ok ? time : `${time} · 失败` }),
								),
								tools ? el("div.ov-run-meta", { text: `工具：${tools}` }) : null,
								note ? el("div.ov-run-note", { text: note }) : null,
							);
						}),
					),
				)
			: null;
	const health = Object.entries(status.health ?? {});
	const healthOK = health.length > 0 && health.every(([, entry]) => entry.enabled && !(entry.failing > 0));
	const lastRunText = status.last_run
		? `${shortTime(status.last_run.started_at)} · ${status.last_run.reason ?? ""}`
		: "还没有运行";
	const statusValue = el(
		"span.ov-status-value",
		{},
		el(`span.dot${status.enabled ? "" : ".off"}`),
		status.enabled ? "已启用" : "已停用",
	);
	const statusGroup = el(
		"details.ov-group.ov-fold",
		{ open: true },
		el(
			"summary.ov-summary",
			{},
			el("h3", { text: "运行状态" }),
			el("span.spacer"),
			ovSummaryLink("历史", () => ctx.navigate("history")),
			ovSummaryLink("日志", () => ctx.navigate("runs")),
		),
		el(
			"dl.ov-fields",
			{},
			ovField("状态", statusValue),
			ovField(
				"自动处理",
				status.auto_handle === false ? "关" : `开 · ${status.coding_agent_label ?? status.coding_agent ?? "自动"}`,
			),
			ovField(
				"静默时段",
				`${status.quiet_hours?.start ?? ""}–${status.quiet_hours?.end ?? ""}${status.quiet_now ? "（当前）" : ""}`,
			),
			ovField("今日提醒", `${status.notified_today ?? 0}${status.daily_cap > 0 ? ` / ${status.daily_cap}` : ""}`),
			status.paused_until ? ovField("暂停", `至 ${shortTime(status.paused_until)}`) : null,
			status.triage_failing ? ovField("模型", `连续失败 ${status.triage_failing} 轮`) : null,
			ovField("上一轮", lastRunText, { wide: true, title: lastRunText }),
		),
	);
	const healthGroup =
		health.length > 0
			? el(
					"section.ov-group",
					{},
					el("h3", { text: "数据源" }),
					healthOK
						? el("div.ov-line", {}, icon("check", 13), el("span", { text: `${health.map(([source]) => source).join(" · ")} 正常` }))
						: el(
								"dl.ov-fields",
								{},
								...health.map(([source, entry]) => {
									const state = !entry.enabled ? "off" : entry.failing > 0 ? "bad" : "";
									const text = !entry.enabled ? "关闭" : entry.failing > 0 ? `连续失败 ${entry.failing} 轮` : "正常";
									return ovField(
										el("span.ov-source-label", {}, el(`span.dot${state ? `.${state}` : ""}`), source),
										text,
									);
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
	const root = el(
		"div.overview",
		{},
		assistant,
		usageSection(ctx),
		evolutionGroup,
		memoryGroup,
		maintenanceGroup,
		statusGroup,
		infraGroup,
		runningGroup,
		healthGroup,
		errors,
	);
	overviewView = {
		root,
		assistant,
		selfData,
		momentData,
		onDuty: assistantOnDuty,
		signature: momentDataSignature(momentData),
		pending: Boolean(momentData?.pending),
	};
	return [root];
}

export const overviewTab = {
	label: "概况",
	title: "运行状态与统计",
	icon: "chart",
	render: renderOverview,
	live: true,
	pollEvery: 5000,
	leave() {
		disconnectMomentObserver();
		overviewView = null;
	},
	refresh(ctx) {
		return refreshOverviewAssistant(ctx);
	},
	poll(ctx) {
		if (replyWatch) {
			pollReplyWatch(ctx);
			return;
		}
		// Reopening the panel during a pending reply loses the in-memory watch; follow the server
		// pending flag so the typing indicator clears and the reply appears on its own.
		if (momentPending || momentFeed?.items.some((item) => item.pending)) {
			void refreshOverviewAssistant(ctx);
		}
	},
};
