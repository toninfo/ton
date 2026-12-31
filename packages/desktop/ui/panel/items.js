// Shared work-item cards, traces, answer box and the selectable-list widget.

import { assistantAvatarSrc, el, errorText, relativeTime, shortTime, STATE_LABEL, ton } from "../common.js";
import { icon, sourceIcon } from "../icons.js";
import { confirmIconButton, copyButton, iconButton } from "../ui-kit.js";
import { BULK_CHUNK } from "./context.js";

const URGENCY_TONE = { p0: "bad", p1: "warn", p2: "ok", p3: "muted" };
const CLOSE_LABEL = {
	user: "已处理",
	not_mine: "不是我的事",
	agent_done: "代理已完成",
	false_positive: "误判",
	resolved: "来源已解决",
	handled_elsewhere: "已处理",
	expired: "已过期",
	recovered: "来源已恢复",
	migrated: "已迁移",
	duplicate_merged: "重复合并",
	accepted_partial: "接受已完成部分",
	verification_closed: "验收后关闭",
	user_cancelled: "已手动停止",
};

const NOTE_LABEL = { progress: "进行中", done: "已完成", blocked: "被卡住", failed: "失败" };
const NOTE_ICON = { progress: "clock", done: "check", blocked: "warn", failed: "fail" };
const NOTE_TONE = { progress: "muted", done: "ok", blocked: "warn", failed: "bad" };
const RESULT_LABEL = { draft: "草稿已备好", launched: "已启动", created: "已记待办", manual: "需手动", failed: "失败" };
const RESULT_TONE = { draft: "ok", launched: "ok", created: "ok", manual: "muted", failed: "bad" };
// Follow-up state of a coding-agent launch (`entry.status`), richer than the launch `result`.
const AGENT_STATUS_LABEL = {
	launched: "已启动",
	running: "运行中",
	progress: "进行中",
	done: "已完成",
	failed: "失败",
	blocked: "被卡住",
	closed: "已关闭",
	timeout: "超时未回报",
	verifying: "等外部结果",
	waiting_user: "等你回复",
};
const AGENT_STATUS_TONE = {
	launched: "ok",
	running: "ok",
	progress: "muted",
	done: "ok",
	failed: "bad",
	blocked: "warn",
	closed: "muted",
	timeout: "warn",
	verifying: "muted",
	waiting_user: "warn",
};

function noteNode(note) {
	const tone = NOTE_TONE[note.status] ?? "muted";
	const mark = el("span.act-note-icon", { title: NOTE_LABEL[note.status] ?? note.status }, icon(NOTE_ICON[note.status] ?? "check", 14));
	const node = el(
		`div.act-note.${tone}`,
		{},
		mark,
		el("span.act-note-text", { text: note.message }),
		el("span.act-note-when", { text: shortTime(note.ts) }),
	);
	if (note.evidence) node.append(el("div.act-evidence", { text: note.evidence, title: note.evidence }));
	return node;
}

function activityResultMeta(entry) {
	if (entry.kind === "draft") {
		if (entry.result === "skipped") return { label: "已跳过", tone: "muted", glyph: "clock" };
		if (entry.result === "failed") return { label: "失败", tone: "bad", glyph: "fail" };
		return { label: "草稿已备好", tone: "ok", glyph: "draft" };
	}
	const status = entry.status;
	const label = status ? (AGENT_STATUS_LABEL[status] ?? status) : (RESULT_LABEL[entry.result] ?? entry.result);
	const tone = status ? (AGENT_STATUS_TONE[status] ?? "muted") : (RESULT_TONE[entry.result] ?? "muted");
	const glyph = tone === "bad" ? "fail" : tone === "warn" ? "warn" : entry.kind === "draft" ? "draft" : "code";
	return { label, tone, glyph };
}

