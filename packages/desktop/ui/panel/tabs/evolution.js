// Evolution tab: Shui's weekly summary, long-term goals, reflections and snapshots.

import { el, ton } from "../../common.js";
import { emptyState } from "../../ui-kit.js";

async function renderEvolution() {
	const evolutionData = await ton("self", "evolution").catch(() => null);
	const goals = Array.isArray(evolutionData?.goals) ? evolutionData.goals : [];
	const reflections = Array.isArray(evolutionData?.reflections) ? evolutionData.reflections : [];
	const summary = typeof evolutionData?.weekly_summary === "string" ? evolutionData.weekly_summary : "";
	const counts = evolutionData?.snapshots?.counts ?? {};
	const snapshotText = Object.entries(counts)
		.map(([category, count]) => `${category} ${count}`)
		.join(" · ");
	const nodes = [
		summary ? el("article.ov-run", {}, el("div.ov-run-note.ov-memory-text", { text: summary })) : null,
		goals.length
			? el(
					"article.ov-run",
					{},
					el("div.ov-run-meta", { text: "长期目标" }),
					el("div.ov-run-note.ov-memory-text", { text: goals.join("；") }),
				)
			: null,
		...reflections.slice(-10).reverse().map((entry) =>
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
		snapshotText ? el("div.ov-run-meta", { text: `快照：${snapshotText}` }) : null,
	].filter(Boolean);
	if (nodes.length === 0) return [emptyState("sparkles", "还没有进化记录")];
	return [el("div.ov-runs", {}, ...nodes)];
}

export const evolutionTab = {
	label: "进化",
	icon: "sparkles",
	hidden: true,
	render: renderEvolution,
};
