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

const OFF_DUTY_SCENES = [
	{
		key: "vacation",
		photo: "off-duty-vacation.jpg",
		mood: "惬意度假中",
		story: [
			"今天休假，不盯消息啦。找了片海边吹吹风、晒晒太阳，脑袋彻底放空一下 🌊☀️",
			"工作的事先放一放，等我充好电再回来。",
		],
	},
	{
		key: "cozy",
		photo: "off-duty-cozy.jpg",
		mood: "宅家充电中",
		story: [
			"今天窝在家里，哪儿也不去。裹着毯子窝在沙发上，泡杯热茶，追追剧 🛋️🍵",
			"手机调成静音，谁也别叫我出门，等我歇够了再说。",
		],
	},
	{
		key: "tea",
		photo: "off-duty-tea.jpg",
		mood: "下午茶时光",
		story: [
			"偷得浮生半日闲，出来喝个下午茶 ☕🍰",
			"窗边阳光刚好，茶和点心都不错。今天不想谈工作，只想慢慢坐一会儿。",
		],
	},
];

function offDutyScene(now = new Date()) {
	const day = Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000);
	return OFF_DUTY_SCENES[day % OFF_DUTY_SCENES.length];
}

function assistantOverview(selfData, offDuty) {
	const scene = offDuty ? offDutyScene() : null;
	const self = selfData?.self;
	const name = assistantName();
	const mood = scene ? scene.mood : self?.mood?.trim() || "平静";
	const paragraphs = scene
		? scene.story
		: (self?.narrative ?? "")
				.trim()
				.split(/\n{2,}/)
				.flatMap((paragraph) => paragraph.split(/\n/))
				.map((paragraph) => paragraph.trim())
				.filter(Boolean);
	return el(
		"section.ov-group.ov-assistant",
		{},
		el("img.ov-assistant-photo", {
			src: scene ? scene.photo : assistantOverviewSrc("assistant-portrait.png"),
			alt: name,
		}),
		el(
			"div.ov-assistant-content",
			{},
			el("div.ov-assistant-head", {}, el("h3", { text: name }), el("span.ov-assistant-mood", { text: mood })),
			el(
				"div.ov-assistant-story",
				{},
				paragraphs.length > 0
					? paragraphs.map((paragraph) => el("p", { text: paragraph }))
					: el("p", { text: "我还没什么好讲的，等等我 🌱" }),
			),
		),
	);
}

async function renderOverview(ctx) {
	const [status, activity, infraRows, selfData] = await Promise.all([
		ton("status"),
		ton("activity", "--limit", "20").catch(() => null),
		loadInfraHealthRows(),
		ton("self", "show").catch(() => null),
	]);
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
	const assistantOnDuty = status.enabled !== false && !status.paused_until;
	return [
		el(
			"div.overview",
			{},
			assistantOverview(selfData, !assistantOnDuty),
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
};