function verificationNode(verification) {
	const checks = Array.isArray(verification.checks) ? verification.checks : [];
	const passed = checks.filter((check) => check?.status === "passed").length;
	const label =
		verification.verdict === "done"
			? "验收通过"
			: verification.verdict === "unknown"
				? "验收未知"
				: checks.length > 0
					? `验收未通过 ${passed}/${checks.length}`
					: "验收未通过";
	const node = el(
		"div.act-verification",
		{},
		el("span.act-verification-label", { text: label }),
		el("span.act-verification-text", { text: verification.reason || "" }),
		el("span.act-stage-when", { text: shortTime(verification.ts) }),
	);
	for (const check of checks.filter((entry) => entry?.status !== "passed").slice(0, 8)) {
		node.append(
			el("div.act-verification-check", {
				text: `未通过：${check.item || ""}${check.reason ? `（${check.reason}）` : ""}`,
			}),
		);
	}
	return node;
}

function itemNode(ctx, item, buttons) {
	const urgency = (item.urgency ?? "P3").toLowerCase();
	const tone = URGENCY_TONE[urgency] ?? "muted";
	const quiet = item.snooze_until
		? `稍后至 ${shortTime(item.snooze_until)}`
		: item.muted_until
			? `静默至 ${shortTime(item.muted_until)}`
			: "";
	const meta = [
		quiet || STATE_LABEL[item.state] || item.state,
		item.context || item.source_label,
		relativeTime(item.observed_at),
		item.close_reason ? `（${CLOSE_LABEL[item.close_reason] ?? item.close_reason}）` : "",
	]
		.filter(Boolean)
		.join(" · ");
	const verificationChecks = Array.isArray(item.verification_checks) ? item.verification_checks : [];
	const verificationPassed = verificationChecks.filter((check) => check?.status === "passed").length;
	const verificationLabel =
		verificationChecks.length > 0 ? `验收 ${verificationPassed}/${verificationChecks.length}` : "验收未通过";
	const body = el(
		"div.item-body",
		{},
		el(
			"div.item-title-row",
			{},
			el("span.item-title", { text: item.title, title: item.title }),
			item.auto_agent
				? el(
						"span.auto-badge",
						{ title: "已授权自动执行", "aria-label": "已授权自动执行" },
						icon("bolt", 11),
					)
				: null,
			item.needs_approval ? el("span.badge.warn", { text: "需确认" }) : null,
			item.verification_failed
				? el("span.badge.warn", { text: verificationLabel })
				: item.needs_answer
					? el("span.badge.warn", { text: "待回复" })
					: null,
			item.duplicate_count > 1
				? el("span.badge.muted", {
						text: `重复 ×${item.duplicate_count}`,
						title: item.duplicate_latest || "",
					})
				: null,
			item.occurrence_count > 1
				? el("span.badge.muted", {
						text: `发生 ${item.occurrence_count} 次`,
						title: item.occurrence_previous_at ? `上次 ${shortTime(item.occurrence_previous_at)}` : "",
					})
				: null,
			item.urgency && urgency !== "p3" ? el(`span.badge.${tone}`, { text: item.urgency }) : null,
		),
		item.why ? el("div.item-why", { text: item.why }) : null,
		item.duplicate_count > 1
			? el("div.item-meta", {
					text: `合并 ${item.duplicate_count - 1} 条重复${item.duplicate_latest ? ` · 最近：${item.duplicate_latest}` : ""}`,
					title: item.duplicate_latest || "",
				})
			: null,
		item.occurrence_count > 1
			? el("div.item-meta", {
					text: `同类事件第 ${item.occurrence_count} 次${item.occurrence_previous_at ? ` · 上次 ${shortTime(item.occurrence_previous_at)}` : ""}`,
				})
			: null,
		item.excerpt || item.source_path
			? el(
					"details.origin",
					{},
					el("summary", { text: "看原文" }),
					item.excerpt ? el("pre", { text: item.excerpt }) : null,
					item.source_path ? el("div.item-meta.origin-path", { text: item.source_path }) : null,
				)
			: null,
		el("div.item-meta", { text: meta }),
		...verificationChecks
			.filter((check) => check?.status !== "passed")
			.slice(0, 5)
			.map((check) =>
				el("div.item-meta.verification-check", {
					text: `未通过：${check.item || ""}${check.reason ? `（${check.reason}）` : ""}`,
				}),
			),
	);
	const node = el(
		`article.item.${urgency}`,
		{},
		el(
			`div.tile${tone === "muted" ? "" : `.${tone}`}`,
			{},
			item.notify_by === "auto"
				? el("img.tile-avatar", { src: assistantAvatarSrc("assistant-avatar.png"), alt: "" })
				: icon(sourceIcon(item), 17),
		),
		body,
	);
	const row = el("div.item-actions");
	for (const make of buttons) row.append(make(node));
	row.append(
		el(
			"button.link.icon-button",
			{ type: "button", title: "详情", "aria-label": "详情", onclick: (event) => void openTrace(ctx, item, node, event.currentTarget) },
			icon("chevron", 12),
		),
	);
	body.append(row);
	return node;
}

