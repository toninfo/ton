// Long-term memory tab: Shui's saved facts and preferences, with per-entry deletion.

import { el, errorText, shortTime, ton } from "../../common.js";
import { confirmIconButton, emptyState } from "../../ui-kit.js";

const MEMORY_KIND_LABEL = {
	summary: "摘要",
	preference: "偏好",
	followup: "跟进",
	fact: "事实",
	note: "备注",
};

async function renderMemory(ctx) {
	const memoryData = await ton("self", "memory").catch(() => null);
	const entries = Array.isArray(memoryData?.entries) ? memoryData.entries : [];
	if (entries.length === 0) return [emptyState("book", "还没有长期记忆")];
	const list = el("div.ov-runs", {});
	for (const entry of entries) {
		const when = new Date(entry.at);
		const time = Number.isFinite(when.getTime()) ? shortTime(entry.at) : entry.at || "";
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
				el("span.ov-run-meta", { text: time }),
				remove,
			),
			el("div.ov-run-note.ov-memory-text", { text: entry.text || "" }),
		);
		list.append(article);
	}
	return [list];
}

export const memoryTab = {
	label: "长期记忆",
	icon: "book",
	hidden: true,
	render: renderMemory,
};
