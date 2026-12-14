// Runs tab: scheduler run log with per-run event details.

import { el, errorText, shortTime, ton } from "../../common.js";
import { icon } from "../../icons.js";
import { emptyState } from "../../ui-kit.js";
import { PAGE } from "../context.js";
import { deleteButton, selectableList } from "../items.js";

/** Runs tab: reveal runs that produced no events. Reset when leaving the tab. */
let runsShowEmpty = false;

function probeChips(probes) {
	return Object.entries(probes ?? {}).flatMap(([source, probe]) => {
		if (probe.skipped) return [el("span.badge.muted", { text: `${source} 跳过` })];
		if (!probe.ok) return [el("span.badge.bad", {}, el("span.badge-dot"), `${source} 失败`)];
		if (!(probe.candidates > 0)) return [];
		return [el("span.badge.ok", {}, el("span.badge-dot"), `${source} ${probe.candidates}`)];
	});
}

function runDetail(run) {
	const events = (run.events ?? []).map(
		(event) =>
			`${shortTime(event.ts)}  ${event.actor}  ${event.action}  ${event.item_id ?? ""}  ${event.detail ? JSON.stringify(event.detail) : ""}`,
	);
	return el(
		"div.run-detail",
		{},
		run.error ? el("pre", { text: `error: ${run.error}` }) : null,
		el("pre", { text: events.join("\n") || "（没有事件）" }),
	);
}

function runsFoot(ctx, empty) {
	if (!empty || empty.total <= 0) return null;
	return el(
		"div.runs-foot",
		{},
		el("span", {
			text: runsShowEmpty ? "已显示全部运行记录" : `另有 ${empty.total} 次没有新内容（最近 ${shortTime(empty.last_at)}）`,
		}),
		el("button.link", {
			text: runsShowEmpty ? "只看有内容" : "显示全部",
			onclick: () => {
				runsShowEmpty = !runsShowEmpty;
				void ctx.navigate("runs");
			},
		}),
	);
}

async function renderRuns(ctx) {
	const result = await ton("runs", "--limit", String(PAGE), ...(runsShowEmpty ? ["--all"] : []));
	const runs = result.runs ?? [];
	const foot = runsFoot(ctx, result.empty);
	if (runs.length === 0) {
		return [emptyState("pulse", runsShowEmpty ? "还没有运行记录" : "没有产生内容的运行"), foot].filter(Boolean);
	}
	const list = selectableList(ctx, "run");
	let loaded = runs.length;
	const nodes = [el("div.act-section", {}, "运行记录"), list.toolbar];
	for (const run of runs) nodes.push(list.add(runCard(ctx, run), run.id));
	list.refresh();
	if (runs.length >= PAGE) {
		const more = el("button.load-more", { text: "加载更多" });
		more.addEventListener("click", async () => {
			more.disabled = true;
			try {
				const next =
					(await ton("runs", "--limit", String(PAGE), "--offset", String(loaded), ...(runsShowEmpty ? ["--all"] : [])))
						.runs ?? [];
				loaded += next.length;
				for (const run of next) more.before(list.add(runCard(ctx, run), run.id));
				list.refresh();
				if (next.length < PAGE) more.remove();
			} catch (error) {
				ctx.toast(`加载失败：${errorText(error)}`);
			}
			more.disabled = false;
		});
		nodes.push(more);
	}
	if (foot) nodes.push(foot);
	return nodes;
}

function runCard(ctx, run) {
	const report = run.decision === "report";
	const body = el(
		"div.item-body",
		{},
		el(
			"div.item-title-row",
			{},
			el("span.item-title", { text: shortTime(run.started_at) }),
			report ? el("span.badge.ok", {}, el("span.badge-dot"), "上报") : el("span.badge.muted", {}, el("span.badge-dot"), "静默"),
			run.error ? el("span.badge.bad", {}, el("span.badge-dot"), "错误") : null,

			run.fallback ? el("span.badge.warn", { text: "降级" }) : null,
		),
		run.reason ? el("div.item-why", { text: run.reason }) : null,
		el("div.item-meta", {
			text: [
				`#${run.id}`,
				...(run.candidates > 0 ? [`候选 ${run.candidates}`] : []),
				...(run.model_calls > 0 ? [`模型调用 ${run.model_calls}`] : []),
			].join(" · "),
		}),
		Object.keys(run.probes ?? {}).length > 0 ? el("div.run-probes", {}, ...probeChips(run.probes)) : null,
	);
	const card = el("article.run", {}, el(`div.tile${report ? ".ok" : ""}`, {}, icon(report ? "pulse" : "moon", 16)), body);
	body.append(
		el(
			"div.item-actions",
			{},
			el(
				"button.link",
				{
					onclick: () => {
						const existing = card.querySelector(".run-detail");
						if (existing) {
							existing.remove();
							return;
						}
						card.append(runDetail(run));
					},
				},
				"事件明细",
				icon("chevron", 12),
			),
			deleteButton(ctx, "run", run.id),
		),
	);
	return card;
}

export const runsTab = {
	label: "日志",
	icon: "pulse",
	hidden: true,
	render: renderRuns,
	leave() {
		runsShowEmpty = false;
	},
};