function legacyTrace(result) {
	const lines = (result.events ?? []).map(
		(event) =>
			`${shortTime(event.ts)}  #${event.run_id ?? "-"}  ${event.actor}  ${event.action}  ${event.detail ? JSON.stringify(event.detail) : ""}`,
	);
	return el(
		"div.trace",
		{},
		el("pre", {
			text: `server=${result.server}  stream=${result.stream}  item_key=${result.item_key}\n\n${lines.join("\n")}`,
		}),
		result.payload ? el("pre", { text: JSON.stringify(result.payload, null, 2) }) : null,
	);
}

function traceView(result) {
	const work = result.work;
	if (!work || !Array.isArray(work.attempts) || work.attempts.length === 0) return legacyTrace(result);
	const box = el("div.trace");
	const item = result.item;
	if (item && (item.why || item.excerpt)) {
		box.append(
			el(
				"div.act-context",
				{},
				el("div.act-context-label", { text: "原始消息与背景" }),
				item.why ? el("div.act-context-why", { text: item.why }) : null,
				item.excerpt ? el("pre", { text: item.excerpt }) : null,
			),
		);
	}
	const latestAttempt = work.attempts[work.attempts.length - 1];
	const currentLabel =
		work.kind === "draft"
			? activityResultMeta({ kind: "draft", result: latestAttempt?.result, status: work.status }).label
			: (AGENT_STATUS_LABEL[work.status] ?? work.status);
	box.append(
		el(
			"div.act-trace-head",
			{},
			el("span.act-stage-label", { text: `${work.attempts.length} 次尝试` }),
			currentLabel ? el("span.act-trace-status", { text: `当前：${currentLabel}` }) : null,
		),
	);
	work.attempts.forEach((attempt, index) => {
		const meta = activityResultMeta(attempt);
		const block = el(
			"div.act-attempt",
			{},
			el(
				"div.act-attempt-head",
				{},
				el("span.act-attempt-title", { text: `第 ${index + 1} 次` }),
				el(`span.badge.${meta.tone}`, {}, el("span.badge-dot"), meta.label),
				el("span.act-attempt-when", { text: shortTime(attempt.ts) }),
			),
			el("div.act-attempt-meta", {
				text: [attempt.trigger === "manual" ? "手动启动" : "自动处理", attempt.run_id ? `#${attempt.run_id}` : "", attempt.message]
					.filter(Boolean)
					.join(" · "),
			}),
		);
		if (attempt.kind === "draft") {
			if (attempt.text) {
				block.append(
					el("div.act-draft", {}, el("pre", { text: attempt.text }), el("div.act-draft-foot", {}, copyButton(attempt.text))),
				);
			}
			if (attempt.skip_reason) block.append(el("div.act-skip", { text: attempt.message || "上下文不足，未起草" }));
			if (!attempt.text && !attempt.skip_reason) block.append(el("div.act-attempt-empty", { text: "没有生成草稿" }));
		} else {
			const notes = attempt.notes ?? [];
			for (const note of notes) block.append(noteNode(note));
			for (const answer of attempt.answers ?? []) {
				block.append(
					el(
						"div.act-answer",
						{},
						el("span.act-answer-label", { text: "你的回答" }),
						el("span.act-answer-text", { text: answer.text }),
						el("span.act-stage-when", { text: shortTime(answer.ts) }),
					),
				);
			}
			if (attempt.beats?.count > 0) {
				block.append(
					el("div.act-attempt-beats", {
						text: `${attempt.beats.count} 次心跳${attempt.beats.last_ts ? ` · 最近 ${shortTime(attempt.beats.last_ts)}` : ""}`,
					}),
				);
			}
			if (attempt.verification) block.append(verificationNode(attempt.verification));
			if (notes.length === 0 && !attempt.verification) {
				block.append(el("div.act-attempt-empty", { text: "还没有执行回写" }));
			}
		}
		box.append(block);
	});
	if (work.logs) {
		const logs = el("div.act-trace-logs", {}, el("div.act-stage-label", { text: "日志尾部" }));
		for (const [name, label] of [
			["auto", "执行日志"],
			["verify", "验收日志"],
		]) {
			const log = work.logs[name];
			const summary = log?.exists
				? `${label} · ${log.lines} 行${log.truncated ? "（截断）" : ""}`
				: `${label} · 没有日志`;
			const details = el("details.act-log", {}, el("summary", { text: summary }));
			if (log?.exists) {
				details.append(el("div.act-log-path", { text: log.path }), el("pre", { text: log.text || "（空）" }));
			}
			logs.append(details);
		}
		box.append(logs);
	}
	const raw = el("details.act-raw", {}, el("summary", { text: "原始事件" }));
	raw.append(
		el("pre", {
			text: (result.events ?? [])
				.map(
					(event) =>
						`${shortTime(event.ts)}  #${event.run_id ?? "-"}  ${event.actor}  ${event.action}  ${event.detail ? JSON.stringify(event.detail) : ""}`,
				)
				.join("\n"),
		}),
	);
	box.append(raw);
	return box;
}

