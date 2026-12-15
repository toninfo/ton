// Overview tab: assistant portrait, usage, status, health and running work.

import { assistantName, assistantOverviewSrc, el, invoke, relativeTime, shortTime, ton } from "../../common.js";
import { icon } from "../../icons.js";
import { formatBytes, healthRow } from "../../ui-kit.js";
import { AGENT_STATUS_LABEL, AGENT_STATUS_TONE } from "../items.js";
import { usageSection } from "./usage.js";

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

let offDutyPending = false;

function assistantOverview(selfData, offDuty, offDutyData) {
	const self = selfData?.self;
	const name = assistantName();
	const offState = offDuty ? offDutyData?.state : null;
	const mood = offDuty
		? offState?.mood?.trim() || "下班中"
		: self?.mood?.trim() || "平静";
	const narrative = offDuty ? (offState?.narrative ?? "").trim() : (self?.narrative ?? "").trim();
	const paragraphs = narrative
		.split(/\n{2,}/)
		.flatMap((paragraph) => paragraph.split(/\n/))
		.map((paragraph) => paragraph.trim())
		.filter(Boolean);
	const fallbackText = offDuty
		? "下班啦，让我想想这会儿做点什么… 🌱"
		: "我还没什么好讲的，等等我 🌱";
	const photo = offDuty && offDutyData?.image ? offDutyData.image : assistantOverviewSrc("assistant-portrait.png");
	return el(
		"section.ov-group.ov-assistant",
		{},
		el("img.ov-assistant-photo", { src: photo, alt: name }),
		el(
			"div.ov-assistant-content",
			{},
			el("div.ov-assistant-head", {}, el("h3", { text: name }), el("span.ov-assistant-mood", { text: mood })),
			el(
				"div.ov-assistant-story",
				{},
				paragraphs.length > 0
					? paragraphs.map((paragraph) => el("p", { text: paragraph }))
					: el("p", { text: fallbackText }),
			),
		),
	);
}

async function renderOverview(ctx) {
	const [status, activity, infraRows, selfData, offDutyData] = await Promise.all([
		ton("status"),
		ton("activity", "--limit", "20").catch(() => null),
		loadInfraHealthRows(),
		ton("self", "show").catch(() => null),
		ton("offduty", "show").catch(() => null),
	]);
	const assistantOnDuty = status.enabled !== false && !status.paused_until;
	offDutyPending = Boolean(!assistantOnDuty && offDutyData?.pending);
	if (!assistantOnDuty && offDutyData?.pending && !offDutyData?.running) {
		void ton("offduty", "refresh", "--detach").catch(() => {});
	}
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
			ovSummaryLink("历史", () => ctx.navigate("history")),
			ovSummaryLink("日志", () => ctx.navigate("runs")),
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
			assistantOverview(selfData, !assistantOnDuty, offDutyData),
			usageSection(ctx),
			statusGroup,
			infraGroup,
			runningGroup,
			healthGroup,
			errors,
		),
	];
}

export const overviewTab = {
	label: "概况",
	title: "运行状态与统计",
	icon: "chart",
	render: renderOverview,
	live: true,
	pollEvery: 5000,
	poll(ctx) {
		if (offDutyPending) void ctx.navigate("overview");
	},
};
