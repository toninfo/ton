// History tab: closed items with server-side paging.

import { el, errorText, ton } from "../../common.js";
import { emptyState, locateBar } from "../../ui-kit.js";
import { PAGE } from "../context.js";
import { deleteButton, itemNode, selectableList } from "../items.js";

async function renderHistory(ctx) {
	const query = ctx.locateItem?.id || ctx.search.history;
	const history = await ton("inbox", "--history", "--limit", String(PAGE), "--offset", "0", ...(query ? ["--query", query] : []));
	const search = ctx.searchField("history", "搜索历史，回车");
	if (history.items.length === 0) {
		return [locateBar(ctx), search, emptyState("list", query ? "没有匹配的历史" : "还没有历史")].filter(Boolean);
	}
	const list = selectableList(ctx, "item", null);
	const node = (item) => list.add(itemNode(ctx, item, [() => deleteButton(ctx, "item", item.id)]), item.id);
	const nodes = [locateBar(ctx), search, list.toolbar, ...history.items.map(node)].filter(Boolean);
	list.refresh();
	if (history.items.length >= PAGE) {
		let offset = history.items.length;
		const more = el("button.load-more", { text: "加载更多" });
		more.addEventListener("click", async () => {
			more.disabled = true;
			try {
				const next = await ton(
					"inbox",
					"--history",
					"--limit",
					String(PAGE),
					"--offset",
					String(offset),
					...(query ? ["--query", query] : []),
				);
				offset += next.items.length;
				for (const item of next.items) more.before(node(item));
				list.refresh();
				if (next.items.length < PAGE) more.remove();
			} catch (error) {
				ctx.toast(`加载失败：${errorText(error)}`);
			}
			more.disabled = false;
		});
		nodes.push(more);
	}
	return nodes;
}

export const historyTab = {
	label: "历史",
	icon: "list",
	render: renderHistory,
	hidden: true,
};