async function openTrace(ctx, item, node, button, openSet = null) {
	const existing = node.querySelector(".trace");
	if (existing) {
		existing.remove();
		openSet?.delete(item.id);
		return;
	}
	button.disabled = true;
	try {
		let result;
		try {
			result = await ton("trace", item.id, "--tail", "120");
		} catch {
			// Older CLI without --tail.
			result = await ton("trace", item.id);
		}
		openSet?.add(item.id);
		const view = traceView(result);
		const actions = node.querySelector(".act-foot, .item-actions");
		if (actions) actions.before(view);
		else node.append(view);
	} catch (error) {
		ctx.toast(`读取失败：${errorText(error)}`);
	} finally {
		button.disabled = false;
	}
}

const ackButton = (ctx, item, text, label, ...args) => () =>
	el("button.small", { text, onclick: (event) => void ctx.action(event.currentTarget, label, "ack", item.id, ...args) });

const iconAckButton = (ctx, item, name, title, label, ...args) => () =>
	iconButton(name, title, (event) => void ctx.action(event.currentTarget, label, "ack", item.id, ...args));

function markWorkingButton(button) {
	button.disabled = true;
	button.classList.add("working");
	button.title = "工作代理处理中";
	button.setAttribute("aria-label", "处理中");
	button.replaceChildren(el("span.spinner"));
}

