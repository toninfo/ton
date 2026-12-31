// Usage section embedded in the overview: date range, per-model aggregation and today's caps.

import { el, errorText, ton } from "../../common.js";
import { icon } from "../../icons.js";

// Usage: date range, per-model aggregation and today's caps -------------------

const USAGE_PREFS_KEY = "ton-usage-prefs";

function loadUsagePrefs() {
	try {
		if (typeof localStorage === "undefined") return {};
		const parsed = JSON.parse(localStorage.getItem(USAGE_PREFS_KEY) || "{}");
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

const usagePrefs = loadUsagePrefs();
let usageRangeMode = ["today", "7d", "30d", "custom"].includes(usagePrefs.rangeMode) ? usagePrefs.rangeMode : "7d";
let usageCustomFrom = typeof usagePrefs.customFrom === "string" ? usagePrefs.customFrom : "";
let usageCustomTo = typeof usagePrefs.customTo === "string" ? usagePrefs.customTo : "";
let usageView = usagePrefs.view === "day" ? "day" : "model";
let usageDetailsOpen = usagePrefs.detailsOpen === true;

function saveUsagePrefs() {
	try {
		if (typeof localStorage === "undefined") return;
		localStorage.setItem(
			USAGE_PREFS_KEY,
			JSON.stringify({
				rangeMode: usageRangeMode,
				customFrom: usageCustomFrom,
				customTo: usageCustomTo,
				view: usageView,
				detailsOpen: usageDetailsOpen,
			}),
		);
	} catch {
		// Preferences are optional.
	}
}

function localDayKey(date) {
	const pad = (value) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function shiftDayKey(key, days) {
	const [year, month, day] = key.split("-").map(Number);
	return localDayKey(new Date(year, month - 1, day + days));
}

function usageWindow() {
	const today = localDayKey(new Date());
	if (usageRangeMode === "today") return { from: today, to: today };
	if (usageRangeMode === "30d") return { from: shiftDayKey(today, -29), to: today };
	if (usageRangeMode === "7d") return { from: shiftDayKey(today, -6), to: today };
	return { from: usageCustomFrom || shiftDayKey(today, -6), to: usageCustomTo || today };
}

function formatCount(value) {
	return Number(value || 0).toLocaleString("en-US");
}

function formatCompact(value) {
	const number = Number(value || 0);
	if (number >= 1e9) return `${(number / 1e9).toFixed(2)}B`;
	if (number >= 1e6) return `${(number / 1e6).toFixed(2)}M`;
	if (number >= 1e4) return `${(number / 1e3).toFixed(1)}k`;
	return formatCount(number);
}

function formatCost(value) {
	const number = Number(value || 0);
	if (number === 0) return "$0";
	if (number < 0.01) return `$${number.toFixed(4)}`;
	if (number < 1) return `$${number.toFixed(3)}`;
	return `$${number.toFixed(2)}`;
}

function usageNumbers(totals) {
	return [
		formatCount(totals.calls),
		formatCount(totals.input),
		formatCount(totals.output),
		formatCount(totals.cacheRead),
		formatCount(totals.totalTokens),
		formatCost(totals.cost),
	];
}

function usageTableRow(cells, tone) {
	return el(
		`div.usage-row${tone ? `.${tone}` : ""}`,
		{ role: "row" },
		...cells.map((text, index) =>
			el(index === 0 ? "span.usage-model" : "span.usage-num", {
				role: "cell",
				text: String(text),
				title: String(text),
			}),
		),
	);
}

function usageTable(report, byDay) {
	const head = byDay
		? ["日期", "调用", "输入", "输出", "缓存读", "合计 tokens", "成本"]
		: ["模型", "调用", "输入", "输出", "缓存读", "合计 tokens", "成本"];
	const rows = [usageTableRow(head, "head")];
	if (byDay) {
		for (const day of report.daily ?? []) rows.push(usageTableRow([day.date, ...usageNumbers(day.totals)]));
	} else {
		for (const model of report.models ?? []) rows.push(usageTableRow([model.key, ...usageNumbers(model)]));
	}
	rows.push(usageTableRow(["合计", ...usageNumbers(report.totals)], "total"));
	return el("div.usage-scroll", {}, el("div.usage-table", { role: "table" }, ...rows));
}

function usageLimitProgress(report, ctx) {
	const costLimit = Number(report.dailyCostLimit) || 0;
	const block = el("div.usage-limit-block", {});
	if (costLimit > 0) {
		const used = Number(report.today?.totals?.cost) || 0;
		const ratio = costLimit > 0 ? used / costLimit : 0;
		const tone = used >= costLimit ? "bad" : ratio >= 0.8 ? "warn" : "ok";
		const width = Math.min(100, Math.max(used > 0 ? 2 : 0, ratio * 100));
		block.append(
			el("div.usage-limit-title", { text: "今日成本 / 上限" }),
			el(
				"div.usage-limit-row",
				{},
				el("span.usage-limit-name", { text: "今日成本" }),
				el("div.usage-progress", {}, el(`div.usage-progress-fill.${tone}`, { style: `width:${width}%` })),
				el("span.usage-limit-value", { text: `${formatCost(used)} / $${costLimit.toFixed(2)}` }),
				el(`span.badge.${tone}`, { text: used >= costLimit ? "已达上限" : `${Math.round(ratio * 100)}%` }),
			),
		);
		return block;
	}
	const limits = (report.limits ?? []).filter((entry) => Number(entry.limit) > 0);
	block.append(el("div.usage-limit-title", { text: "今日用量 / 上限" }));
	if (limits.length === 0) {
		block.append(
			el(
				"div.usage-limit-empty",
				{},
				el("span", { text: "未设置分模型日上限" }),
				el("button.link", { type: "button", text: "去设置", onclick: () => void ctx.navigate("settings") }),
			),
		);
		return block;
	}
	for (const entry of limits) {
		const key = entry.key;
		const limit = Number(entry.limit) || 0;
		const source = entry.source === "default" ? "default" : "settings";
		const used = report.today?.models?.find((model) => model.key === key)?.totalTokens ?? 0;
		const ratio = limit > 0 ? used / limit : 0;
		const tone = used >= limit ? "bad" : ratio >= 0.8 ? "warn" : "ok";
		const width = Math.min(100, Math.max(used > 0 ? 2 : 0, ratio * 100));
		block.append(
			el(
				"div.usage-limit-row",
				{},
				el("span.usage-limit-name", {
					text: key,
					title: source === "default" ? `${key}（默认上限：近期日均 ×2）` : `${key}（设置）`,
				}),
				el("div.usage-progress", {}, el(`div.usage-progress-fill.${tone}`, { style: `width:${width}%` })),
				el("span.usage-limit-value", {
					text: `${formatCompact(used)} / ${formatCompact(limit)}${source === "default" ? "（默认）" : ""}`,
				}),
				el(`span.badge.${tone}`, { text: used >= limit ? "已达上限" : `${Math.round(ratio * 100)}%` }),
			),
		);
	}
	return block;
}

function usageStat(label, value) {
	return el(
		"div.usage-stat",
		{},
		el("span.usage-stat-label", { text: label }),
		el("span.usage-stat-value", { text: value }),
	);
}

function usageBodyNodes(report, ctx) {
	const nodes = [
		el(
			"div.usage-summary",
			{},
			usageStat("调用", formatCount(report.totals.calls)),
			usageStat("Tokens", formatCount(report.totals.totalTokens)),
			usageStat("成本", formatCost(report.totals.cost)),
			report.assistant?.model_calls > 0
				? usageStat("助理调用", formatCount(report.assistant.model_calls))
				: null,
		),
	];
	if (report.totals.calls === 0) {
		nodes.push(
			el(
				"div.usage-empty",
				{},
				icon("chart", 16),
				el("span", { text: "这段时间没有用量记录。" }),
			),
		);
	} else {
		const details = el(
			"details.card-more.usage-details",
			{},
			el("summary", { text: `用量明细（${usageView === "day" ? "按日" : "按模型"}）` }),
			usageTable(report, usageView === "day"),
		);
		details.open = usageDetailsOpen;
		details.addEventListener("toggle", () => {
			usageDetailsOpen = details.open;
			saveUsagePrefs();
		});
		nodes.push(details);
	}
	nodes.push(usageLimitProgress(report, ctx));
	return nodes;
}

function usageError(message, retry) {
	return el(
		"div.usage-error",
		{},
		icon("warn", 15),
		el("span", { text: message }),
		retry ? el("button.small", { type: "button", text: "重试", onclick: retry }) : null,
	);
}

function usageSection(ctx) {
	const body = el("div.usage-body");
	let report = null;
	let seq = 0;
	const render = () => {
		if (report) body.replaceChildren(...usageBodyNodes(report, ctx));
	};
	const load = async () => {
		const local = ++seq;
		const range = usageWindow();
		if (range.from > range.to) {
			report = null;
			body.replaceChildren(usageError("起始日期不能晚于结束日期。"));
			return;
		}
		body.replaceChildren(el("div.loading", {}, el("span.spinner"), el("span", { text: "正在汇总用量…" })));
		try {
			const data = await ton("usage", "--from", range.from, "--to", range.to);
			if (local !== seq) return;
			report = data;
			render();
		} catch (error) {
			if (local !== seq) return;
			report = null;
			body.replaceChildren(usageError(`读取失败：${errorText(error)}`, () => void load()));
		}
	};

	const rangeButtons = [
		["today", "今天"],
		["7d", "近 7 天"],
		["30d", "近 30 天"],
		["custom", "自定义"],
	].map(([mode, label]) => {
		const button = el("button", { type: "button", text: label });
		button.addEventListener("click", () => {
			usageRangeMode = mode;
			saveUsagePrefs();
			syncControls();
			void load();
		});
		return [mode, button];
	});
	const viewButtons = [
		["model", "按模型"],
		["day", "按日"],
	].map(([mode, label]) => {
		const button = el("button", { type: "button", text: label });
		button.addEventListener("click", () => {
			usageView = mode;
			usageDetailsOpen = true;
			saveUsagePrefs();
			syncControls();
			render();
		});
		return [mode, button];
	});
	const fromInput = el("input.usage-date", {
		type: "date",
		value: usageCustomFrom,
		"aria-label": "起始日期",
	});
	const toInput = el("input.usage-date", {
		type: "date",
		value: usageCustomTo,
		"aria-label": "结束日期",
	});
	const apply = el("button.small", {
		type: "button",
		text: "应用",
		onclick: () => {
			usageCustomFrom = fromInput.value;
			usageCustomTo = toInput.value;
			if (usageCustomFrom && usageCustomTo && usageCustomFrom > usageCustomTo) {
				ctx.toast("起始日期不能晚于结束日期");
				return;
			}
			saveUsagePrefs();
			void load();
		},
	});
	const custom = el(
		"div.usage-custom",
		{ hidden: usageRangeMode !== "custom" },
		el("span", { text: "从" }),
		fromInput,
		el("span", { text: "至" }),
		toInput,
		apply,
	);
	function syncControls() {
		for (const [mode, button] of rangeButtons) button.classList.toggle("active", mode === usageRangeMode);
		for (const [mode, button] of viewButtons) button.classList.toggle("active", mode === usageView);
		custom.hidden = usageRangeMode !== "custom";
		if (usageRangeMode === "custom") {
			const range = usageWindow();
			if (!fromInput.value) fromInput.value = range.from;
			if (!toInput.value) toInput.value = range.to;
		}
	}
	syncControls();
	const head = el(
		"div.usage-head",
		{},
		el("h3", { text: "用量统计" }),
		el("span.spacer"),
		el("div.usage-seg", {}, ...viewButtons.map(([, button]) => button)),
		el("div.usage-seg", {}, ...rangeButtons.map(([, button]) => button)),
	);
	void load();
	return el("section.ov-group.usage-group", {}, head, custom, body);
}
export { usageSection };
