// Long-term memory tab: Shui's saved facts and learned rules, with per-entry removal.

import { el, errorText, shortTime, ton } from "../../common.js";
import { confirmIconButton, emptyState } from "../../ui-kit.js";

const MEMORY_KIND_LABEL = {
	summary: "摘要",
	preference: "偏好",
	followup: "跟进",
	fact: "事实",
	note: "备注",
};

const RULE_SECTIONS = [
	["approval", "自动放行"],
	["ignore", "默认忽略"],
	["experience", "经验"],
];

function timeLabel(value) {
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? shortTime(value) : String(value ?? "").slice(0, 10);
}

async function renderMemory(ctx) {
	const [memoryData, rulesData] = await Promise.all([
		ton("self", "memory").catch(() => null),
		ton("self", "rules").catch(() => null),
	]);
	const entries = Array.isArray(memoryData?.entries) ? memoryData.entries : [];
	const rules = {
		approval: Array.isArray(rulesData?.approval) ? [...rulesData.approval] : [],
		ignore: Array.isArray(rulesData?.ignore) ? [...rulesData.ignore] : [],
		experience: Array.isArray(rulesData?.experience) ? [...rulesData.experience] : [],
	};
	const list = el("div.ov-runs", {});
	for (const entry of entries) {
		const article = el("article.ov-run.ov-memory");
		const remove = confirmIconButton("trash", "删除这条记忆", () => {
			void ton("self", "memory", "forget", "--id", entry.id)
				.then(() => {
					article.remove();
					if (!list.querySelector(".ov-run")) list.replaceChildren(emptyState("book", "还没有长期记忆"));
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
				el("span.ov-run-meta", { text: timeLabel(entry.at) }),
				remove,
			),
			el("div.ov-run-note.ov-memory-text", { text: entry.text || "" }),
			el("div.ov-run-meta", {
				text: [
					entry.source ? `来源：${entry.source}` : "来源：未记录",
					entry.use_count > 0
						? `引用 ${entry.use_count} 次${entry.last_used_at ? ` · 最近 ${timeLabel(entry.last_used_at)}` : ""}`
						: "尚未引用",
				].join(" · "),
			}),
		);
		list.append(article);
	}
	if (entries.length === 0) list.replaceChildren(emptyState("book", "还没有长期记忆"));

	const rulesRoot = el("div", {});
	const renderRules = () => {
		const sections = [];
		for (const [kind, label] of RULE_SECTIONS) {
			const items = rules[kind];
			if (items.length === 0) continue;
			const rows = el("div.ov-runs", {});
			for (const item of items) {
				const article = el("article.ov-run.ov-memory", { dataset: { ruleId: item.id, ruleKind: kind } });
				const revoke = el("button.link", {
					type: "button",
					text: "撤销",
					"aria-label": `撤销这条${label}规则`,
					onclick: async (event) => {
						const button = event.currentTarget;
						if (button.disabled) return;
						button.disabled = true;
						try {
							await ton("self", "rules", "remove", kind, item.id);
							rules[kind] = rules[kind].filter((entry) => entry.id !== item.id);
							ctx.toast("已撤销规则");
							renderRules();
						} catch (error) {
							button.disabled = false;
							ctx.toast(`撤销失败：${errorText(error)}`);
						}
					},
				});
				const used = kind === "experience" ? (item.usedCount ?? 0) : (item.hits ?? 0);
				const usageText = [
					used > 0 ? `命中 ${used} 次` : "尚未命中",
					item.lastUsedAt ? `最近 ${timeLabel(item.lastUsedAt)}` : "",
					item.sourceItemTitle ? `来自「${item.sourceItemTitle}」` : "",
					!item.sourceItemTitle && item.evidence ? `证据：${String(item.evidence).slice(0, 80)}` : "",
				]
					.filter(Boolean)
					.join(" · ");
				article.append(
					el(
						"div.ov-run-head",
						{},
						el("span.badge.muted", { text: label }),
						item.stale ? el("span.badge.warn", { text: "长期未命中" }) : null,
						el("span.spacer"),
						el("span.ov-run-meta", { text: timeLabel(item.createdAt) }),
						revoke,
					),
					el("div.ov-run-note.ov-memory-text", { text: item.label || "" }),
					el("div.ov-run-meta.ov-rule-meta", { text: usageText }),
				);
				rows.append(article);
			}
			sections.push(el("section.ov-group", {}, el("h3", { text: `${label}（${items.length}）` }), rows));
		}
		if (sections.length === 0) {
			rulesRoot.replaceChildren();
			return;
		}
		rulesRoot.replaceChildren(el("section.ov-group", {}, el("h3", { text: "已学规则" }), ...sections));
	};
	renderRules();
	return [list, rulesRoot].filter((node) => node.childNodes.length > 0 || node === list);
}

export const memoryTab = {
	label: "长期记忆",
	icon: "book",
	hidden: true,
	render: renderMemory,
};
