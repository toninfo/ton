// Recent maintenance tab: the latest self-maintenance runs and their tool calls.

import { el, shortTime, ton } from "../../common.js";
import { emptyState } from "../../ui-kit.js";

const MAINTENANCE_TASK_LABEL = {
	mood: "心情更新",
	"self-review": "每日复盘",
	moment: "此刻自述",
	"moment-reply": "自述留言回复",
	"portrait-direction": "形象方向",
};

async function renderMaintenance() {
	const log = await ton("self", "log", "--limit", "50").catch(() => null);
	const entries = Array.isArray(log?.entries) ? log.entries : [];
	if (entries.length === 0) return [emptyState("clock", "还没有维护记录")];
	return [
		el(
			"div.ov-runs",
			{},
			...entries.map((entry) => {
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
	];
}

export const maintenanceTab = {
	label: "最近维护",
	icon: "clock",
	hidden: true,
	render: renderMaintenance,
};
