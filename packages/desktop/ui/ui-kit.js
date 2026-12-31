// Small shared DOM builders and controls used by the panel tabs.
import { copyText, el, errorText, ton } from "./common.js";
import { icon } from "./icons.js";

export function iconButton(name, title, onclick, cls = "small") {
	return el(
		`button.${cls}.icon-button`,
		{ type: "button", "data-tip": title, "aria-label": title, onclick },
		icon(name, 17),
	);
}

export function confirmIconButton(name, title, onConfirm, confirmTip = "确认删除？", onArm) {
	const button = iconButton(name, title, () => {
		if (!button.classList.contains("armed")) {
			button.classList.add("armed");
			button.replaceChildren(icon("check", 14));
			button.setAttribute("data-tip", confirmTip);
			onArm?.();
			clearTimeout(timer);
			timer = setTimeout(() => {
				button.classList.remove("armed");
				button.replaceChildren(icon(name, 14));
				button.setAttribute("data-tip", title);
			}, 3000);
			return;
		}
		clearTimeout(timer);
		button.classList.remove("armed");
		button.replaceChildren(icon(name, 14));
		button.setAttribute("data-tip", title);
		onConfirm();
	});
	let timer;
	return button;
}

export function locateBar(ctx) {
	const item = ctx.locateItem;
	if (!item?.id) return null;
	const clear = () => {
		ctx.locateItem = null;
		ctx.search.activity = "";
		ctx.search.history = "";
		ctx.search.inbox = "";
		void ctx.navigate(ctx.current);
	};
	const actions = [
		iconButton("copy", "复制事项 ID", async (event) => {
			event.stopPropagation();
			const ok = await copyText(item.id);
			ctx.toast?.(ok ? "已复制事项 ID" : "复制失败");
		}),
	];
	if (item.sourcePath || item.origin === "zentao") {
		actions.push(
			el("button.small", {
				type: "button",
				text: "打开来源",
				onclick: async (event) => {
					const button = event.currentTarget;
					if (button.disabled) return;
					button.disabled = true;
					try {
						const result = await ton("act", item.id, "--action", "open");
						if (result?.message) ctx.toast?.(result.message);
					} catch (error) {
						ctx.toast?.(`打开失败：${errorText(error)}`);
					} finally {
						button.disabled = false;
					}
				},
			}),
		);
	}
	if (ctx.current !== "inbox") {
		actions.push(
			el("button.small", {
				type: "button",
				text: "待办",
				onclick: () => {
					ctx.search.inbox = "";
					void ctx.navigate("inbox");
				},
			}),
		);
	}
	actions.push(el("button.small", { type: "button", text: "显示全部", onclick: clear }));
	return el(
		"div.locate-bar",
		{},
		icon("search", 13),
		el("span.locate-text", { text: `已定位：${item.title || item.id}`, "data-tip": item.title || item.id }),
		el("span.spacer"),
		...actions,
	);
}

export function emptyState(name, title, text) {
	return el(
		"div.empty",
		{},
		el("div.empty-icon", {}, icon(name, 22)),
		el("div.empty-title", { text: title }),
		text ? el("div.empty-text", { text }) : null,
	);
}

export function cardHead(name, title) {
	return el("div.card-head", {}, el("div.tile", {}, icon(name, 15)), el("h3", { text: title }));
}

export function healthRow(label, tone, detail) {
	return el(
		"div.health-row",
		{},
		el(`span.health-dot.${tone}`),
		el("span.health-label", { text: label }),
		el("span.health-detail", { text: detail }),
	);
}

export function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
	return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function copyButton(text) {
	return el(
		"button.copy",
		{
			onclick: async (event) => {
				const button = event.currentTarget;
				const ok = await copyText(text);
				button.replaceChildren(icon("copy", 13), document.createTextNode(ok ? "已复制" : "复制失败"));
			},
		},
		icon("copy", 13),
		"复制",
	);
}

export function copyIconButton(getText) {
	const button = el("button.copy-icon", { type: "button", title: "复制", "aria-label": "复制" }, icon("copy", 14));
	button.addEventListener("click", async () => {
		const text = typeof getText === "function" ? getText() : getText;
		const ok = await copyText(text);
		button.replaceChildren(icon(ok ? "check" : "x", 14));
		setTimeout(() => button.replaceChildren(icon("copy", 14)), 1200);
	});
	return button;
}

export function field(label, hint, input) {
	const stretch = input.tagName === "TEXTAREA" ? ".wide" : "";
	return el(`label.field${stretch}`, {}, el("span.field-label", { text: label }), input, hint ? el("span.field-hint", { text: hint }) : null);
}
