// Evolution tab: Shui's weekly summary, long-term goals, reflections and snapshots.

import { el, errorText, ton } from "../../common.js";
import { emptyState } from "../../ui-kit.js";

async function renderEvolution(ctx) {
	const [evolutionData, archiveData] = await Promise.all([
		ton("self", "evolution").catch(() => null),
		ton("self", "archive", "--limit", "10").catch(() => null),
	]);
	const goals = Array.isArray(evolutionData?.goals) ? evolutionData.goals : [];
	const reflections = Array.isArray(evolutionData?.reflections) ? evolutionData.reflections : [];
	const summary = typeof evolutionData?.weekly_summary === "string" ? evolutionData.weekly_summary : "";
	const counts = evolutionData?.snapshots?.counts ?? {};
	const snapshotText = Object.entries(counts)
		.map(([category, count]) => `${category} ${count}`)
		.join(" · ");
	const history = evolutionData?.history ?? {};
	const changeTime = (at) => String(at ?? "").slice(0, 16).replace("T", " ");
	const restoreButton = (field, at) =>
		el("button.link", {
			type: "button",
			text: "恢复",
			onclick: async () => {
				try {
					await ton("self", "restore-field", "--field", field, "--at", at);
					ctx.toast("已恢复历史版本");
					await ctx.navigate("evolution");
				} catch (error) {
					ctx.toast(`恢复失败：${errorText(error)}`);
				}
			},
		});
	const historyFields = [
		["intro", "自我介绍", "text"],
		["narrative", "自述", "text"],
		["embodiment", "形象", "text"],
		["current_focus", "最近琢磨", "text"],
		["traits", "性格", "list"],
		["values", "价值观", "list"],
		["boundaries", "边界", "list"],
		["voice", "说话方式", "list"],
		["hobbies", "爱好", "list"],
		["limits", "限制", "list"],
		["open_questions", "开放问题", "list"],
		["tensions", "矛盾", "list"],
		["goals", "目标", "list"],
	];
	const historySections = historyFields.flatMap(([field, label, kind]) => {
		const entries = Array.isArray(history[field]) ? history[field] : [];
		if (entries.length === 0) return [];
		const rows = [...entries].reverse().map((entry) => {
			const value = kind === "text" ? String(entry.text ?? "") : (entry.items ?? []).join("；");
			return el(
				"article.ov-run",
				{},
				el(
					"div.ov-run-head",
					{},
					el("span.ov-run-title", { text: label }),
					el("span.spacer"),
					el("span.ov-run-meta", { text: changeTime(entry.at) }),
					restoreButton(field, entry.at),
				),
				el("div.ov-run-note.ov-memory-text", { text: value }),
			);
		});
		return [
			el(
				`details.ov-fold.ov-history${field === "intro" ? "" : ""}`,
				{ open: field === "intro" },
				el("summary.ov-summary", {}, el("h3", { text: `${label}历史（${entries.length}）` })),
				el("div.ov-runs", {}, ...rows),
			),
		];
	});
	const identityEntries = Array.isArray(history.identity) ? history.identity : [];
	const identitySection = identityEntries.length
		? el(
				"details.ov-fold.ov-history",
				{},
				el("summary.ov-summary", {}, el("h3", { text: `身份设定历史（${identityEntries.length}）` })),
				el(
					"div.ov-runs",
					{},
					...identityEntries.map((entry) =>
						el(
							"article.ov-run",
							{},
							el(
								"div.ov-run-head",
								{},
								el("span.ov-run-title", { text: "身份设定" }),
								el("span.spacer"),
								el("span.ov-run-meta", { text: changeTime(entry.at) }),
								el("button.link", {
									type: "button",
									text: "恢复",
									onclick: async () => {
										try {
											await ton("self", "restore", "identity", entry.snapshot);
											ctx.toast("已恢复历史版本");
											await ctx.navigate("evolution");
										} catch (error) {
											ctx.toast(`恢复失败：${errorText(error)}`);
										}
									},
								}),
							),
							el("div.ov-run-note.ov-memory-text", { text: String(entry.text ?? "") }),
						),
					),
				),
			)
		: null;
	const archiveCategories = (Array.isArray(archiveData?.categories) ? archiveData.categories : []).filter(
		(category) => Number(category?.total) > 0,
	);
	const restoreArchive = async (kind, id) => {
		try {
			if (id) await ton("self", "archive-restore", kind, id);
			else await ton("self", "archive-restore", kind, "--all");
			ctx.toast(id ? "已恢复" : "已全部恢复");
			await ctx.navigate("evolution");
		} catch (error) {
			ctx.toast(`恢复失败：${errorText(error)}`);
		}
	};
	const archiveSection = archiveCategories.length
		? el(
				"details.ov-fold.ov-history",
				{},
				el("summary.ov-summary", {}, el("h3", { text: "归档" })),
				el(
					"div.ov-runs",
					{},
					...archiveCategories.map((category) =>
						el(
							"div",
							{},
							el(
								"div.ov-run-head",
								{},
								el("span.ov-run-title", { text: `${category.label}（${category.total}）` }),
								el("span.spacer"),
								category.restorable
									? el("button.link", {
											type: "button",
											text: "全部恢复",
											onclick: () => void restoreArchive(category.kind),
										})
									: null,
							),
							el(
								"div.ov-runs",
								{},
								...(Array.isArray(category.items) ? category.items : []).map((item) =>
									el(
										"article.ov-run",
										{},
										el(
											"div.ov-run-head",
											{},
											el("span.ov-run-title", { text: item.label || category.label }),
											el("span.spacer"),
											el("span.ov-run-meta", { text: changeTime(item.at) }),
											item.restorable
												? el("button.link", {
														type: "button",
														text: "恢复",
														onclick: () => void restoreArchive(category.kind, item.id),
													})
												: null,
										),
										el("div.ov-run-note.ov-memory-text", { text: String(item.text ?? "") }),
										category.kind === "feedback" && item.reason
											? el("div.ov-run-meta", { text: String(item.reason) })
											: null,
									),
								),
							),
						),
					),
				),
			)
		: null;
	const mirrorLines = Array.isArray(evolutionData?.mirror_lines) ? evolutionData.mirror_lines : [];
	const consistencyLines = Array.isArray(evolutionData?.consistency?.lines) ? evolutionData.consistency.lines : [];
	const mirrorGroup = mirrorLines.length
		? el(
				"section.ov-group",
				{},
				el("h3", { text: "近况" }),
				el(
					"div.ov-runs",
					{},
					mirrorLines.map((line) => el("div.ov-run-note.ov-memory-text", { text: line })),
				),
			)
		: null;
	const consistencyGroup = consistencyLines.length
		? el(
				"section.ov-group",
				{},
				el("h3", { text: "自我模型提醒" }),
				el(
					"div.ov-runs",
					{},
					consistencyLines.map((line) => el("div.ov-run-note.ov-memory-text", { text: line })),
				),
			)
		: null;
	const changeEffects = Array.isArray(evolutionData?.change_effects) ? evolutionData.change_effects : [];
	const effectsGroup = changeEffects.length
		? el(
				"section.ov-group",
				{},
				el("h3", { text: "自我改动效果" }),
				el(
					"div.ov-runs",
					{},
					...changeEffects.map((effect) => {
						const labels =
							(Array.isArray(effect?.fields) ? effect.fields : [])
								.map((field) => field.label || field.field)
								.join("、") || "自我";
						const tone = !effect?.compared
							? "观察中"
							: effect.worse
								? "变差"
								: effect.better
									? "变好"
									: "持平";
						const rollback = effect?.can_revert
							? el("button.link", {
									type: "button",
									text: "回滚这次改动",
									onclick: async () => {
										const id = effect.check?.id;
										if (!id) return;
										try {
											await ton("self", "restore-change", "--id", id);
											ctx.toast("已回滚这次改动");
											await ctx.navigate("evolution");
										} catch (error) {
											ctx.toast(`回滚失败：${errorText(error)}`);
										}
									},
								})
							: null;
						const history = Array.isArray(effect?.history) ? effect.history : [];
						const earlier = history.slice(0, -1).slice(-4).reverse();
						const verdictLabels = { pending: "观察中", worse: "变差", better: "变好", same: "持平" };
						const historyLine = earlier.length
							? el("div.ov-run-meta", {
									text: `此前：${earlier
										.map((entry) => `${changeTime(entry.at)} ${verdictLabels[entry.verdict] ?? entry.verdict}`)
										.join(" · ")}`,
								})
							: null;
						return el(
							"article.ov-run",
							{},
							el(
								"div.ov-run-head",
								{},
								el("span.ov-run-title", { text: `${labels} · ${tone}` }),
								el("span.spacer"),
								el("span.ov-run-meta", { text: changeTime(effect?.check?.at) }),
								rollback,
							),
							el("div.ov-run-note.ov-memory-text", { text: String(effect?.summary ?? "") }),
							historyLine,
						);
					}),
				),
			)
		: null;
	const nodes = [
		effectsGroup,
		mirrorGroup,
		consistencyGroup,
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
		...historySections,
		identitySection,
		archiveSection,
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