function doNowButton(ctx, item) {
	if (item.state === "working") {
		return () =>
			el(
				"button.small.primary.icon-button.working",
				{
					type: "button",
					disabled: true,
					title: "工作代理处理中",
					"aria-label": "处理中",
				},
				el("span.spinner"),
			);
	}
	return (node) =>
		el("button.small.primary.icon-button", {
			type: "button",
			title: "马上做",
			"aria-label": "马上做",
			onclick: async (event) => {
				const button = event.currentTarget;
				button.disabled = true;
				try {
					const ack = await ton("ack", item.id, "--state", "working");
					const skipped = Array.isArray(ack?.skipped) ? ack.skipped[0] : undefined;
					if (skipped) {
						const message =
							skipped.reason === "closed"
								? "这条事项已经处理过了，没有重复派发。"
								: skipped.reason === "waiting"
									? "这条还在等你确认或回复，请先处理。"
									: "这条事项已经在处理，没有重复派发。";
						node.querySelector(".item-result")?.remove();
						node.append(
							el(
								"div.item-result",
								{},
								el("div.item-result-msg", {}, icon("check", 13), el("span", { text: message })),
							),
						);
						return;
					}
					const result = await ton("act", item.id);
					node.querySelector(".item-result")?.remove();
					const box = el("div.item-result", {});
					if (result.message) {
						box.append(
							el(
								"div.item-result-msg",
								{},
								icon(result.result === "failed" ? "fail" : "check", 13),
								el("span", { text: result.message }),
							),
						);
					}
					if (result.text && result.result !== "launched") {
						box.append(
							el("div.act-draft", {}, el("pre", { text: result.text }), el("div.act-draft-foot", {}, copyButton(result.text))),
						);
					}
					node.append(box);
					if (result.result === "launched" || (result.ok !== false && result.result === "manual")) {
						markWorkingButton(button);
					}
				} catch (error) {
					ctx.toast(`失败：${errorText(error)}`);
				} finally {
					if (!button.classList.contains("working")) button.disabled = false;
				}
			},
		}, icon("bolt", 14));
}

/**
 * Two-click delete: the first click arms the button for 3 s, the second runs. A modal would steal
 * focus from a window the user may already have left, and this page has no modal primitive.
 */
function confirmButton(text, confirmText, onConfirm) {
	const button = el("button.small.danger", { type: "button", text });
	let timer;
	button.addEventListener("click", () => {
		if (!button.classList.contains("armed")) {
			button.classList.add("armed");
			button.textContent = confirmText;
			clearTimeout(timer);
			timer = setTimeout(() => {
				button.classList.remove("armed");
				button.textContent = text;
			}, 3000);
			return;
		}
		clearTimeout(timer);
		onConfirm();
	});
	return button;
}

function deleteButton(ctx, kind, id) {
	return confirmIconButton("trash", "删除", () => void deleteMany(ctx, kind, [String(id)]));
}

/** Delete in chunks, then report one summary and reload the tab. */
async function deleteMany(ctx, kind, ids) {
	if (ids.length === 0) return;
	let deleted = 0;
	let skipped = 0;
	try {
		for (let index = 0; index < ids.length; index += BULK_CHUNK) {
			const keys = ids.slice(index, index + BULK_CHUNK).map(String);
			const result = await ton("delete", kind, ...keys);
			deleted += result?.deleted?.length ?? 0;
			skipped += result?.skipped?.length ?? 0;
		}
	} catch (error) {
		ctx.toast(`删除失败：${errorText(error)}`);
		return;
	}
	ctx.toast(skipped > 0 ? `已删除 ${deleted} 项，跳过 ${skipped} 项` : `已删除 ${deleted} 项`);
	await ctx.navigate(ctx.current);
}

/** Ack in chunks (`--state done` closes the cards), then reload the tab. */
async function ackMany(ctx, ids) {
	if (ids.length === 0) return;
	let acked = 0;
	let skipped = 0;
	try {
		for (let index = 0; index < ids.length; index += BULK_CHUNK) {
			const result = await ton("ack", "--state", "done", ...ids.slice(index, index + BULK_CHUNK));
			acked += result?.acked?.length ?? 0;
			skipped += result?.skipped?.length ?? 0;
		}
	} catch (error) {
		ctx.toast(`处理失败：${errorText(error)}`);
		return;
	}
	ctx.toast(skipped > 0 ? `已处理 ${acked} 项，跳过 ${skipped} 项` : `已处理 ${acked} 项`);
	await ctx.navigate(ctx.current);
}

/**
 * One rendered list with selection state. `add` wraps every card with a checkbox; the toolbar
 * covers exactly the cards added so far, so 加载更多 extends select-all and delete too. `bulk`
 * adds the tab's own batch action (`{ text, confirm, run }`) next to delete.
 */
function selectableList(ctx, kind, bulk, deleteIds = (key) => [key]) {
	const ids = [];
	const cards = [];
	const toolbar = el("div.list-toolbar");

	const checks = () => {
		for (const card of cards) card.querySelector(":scope > .pick").checked = ctx.selected.has(card.dataset.key);
	};
	const picked = () => ids.filter((id) => ctx.selected.has(id));
	const mode = (on) => {
		ctx.selectMode = on;
		if (!on) ctx.selected.clear();
		ctx.content.classList.toggle("selecting", on);
		checks();
		draw();
	};
	const draw = () => {
		if (!ctx.selectMode) {
			toolbar.replaceChildren(
				el("span.list-count", { text: `${ids.length} 条` }),
				el("span.spacer"),
				el("button.small", { text: "选择", onclick: () => mode(true) }),
			);
			return;
		}
		const chosen = picked();
		const all = chosen.length === ids.length;
		const remove = confirmButton("删除所选", `确认删除 ${chosen.length} 项？`, () =>
			void deleteMany(ctx, kind, picked().flatMap((key) => deleteIds(key))),
		);
		remove.disabled = chosen.length === 0;
		const extra = bulk
			? confirmButton(bulk.text, `确认${bulk.confirm} ${chosen.length} 项？`, () => void bulk.run(picked()))
			: undefined;
		if (extra) extra.disabled = chosen.length === 0;
		toolbar.replaceChildren(
			el("span.list-count", { text: `已选 ${chosen.length} / ${ids.length}` }),
			el("span.spacer"),
			el("button.small", {
				text: all ? "取消全选" : "全选已加载",
				onclick: () => {
					if (all) ctx.selected.clear();
					else for (const id of ids) ctx.selected.add(id);
					checks();
					draw();
				},
			}),
			...(extra ? [extra] : []),
			remove,
			el("button.small", { text: "退出选择", onclick: () => mode(false) }),
		);
	};
	return {
		toolbar,
		add(card, id) {
			const key = String(id);
			ids.push(key);
			cards.push(card);
			card.dataset.key = key;
			const pick = el("input.pick", {
				type: "checkbox",
				"aria-label": "选择",
				onchange: () => {
					if (pick.checked) ctx.selected.add(key);
					else ctx.selected.delete(key);
					draw();
				},
			});
			pick.checked = ctx.selected.has(key);
			card.prepend(pick);
			return card;
		},
		refresh: draw,
	};
}

function openAnswerBox(ctx, item, host) {
	const existing = host.querySelector(".answer-box");
	if (existing) {
		existing.remove();
		return;
	}
	const input = el("input.answer-input", { placeholder: "输入回复，回车发送" });
	const send = async () => {
		const text = input.value.trim();
		if (!text) return;
		try {
			await ton("answer", item.id, "--text", text);
			ctx.toast("已回复，助理继续处理");
			await ctx.navigate(ctx.current);
		} catch (error) {
			ctx.toast(`回复失败：${errorText(error)}`);
		}
	};
	input.addEventListener("keydown", (event) => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		void send();
	});
	const box = el(
		"div.answer-box",
		{},
		input,
		iconButton("check", "发送", () => void send()),
		iconButton("x", "取消", () => box.remove()),
	);
	host.append(box);
	input.focus();
}

export {
	AGENT_STATUS_LABEL,
	AGENT_STATUS_TONE,
	ackButton,
	ackMany,
	activityResultMeta,
	deleteButton,
	deleteMany,
	doNowButton,
	iconAckButton,
	itemNode,
	noteNode,
	openAnswerBox,
	openTrace,
	selectableList,
	verificationNode,
};
