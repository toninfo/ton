// Settings tab: assistant, models, MCP and desktop options.

import {
	assistantAvatarSrc,
	assistantName,
	bindAvatarZoom,
	el,
	errorText,
	invoke,
	resetAssistantAvatar,
	setAssistantAvatar,
	setAssistantName,
	setGeneratedPortrait,
	setWorkAgentName,
	shortTime,
	ton,
	workAgentName,
} from "../../common.js";
import { icon } from "../../icons.js";
import { cardHead, confirmIconButton, copyIconButton, field, iconButton } from "../../ui-kit.js";

const KIND_LABEL = { contract: "契约源", zentao: "禅道适配器", kb: "内置知识源" };
const TRACE_STATUS = {
	pending_approval: { label: "待审批", tone: "warn" },
	approved: { label: "已批准", tone: "" },
	running: { label: "执行中", tone: "warn" },
	done: { label: "已完成", tone: "ok" },
	rejected: { label: "已拒绝", tone: "bad" },
	failed: { label: "失败", tone: "bad" },
	blocked: { label: "受阻", tone: "bad" },
	waiting_user: { label: "待确认", tone: "warn" },
};

function traceField(label, text) {
	return el("div.trace-line", {}, el("span.trace-label", { text: label }), el("div.trace-text", { text }));
}

function traceRow(entry) {
	const request = entry.kind === "request";
	const row = el("div.trace-entry", {});
	const head = el("div.trace-head", {});
	head.append(
		el(`span.trace-kind${request ? ".request" : ""}`, { text: request ? "请求" : "问答" }),
		el("strong", { text: entry.colleagueName || entry.colleagueId || "同事" }),
		el("span.trace-time", { text: shortTime(entry.at) }),
	);
	if (request && entry.status) {
		const status = TRACE_STATUS[entry.status] ?? { label: entry.status, tone: "" };
		head.append(el(`span.trace-status${status.tone ? `.${status.tone}` : ""}`, { text: status.label }));
	}
	row.append(head);
	if (request && entry.title) row.append(el("div.trace-title", { text: entry.title }));
	if (entry.body) row.append(traceField(request ? "内容" : "问", entry.body));
	if (!request && entry.reply) row.append(traceField("答", entry.reply));
	if (request && entry.result) row.append(traceField("结果", entry.result));
	return row;
}

function openSupportTracesDialog(ctx) {
	let entries = [];
	let total = 0;
	let loading = true;
	let failed = "";
	let selected = "";
	const filter = el("div.support-traces-filter", {});
	const body = el("div.support-traces", {});
	const meta = el("span.assistant-mcp-meta", {});
	const close = iconButton("x", "关闭", () => overlay.remove());
	const refresh = iconButton("refresh", "刷新留痕", () => void load());
	const overlay = el(
		"div.support-dialog-overlay",
		{},
		el(
			"div.support-dialog.support-dialog-wide.support-traces-dialog",
			{},
			el(
				"div.support-dialog-head",
				{},
				el("div.support-dialog-title", {}, el("h3", { text: "助理 MCP 留痕" }), meta),
				el("div.assistant-mcp-actions", {}, refresh, close),
			),
			filter,
			body,
		),
	);
	const render = () => {
		meta.textContent = loading ? "加载中…" : failed ? "" : `${entries.length}${total > entries.length ? `/${total}` : ""} 条`;
		const children = [];
		filter.replaceChildren();
		if (loading) {
			children.push(el("div.assistant-mcp-empty", { text: "加载中…" }));
		} else if (failed) {
			children.push(el("div.assistant-mcp-empty", { text: failed }));
		} else if (entries.length === 0) {
			children.push(el("div.assistant-mcp-empty", { text: "还没有留痕记录" }));
		} else {
			const people = [];
			const seen = new Set();
			for (const entry of entries) {
				const id = entry.colleagueId || "";
				if (!id || seen.has(id)) continue;
				seen.add(id);
				people.push({ id, name: entry.colleagueName || id });
			}
			if (selected && !seen.has(selected)) selected = "";
			if (people.length > 1) {
				const chips = el("div.trace-chips", {});
				const addChip = (id, label) => {
					const chip = el("button.trace-chip", { type: "button", text: label });
					if (selected === id) chip.classList.add("active");
					chip.addEventListener("click", () => {
						selected = id;
						render();
					});
					chips.append(chip);
				};
				addChip("", "全部");
				for (const person of people) addChip(person.id, person.name);
				filter.replaceChildren(chips);
			} else {
				filter.replaceChildren();
			}
			const visible = selected ? entries.filter((entry) => entry.colleagueId === selected) : entries;
			if (visible.length === 0) {
				children.push(el("div.assistant-mcp-empty", { text: "这位同事还没有留痕记录" }));
			} else {
				children.push(el("div.trace-list", {}, ...visible.map(traceRow)));
			}
		}
		body.replaceChildren(...children);
	};
	const load = async () => {
		loading = true;
		failed = "";
		render();
		try {
			const data = await ton("support-mcp", "traces");
			entries = Array.isArray(data?.entries) ? data.entries : [];
			total = typeof data?.total === "number" ? data.total : entries.length;
		} catch (error) {
			failed = `加载失败：${errorText(error)}`;
			ctx.toast(failed);
		} finally {
			loading = false;
			render();
		}
	};
	overlay.addEventListener("click", (event) => {
		if (event.target === overlay) overlay.remove();
	});
	document.body.append(overlay);
	void load();
}

/** `doctor` / `contract check` source rows for the settings tab. */
function sourceRows(checks, failed) {
	const hasContract = checks.some((entry) => entry.kind === "contract");
	return [
		...checks.flatMap((entry) => {
			const state = entry.skipped ? "off" : entry.ok ? "" : "bad";
			const value = entry.skipped
				? "跳过（未配置）"
				: entry.ok
					? `正常 ${entry.ms}ms · ${entry.items} 条${entry.streams.length > 0 ? ` · ${entry.streams.join(" / ")}` : ""}`
					: `失败 ${entry.ms}ms${entry.error ? ` · ${entry.error}` : ""}`;
			return [
				el("dt", {}, el(`span.dot${state ? `.${state}` : ""}`), `${entry.server}（${KIND_LABEL[entry.kind] ?? entry.kind}）`),
				el("dd", { text: value }),
			];
		}),
		...(hasContract
			? []
			: [
					el("dt", {}, el("span.dot.off"), "契约源"),
					el("dd", { text: "暂无；MCP 实现 ton_assistant_items 后自动出现" }),
				]),
		...failed.flatMap((entry) => [
			el("dt", {}, el("span.dot.bad"), entry.server),
			el("dd", { text: `工具列表读取失败 · ${entry.error}` }),
		]),
	];
}

function readFileDataUrl(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result ?? ""));
		reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
		reader.readAsDataURL(file);
	});
}

/** Drag-to-position, wheel/slider zoom, crop exactly like the displayed badge. */
function openAvatarCropper(src, onSave) {
	const VIEW_W = 130;
	const VIEW_H = 162;
	const OUTPUT_SCALE = 4;
	return new Promise((resolve, reject) => {
		const image = new Image();
		let base = 1;
		let zoom = 1;
		let offsetX = 0;
		let offsetY = 0;
		let drag = null;
		const viewport = el("div.avatar-crop-view");
		const imageEl = el("img.avatar-crop-img");
		const slider = el("input.avatar-zoom", { type: "range", min: "1", max: "4", step: "0.01", value: "1" });
		const overlay = el(
			"div.avatar-crop-overlay",
			{},
			el(
				"div.avatar-crop-dialog",
				{},
				el("h3", { text: "调整头像" }),
				viewport,
				slider,
				el(
					"div.card-foot",
					{},
					el("button.small", {
						text: "取消",
						onclick: () => {
							overlay.remove();
							resolve(false);
						},
					}),
					el("button.small.primary", {
						text: "使用这张图",
						onclick: () => {
							const displayScale = base * zoom;
							const displayW = image.naturalWidth * displayScale;
							const displayH = image.naturalHeight * displayScale;
							const left = (VIEW_W - displayW) / 2 + offsetX;
							const top = (VIEW_H - displayH) / 2 + offsetY;
							const canvas = document.createElement("canvas");
							canvas.width = VIEW_W * OUTPUT_SCALE;
							canvas.height = VIEW_H * OUTPUT_SCALE;
							const ctx = canvas.getContext("2d");
							ctx.drawImage(
								image,
								-left / displayScale,
								-top / displayScale,
								VIEW_W / displayScale,
								VIEW_H / displayScale,
								0,
								0,
								canvas.width,
								canvas.height,
							);
							overlay.remove();
							onSave(canvas.toDataURL("image/png"));
							resolve(true);
						},
					}),
				),
			),
		);
		viewport.append(imageEl);
		overlay.addEventListener("click", (event) => {
			if (event.target === overlay) {
				overlay.remove();
				resolve(false);
			}
		});
		document.body.append(overlay);

		const clampOffsets = () => {
			const scale = base * zoom;
			const maxX = Math.max(0, (image.naturalWidth * scale - VIEW_W) / 2);
			const maxY = Math.max(0, (image.naturalHeight * scale - VIEW_H) / 2);
			offsetX = Math.min(maxX, Math.max(-maxX, offsetX));
			offsetY = Math.min(maxY, Math.max(-maxY, offsetY));
		};
		const render = () => {
			clampOffsets();
			const scale = base * zoom;
			const width = image.naturalWidth * scale;
			const height = image.naturalHeight * scale;
			imageEl.style.width = `${width}px`;
			imageEl.style.height = `${height}px`;
			imageEl.style.left = `${(VIEW_W - width) / 2 + offsetX}px`;
			imageEl.style.top = `${(VIEW_H - height) / 2 + offsetY}px`;
		};
		image.onload = () => {
			base = Math.max(VIEW_W / image.naturalWidth, VIEW_H / image.naturalHeight);
			imageEl.src = src;
			render();
		};
		image.onerror = () => {
			overlay.remove();
			reject(new Error("无法读取图片"));
		};
		image.src = src;

		viewport.addEventListener("pointerdown", (event) => {
			drag = { x: event.clientX, y: event.clientY, ox: offsetX, oy: offsetY };
			viewport.setPointerCapture(event.pointerId);
		});
		viewport.addEventListener("pointermove", (event) => {
			if (!drag) return;
			offsetX = drag.ox + event.clientX - drag.x;
			offsetY = drag.oy + event.clientY - drag.y;
			render();
		});
		const stopDrag = () => {
			drag = null;
		};
		viewport.addEventListener("pointerup", stopDrag);
		viewport.addEventListener("pointercancel", stopDrag);
		viewport.addEventListener(
			"wheel",
			(event) => {
				event.preventDefault();
				zoom = Math.min(4, Math.max(1, zoom * (event.deltaY < 0 ? 1.1 : 0.9)));
				slider.value = String(zoom);
				render();
			},
			{ passive: false },
		);
		slider.addEventListener("input", () => {
			zoom = Number(slider.value) || 1;
			render();
		});
	});
}

function assistantCardHead(onRename) {
	const head = cardHead("pulse", "");
	const title = head.querySelector("h3");
	const name = el("span.assistant-name", { text: assistantName(), title: "点击修改名字" });
	const edit = iconButton("pencil", "修改名字", () => {
		const input = el("input.assistant-name-input", { value: name.textContent ?? "", maxlength: "40" });
		name.replaceWith(input);
		input.focus();
		input.select();
		const previous = name.textContent ?? "";
		const finish = (save) => {
			if (!input.isConnected) return;
			if (save) {
				const next = setAssistantName(input.value);
				name.textContent = next;
				ton("settings", "set", `assistantName=${next}`).catch(() => {});
				if (next !== previous) onRename?.(previous, next);
			}
			input.replaceWith(name);
		};
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				finish(true);
			} else if (event.key === "Escape") {
				event.preventDefault();
				finish(false);
			}
		});
		input.addEventListener("blur", () => finish(true));
	});
	edit.classList.add("assistant-name-edit");
	title.append(document.createTextNode("特助:"), name, edit);
	head.classList.add("assistant-card-head");
	return head;
}

function showSupportTokenDialog(result, options = {}) {
	const configText = JSON.stringify(result.mcp_config ?? {}, null, 2);
	const code = el("pre", { text: configText });
	const codeBlock = el("div.mcp-code", {}, code, copyIconButton(() => code.textContent ?? ""));
	const overlay = el(
		"div.support-dialog-overlay",
		{},
		el(
			"div.support-dialog.support-dialog-wide",
			{},
			el("h3", { text: "助理 MCP token（仅显示一次）" }),
			el("p.card-hint", { text: `使用人：${result.colleague?.name ?? ""}` }),
			codeBlock,
			el(
				"div.card-foot",
				{},
				el("button.primary", {
					type: "button",
					text: "我已保存",
					onclick: () => {
						overlay.remove();
						options.onClose?.();
					},
				}),
			),
		),
	);
	overlay.addEventListener("click", (event) => {
		if (event.target === overlay) overlay.remove();
	});
	document.body.append(overlay);
}

function openSupportColleagueDialog({ colleague, ctx, onDone, onCreated }) {
	const nameInput = el("input", { type: "text", maxlength: "60", value: colleague?.name ?? "", placeholder: "名称 / 使用人" });
	const noteInput = el("input", { type: "text", maxlength: "200", value: colleague?.note ?? "", placeholder: "备注（可选）" });
	const dailyInput = el("input", {
		type: "number",
		min: "0",
		value: String(colleague?.dailyCalls ?? 0),
		title: "0 = 不限制",
	});
	const submit = el("button.primary", { type: "button", text: colleague ? "保存" : "生成 token" });
	const cancel = el("button", {
		type: "button",
		text: "取消",
		onclick: () => overlay.remove(),
	});
	const overlay = el(
		"div.support-dialog-overlay",
		{},
		el(
			"div.support-dialog",
			{},
			el("h3", { text: colleague ? "编辑 access token" : "添加 access token" }),
			el(
				"div.settings-grid.support-dialog-grid",
				{},
				field("名称", null, nameInput),
				field("备注", null, noteInput),
				field("每日调用上限（0=不限）", null, dailyInput),
			),
			el("div.card-foot", {}, cancel, submit),
		),
	);
	submit.addEventListener("click", async () => {
		const name = nameInput.value.trim();
		if (!name) {
			ctx.toast("名称不能为空");
			return;
		}
		submit.disabled = true;
		try {
			const daily = String(Math.max(0, Math.floor(Number(dailyInput.value) || 0)));
			if (colleague) {
				await ton(
					"support-mcp",
					"update",
					"--id",
					colleague.id,
					"--name",
					name,
					"--note",
					noteInput.value.trim(),
					"--daily-calls",
					daily,
				);
				overlay.remove();
				ctx.toast("已更新");
				await onDone?.();
			} else {
				const result = await ton(
					"support-mcp",
					"add",
					"--name",
					name,
					"--note",
					noteInput.value.trim(),
					"--daily-calls",
					daily,
				);
				overlay.remove();
				if (onCreated) onCreated(result);
				else showSupportTokenDialog(result, { onClose: onDone });
			}
		} catch (error) {
			ctx.toast(`保存失败：${errorText(error)}`);
		} finally {
			submit.disabled = false;
		}
	});
	overlay.addEventListener("click", (event) => {
		if (event.target === overlay) overlay.remove();
	});
	document.body.append(overlay);
	nameInput.focus();
}

function buildSupportManagerContent(ctx, info, refresh, assistantWorking = true) {
	const colleagues = Array.isArray(info.colleagues) ? info.colleagues : [];
	const rows = colleagues.map((colleague) =>
		el(
			"div.assistant-mcp-row",
			{},
			el(
				"div.assistant-mcp-row-head",
				{},
				el(
					"div.assistant-mcp-name",
					{},
					el(`span.dot.${colleague.enabled ? "ok" : "off"}`),
					el("strong", { text: colleague.name }),
					el("span.assistant-mcp-state", { text: colleague.enabled ? "启用" : "停用" }),
				),
				el(
					"div.assistant-mcp-actions",
					{},
					iconButton("pencil", "编辑", () =>
						openSupportColleagueDialog({ colleague, ctx, onDone: refresh }),
					),
					iconButton("refresh", "轮换 token", async () => {
						try {
							const result = await ton("support-mcp", "rotate", "--id", colleague.id);
							showSupportTokenDialog(result, { onClose: refresh });
						} catch (error) {
							ctx.toast(`轮换失败：${errorText(error)}`);
						}
					}),
					iconButton("power", colleague.enabled ? "停用" : "启用", async () => {
						try {
							await ton("support-mcp", "update", "--id", colleague.id, "--enabled", String(!colleague.enabled));
							ctx.toast(colleague.enabled ? "已停用" : "已启用");
							await refresh();
						} catch (error) {
							ctx.toast(`操作失败：${errorText(error)}`);
						}
					}),
					confirmIconButton(
						"trash",
						"删除",
						async () => {
							try {
								await ton("support-mcp", "remove", "--id", colleague.id);
								ctx.toast("已删除");
								await refresh();
							} catch (error) {
								ctx.toast(`删除失败：${errorText(error)}`);
							}
						},
						"确认删除？",
						() => ctx.toast("再点一次确认删除"),
					),
				),
			),
			el(
				"div.assistant-mcp-row-meta",
				{},
				el("code.assistant-mcp-token", { text: `${colleague.tokenPrefix}…` }),
				el(
					"span.assistant-mcp-usage",
					{ title: colleague.note || undefined },
					`${colleague.lastUsedAt ? `最近 ${shortTime(colleague.lastUsedAt)}` : "未使用"} · 今日 ${colleague.callsToday ?? 0}${colleague.dailyCalls ? `/${colleague.dailyCalls}` : ""}`,
				),
			),
		),
	);
	const toolbar = [];
	if (assistantWorking && info.enabled && !info.running) {
		toolbar.push(
			iconButton("power", "启动助理 MCP", async () => {
				try {
					await ton("support-mcp", "start");
					ctx.toast("助理 MCP 已启动");
					await refresh();
				} catch (error) {
					ctx.toast(`启动失败：${errorText(error)}`);
				}
			}),
		);
	}
	toolbar.push(
		iconButton("clock", "查看留痕", () => openSupportTracesDialog(ctx)),
		iconButton("plus", "添加 access token", () =>
			openSupportColleagueDialog({
				ctx,
				onDone: refresh,
				onCreated: (result) => showSupportTokenDialog(result, { onClose: refresh }),
			}),
		),
	);
	return el(
		"div.assistant-mcp",
		{},
		el("div.assistant-mcp-toolbar", {}, ...toolbar),
		rows.length > 0
			? el("div.assistant-mcp-list", {}, ...rows)
			: el("div.assistant-mcp-empty", { text: "还没有 access token" }),
	);
}

function openAssistantMcpDialog(ctx, initialSupport, assistantWorking) {
	let info = initialSupport ?? {};
	const body = el("div.support-mcp-manager", {});
	const meta = el("span.assistant-mcp-meta");
	const overlay = el(
		"div.support-dialog-overlay",
		{},
		el(
			"div.support-dialog.support-dialog-wide",
			{},
			el(
				"div.support-dialog-head",
				{},
				el("div.support-dialog-title", {}, el("h3", { text: "助理 MCP" }), meta),
				iconButton("x", "关闭", () => overlay.remove()),
			),
			body,
		),
	);
	const render = async (reload = true) => {
		if (reload) info = (await ton("support-mcp", "show").catch(() => null)) ?? info;
		const current = info ?? {};
		const serviceText = !assistantWorking ? "未上班，已禁用" : current.running ? "运行中" : "未运行";
		meta.replaceChildren(
			el(`span.dot.${assistantWorking && current.running ? "ok" : "off"}`),
			el("span", { text: serviceText }),
			el("code", { text: current.endpoint || "地址未生成" }),
		);
		body.replaceChildren(buildSupportManagerContent(ctx, current, () => render(), assistantWorking));
	};
	overlay.addEventListener("click", (event) => {
		if (event.target === overlay) overlay.remove();
	});
	document.body.append(overlay);
	void render(false);
}

function openAssistantWebDialog(ctx, initialWeb, assistantWorking) {
	let info = initialWeb ?? {};
	let pair = null;
	const body = el("div.assistant-mcp", {});
	const meta = el("span.assistant-mcp-meta");
	const overlay = el(
		"div.support-dialog-overlay",
		{},
		el(
			"div.support-dialog.support-dialog-wide",
			{},
			el(
				"div.support-dialog-head",
				{},
				el("div.support-dialog-title", {}, el("h3", { text: "手机访问" }), meta),
				iconButton("x", "关闭", () => overlay.remove()),
			),
			body,
		),
	);
	const render = async (reload = true) => {
		if (reload) info = (await ton("web", "show").catch(() => null)) ?? info;
		const current = info ?? {};
		const serviceText = !assistantWorking ? "未上班，已禁用" : current.running ? "运行中" : "未运行";
		meta.replaceChildren(
			el(`span.dot.${assistantWorking && current.running ? "ok" : "off"}`),
			el("span", { text: serviceText }),
			el("code", { text: current.https_urls?.[0] || "地址未生成" }),
		);
		const children = [];
		if (!assistantWorking) {
			children.push(el("div.card-hint", { text: "先开启上班，手机访问才能启用。" }));
		} else if (!current.enabled) {
			children.push(el("div.card-hint", { text: "先打开手机访问开关，再生成配对码。" }));
		} else {
			const toolbar = el("div.assistant-mcp-toolbar", {});
			toolbar.append(
				iconButton("plus", "生成配对码", async () => {
					try {
						pair = await ton("web", "pair", "--name", "iPhone");
						ctx.toast("配对码已生成");
						await render(false);
					} catch (error) {
						ctx.toast(`生成失败：${errorText(error)}`);
					}
				}),
			);
			children.push(toolbar);
			if (pair?.code) {
				const bootstrapUrl = Array.isArray(pair.bootstrap_urls) ? pair.bootstrap_urls[0] : "";
				const chatUrl = Array.isArray(pair.https_urls) ? pair.https_urls[0] : "";
				const text = [
					`配对码：${pair.code}`,
					bootstrapUrl ? `证书安装页：${bootstrapUrl}` : "",
					chatUrl ? `聊天地址：${chatUrl}` : "",
				]
					.filter(Boolean)
					.join("\n");
				const code = el("pre", {
					text,
					title: pair.expiresAt ? `有效期至 ${pair.expiresAt}` : "",
				});
				children.push(el("div.mcp-code", {}, code, copyIconButton(() => text)));
			}
			const devices = Array.isArray(current.devices) ? current.devices : [];
			const rows = devices.map((device) =>
				el(
					"div.assistant-mcp-row",
					{},
					el(
						"div.assistant-mcp-row-head",
						{},
						el(
							"div.assistant-mcp-name",
							{},
							el("strong", { text: device.name }),
							el("span.assistant-mcp-state", {
								text: device.lastUsedAt ? `最近 ${shortTime(device.lastUsedAt)}` : "未使用",
							}),
						),
						el(
							"div.assistant-mcp-actions",
							{},
							confirmIconButton(
								"trash",
								"注销设备",
								async () => {
									try {
										await ton("web", "remove", "--id", device.id);
										ctx.toast("已注销");
										await render();
									} catch (error) {
										ctx.toast(`注销失败：${errorText(error)}`);
									}
								},
								"确认注销？",
								() => ctx.toast("再点一次确认注销"),
							),
						),
					),
					el(
						"div.assistant-mcp-row-meta",
						{},
						el("span.assistant-mcp-usage", { text: `推送 ${device.pushCount ?? 0}` }),
					),
				),
			);
			children.push(
				rows.length > 0
					? el("div.assistant-mcp-list", {}, ...rows)
					: el("div.assistant-mcp-empty", { text: "还没有配对设备" }),
			);
		}
		body.replaceChildren(...children);
	};
	overlay.addEventListener("click", (event) => {
		if (event.target === overlay) overlay.remove();
	});
	document.body.append(overlay);
	void render(false);
}

async function renderSettings(ctx) {
	// Doctor probes every MCP source and can take up to a minute; never block the page on it.
	const doctorPromise = ton("doctor").catch(() => null);
	const [
		loaded,
		agentInfo,
		mcp,
		mcpInfo,
		mcpClients,
		autostartOn,
		usageStats,
		modelInfo,
		supportMcp,
		webInfo,
	] = await Promise.all([
			ton("settings"),
			ton("agents", "--json").catch(() => null),
			invoke("mcp_config").catch(() => null),
			invoke("mcp_info", { args: ["info"] }).catch(() => null),
			invoke("mcp_clients").catch(() => null),
			invoke("autostart_state").catch(() => false),
			ton("usage", "--days", "30").catch(() => null),
			ton("models").catch(() => null),
			ton("support-mcp", "show").catch(() => null),
			ton("web", "show").catch(() => null),
		]);
	const settings = loaded.settings ?? {};
	if (settings.assistantName) setAssistantName(settings.assistantName);
	if (settings.workAgentName) setWorkAgentName(settings.workAgentName);

	const reviewOn = el("input", { type: "checkbox" });
	reviewOn.checked = settings.review?.enabled === true;
	reviewOn.title = "每天逐条复查现有待办，关闭已完成或已经不需要处理的事项";
	const reviewHour = el("input", {
		type: "number",
		min: "0",
		max: "23",
		value: String(settings.review?.hour ?? 9),
	});
	reviewHour.title = "每天几点开始待办复查（0–23 点）";
	const persistReview = () =>
		void ctx.save(
			null,
			"待办复查设置已更新",
			"settings",
			"set",
			`review.enabled=${reviewOn.checked}`,
			`review.hour=${Math.min(23, Math.max(0, Number(reviewHour.value) || 9))}`,
		);
	reviewOn.addEventListener("change", persistReview);
	reviewHour.addEventListener("change", persistReview);

	const sourceList = el("div", {});
	const renderSources = (checks, failed) => {
		if (checks.length === 0 && failed.length === 0) {
			sourceList.replaceChildren(el("div.card-hint", { text: "没有启用数据源" }));
			return;
		}
		const zentaoBase = checks.find((entry) => entry.kind === "zentao")?.url;
		sourceList.replaceChildren(
			el("dl.source-list", {}, ...sourceRows(checks, failed)),
			...(zentaoBase ? [el("div.source-note", { text: `禅道链接：${zentaoBase}（从 MCP 配置自动识别）` })] : []),
		);
	};
	sourceList.replaceChildren(el("div.card-hint", { text: "检测数据源…" }));
	void doctorPromise.then((doctor) => renderSources(doctor?.sources?.checks ?? [], doctor?.sources?.failed ?? []));
	const checkButton = iconButton("refresh", "契约自检", async (event) => {
		const button = event.currentTarget;
		button.disabled = true;
		button.replaceChildren(icon("pulse", 16));
		button.title = "检测中…";
		try {
			const result = await ton("contract", "check");
			renderSources(result.servers ?? [], result.failed ?? []);
			const failed = (result.servers ?? []).filter((entry) => !entry.ok && !entry.skipped).length + (result.failed ?? []).length;
			ctx.toast(result.ok ? "契约自检通过" : `契约自检：${failed} 项失败`);
		} catch (error) {
			ctx.toast(`自检失败：${errorText(error)}`);
		} finally {
			button.disabled = false;
			button.replaceChildren(icon("refresh", 14));
			button.title = "契约自检";
		}
	}, "primary");
	const schemaPre = el("pre", { text: "展开后读取…" });
	let schemaLoaded = false;
	const schemaDetails = el(
		"details.card-more",
		{},
		el("summary", { text: "契约字段与 JSON Schema（v1）" }),
		schemaPre,
	);
	schemaDetails.addEventListener("toggle", () => {
		if (!schemaDetails.open || schemaLoaded) return;
		schemaLoaded = true;
		ton("contract", "--schema", "items")
			.then((result) => {
				const schemas = Object.entries(result).filter(([name]) => name.endsWith(".json"));
				schemaPre.textContent = schemas.map(([name, schema]) => `${name}\n${JSON.stringify(schema, null, 2)}`).join("\n\n");
			})
			.catch((error) => {
				schemaLoaded = false;
				schemaPre.textContent = `读取失败：${errorText(error)}`;
			});
	});
	const assistantOn = el("input", { type: "checkbox" });
	assistantOn.checked = settings.enabled !== false;
	const supportEnabledInput = el("input", { type: "checkbox" });
	supportEnabledInput.checked = assistantOn.checked && supportMcp?.enabled === true;
	supportEnabledInput.disabled = !assistantOn.checked;
	supportEnabledInput.title = assistantOn.checked ? "启用助理 MCP" : "先开启上班";
	supportEnabledInput.addEventListener("change", async () => {
		if (!assistantOn.checked) {
			supportEnabledInput.checked = false;
			return;
		}
		const next = supportEnabledInput.checked;
		supportEnabledInput.disabled = true;
		try {
			await ton("support-mcp", "set", "--enabled", String(next));
			if (next) await ton("support-mcp", "start");
			else await ton("support-mcp", "stop");
			ctx.toast(next ? "助理 MCP 已开启" : "助理 MCP 已关闭");
			await ctx.navigate("settings");
		} catch (error) {
			supportEnabledInput.checked = !next;
			ctx.toast(`操作失败：${errorText(error)}`);
		} finally {
			supportEnabledInput.disabled = !assistantOn.checked;
		}
	});
	const webEnabledInput = el("input", { type: "checkbox" });
	webEnabledInput.checked = assistantOn.checked && webInfo?.enabled === true;
	webEnabledInput.disabled = !assistantOn.checked;
	webEnabledInput.title = assistantOn.checked ? "启用手机访问" : "先开启上班";
	webEnabledInput.addEventListener("change", async () => {
		if (!assistantOn.checked) {
			webEnabledInput.checked = false;
			return;
		}
		const next = webEnabledInput.checked;
		webEnabledInput.disabled = true;
		try {
			await ton("web", "set", "--enabled", String(next));
			if (next) await ton("web", "start");
			else await ton("web", "stop");
			ctx.toast(next ? "手机访问已开启" : "手机访问已关闭");
			await ctx.navigate("settings");
		} catch (error) {
			webEnabledInput.checked = !next;
			ctx.toast(`操作失败：${errorText(error)}`);
		} finally {
			webEnabledInput.disabled = !assistantOn.checked;
		}
	});
	const assistantTick = el("input", { type: "number", min: "5", max: "240" });
	assistantTick.value = String(settings.tickMinutes ?? 15);
	let assistantTimer;
	const persistAssistant = async () => {
		const minutes = Math.min(240, Math.max(5, Number(assistantTick.value) || 15));
		const working = assistantOn.checked;
		supportEnabledInput.disabled = !working;
		supportEnabledInput.title = working ? "启用助理 MCP" : "先开启上班";
		if (!working) supportEnabledInput.checked = false;
		webEnabledInput.disabled = !working;
		webEnabledInput.title = working ? "启用手机访问" : "先开启上班";
		if (!working) webEnabledInput.checked = false;
		await ctx.save(
			null,
			`${assistantName()} 设置已保存`,
			"settings",
			"set",
			`enabled=${working}`,
			`tickMinutes=${minutes}`,
		);
		if (!working) {
			await ton("support-mcp", "set", "--enabled", "false").catch(() => null);
			await ton("support-mcp", "stop").catch(() => null);
			await ton("web", "set", "--enabled", "false").catch(() => null);
			await ton("web", "stop").catch(() => null);
			await ctx.navigate("settings");
		}
	};
	const queueAssistant = () => {
		clearTimeout(assistantTimer);
		assistantTimer = setTimeout(() => void persistAssistant(), 150);
	};
	assistantOn.addEventListener("change", queueAssistant);
	assistantTick.addEventListener("change", queueAssistant);
	const agentSelect = el("select", { title: "自主工作使用哪个 Agent" });
	agentSelect.append(el("option", { value: "auto" }, "自动（按优先级）"));
	const detectedAgents = agentInfo?.agents ?? [];
	for (const agent of detectedAgents) {
		const option = el("option", { value: agent.id }, `${agent.label}${agent.available ? "" : "（未安装）"}`);
		option.disabled = !agent.available;
		agentSelect.append(option);
	}
	const selectedAgent = settings.codingAgent ?? "auto";
	if (![...agentSelect.options].some((option) => option.value === selectedAgent)) {
		agentSelect.append(el("option", { value: selectedAgent }, selectedAgent));
	}
	agentSelect.value = selectedAgent;
	agentSelect.title = agentInfo?.resolved
		? `当前实际使用：${agentInfo.resolved.label}${agentInfo.resolved.available ? "" : "（不可用）"}`
		: "自主工作使用哪个 Agent";
	agentSelect.addEventListener("change", () =>
		void ctx.save(null, `${workAgentName()} 已更新`, "settings", "set", `codingAgent=${agentSelect.value}`),
	);
	const workAgentNameEl = el("span.assistant-name", { text: workAgentName(), title: "点击修改名字" });
	const workAgentNameEdit = iconButton("pencil", "修改名字", () => {
		const input = el("input.assistant-name-input", { value: workAgentNameEl.textContent ?? "", maxlength: "40" });
		workAgentNameEl.replaceWith(input);
		input.focus();
		input.select();
		const previous = workAgentName();
		const finish = (save) => {
			if (!input.isConnected) return;
			if (save) {
				const next = setWorkAgentName(input.value);
				workAgentNameEl.textContent = next;
				if (next !== previous) {
					ton("settings", "set", `workAgentName=${next}`).catch(() => {});
				}
			}
			input.replaceWith(workAgentNameEl);
		};
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				finish(true);
			} else if (event.key === "Escape") {
				event.preventDefault();
				finish(false);
			}
		});
		input.addEventListener("blur", () => finish(true));
	});
	workAgentNameEdit.classList.add("assistant-name-edit");
	const workAgentNameLabel = el(
		"span.field-label.work-agent-name-wrap",
		{},
		workAgentNameEl,
		workAgentNameEdit,
	);
	const workAgentField = el("div.field.work-agent-field", {}, workAgentNameLabel, agentSelect);
	const defaultBadge = "assistant-portrait.png";
	const badgeImg = el("img.assistant-badge", {
		src: assistantAvatarSrc(defaultBadge),
		alt: assistantName(),
		title: "点击查看大图",
	});
	const avatarInput = el("input", { type: "file", accept: "image/*", hidden: true });
	const avatarRefresh = iconButton("refresh", "更新形象", async (event) => {
		const button = event.currentTarget;
		button.disabled = true;
		button.title = "正在更新形象…";
		try {
			await ton("portrait", "refresh");
			const portrait = await ton("portrait", "data");
			if (portrait?.data) {
				setGeneratedPortrait(portrait.data, portrait.overview_data);
				badgeImg.src = portrait.data;
			}
			ctx.toast("形象已更新");
		} catch (error) {
			ctx.toast(`更新形象失败：${errorText(error)}`);
		} finally {
			button.disabled = false;
			button.title = "更新形象";
		}
	});
	const avatarEdit = iconButton("pencil", "更换头像", () => avatarInput.click());
	const avatarReset = iconButton("undo", "恢复默认头像", () => {
		resetAssistantAvatar();
		badgeImg.src = defaultBadge;
		avatarReset.hidden = true;
		void invoke("portrait_reset_base").catch(() => {});
		ctx.toast("已恢复默认头像");
	});
	avatarReset.hidden = badgeImg.getAttribute("src") === defaultBadge;
	const avatarActions = el("div.assistant-avatar-actions", {}, avatarRefresh, avatarEdit, avatarReset);
	const badgeWrap = el("div.assistant-badge-wrap", {}, badgeImg, avatarActions, avatarInput);
	bindAvatarZoom(badgeImg, { caption: assistantName() });
	avatarInput.addEventListener("change", async () => {
		const file = avatarInput.files?.[0];
		avatarInput.value = "";
		if (!file) return;
		try {
			const source = await readFileDataUrl(file);
			await openAvatarCropper(source, (dataUrl) => {
				setAssistantAvatar(dataUrl);
				badgeImg.src = dataUrl;
				avatarReset.hidden = false;
				void invoke("portrait_set_base", { dataUrl }).catch(() => {});
				ctx.toast("头像已更新");
			});
		} catch (error) {
			ctx.toast(`更换头像失败：${errorText(error)}`);
		}
	});
	const renameIdentity = (previous, next) => {
		void ton("identity", "rename", "--from", previous, "--to", next).catch(() => {});
	};
	const mcpControl = el(
		"span.assistant-mcp-control",
		{},
		iconButton("sliders", "管理 MCP token", () =>
			openAssistantMcpDialog(ctx, supportMcp, assistantOn.checked),
		),
		el("label.switch", {}, supportEnabledInput, el("span.switch-track")),
	);
	const webControl = el(
		"span.assistant-mcp-control",
		{},
		iconButton("sliders", "管理手机访问", () =>
			openAssistantWebDialog(ctx, webInfo, assistantOn.checked),
		),
		el("label.switch", {}, webEnabledInput, el("span.switch-track")),
	);
	const fullAutoInput = el("input", { type: "checkbox" });
	fullAutoInput.checked = settings.fullAuto === true;
	fullAutoInput.title = "Full Auto：所有操作直接执行，不再询问确认";
	fullAutoInput.addEventListener("change", async () => {
		const next = fullAutoInput.checked;
		fullAutoInput.disabled = true;
		try {
			await ton("settings", "set", `fullAuto=${next}`);
			ctx.toast(next ? "Full Auto 已开启" : "Full Auto 已关闭");
		} catch (error) {
			fullAutoInput.checked = !next;
			ctx.toast(`失败：${errorText(error)}`);
		} finally {
			fullAutoInput.disabled = false;
		}
	});
	const assistantSettingsGrid = el(
		"div.settings-grid.assistant-settings-grid",
		{},
		field("上班", null, el("label.switch", {}, assistantOn, el("span.switch-track"))),
		field("MCP", null, mcpControl),
		field("手机", null, webControl),
		workAgentField,
		field(
			"待办复查",
			null,
			el(
				"div.assistant-inline-control",
				{},
				reviewHour,
				el("span", { text: "点" }),
				el("label.switch", {}, reviewOn, el("span.switch-track")),
			),
		),
		field(
			"汇报频率",
			null,
			el("div.assistant-inline-control", {}, assistantTick, el("span", { text: "分钟" })),
		),
		field(
			"Full Auto",
			"常规操作直接执行；rm -rf 等极危险命令仍会确认",
			el("label.switch", {}, fullAutoInput, el("span.switch-track")),
		),
	);
	const assistantCard = el(
		"section.card.card-wide.assistant-card",
		{},
		assistantCardHead(renameIdentity),
		el("div.assistant-panel", {}, badgeWrap, assistantSettingsGrid),
	);
	const autostartBox = el("input", { type: "checkbox" });
	autostartBox.checked = autostartOn === true;
	const autostartSwitch = el("label.switch", {}, autostartBox, el("span.switch-track"));
	autostartBox.addEventListener("change", async (event) => {
		const box = event.currentTarget;
		box.disabled = true;
		try {
			const enabled = await invoke("set_autostart", { enabled: box.checked });
			box.checked = enabled === true;
			ctx.toast(enabled ? "已开启开机自启" : "已关闭开机自启");
		} catch (error) {
			box.checked = !box.checked;
			ctx.toast(`失败：${errorText(error)}`);
		} finally {
			box.disabled = false;
		}
	});
	const desktopCard = el(
		"section.card.card-wide",
		{},
		cardHead("power", "Ton Desk"),
		el(
			"div.settings-inline",
			{},
			el("span.field-label", { text: "开机自启" }),
			autostartSwitch,
			el("span.field-hint", { text: "登录后自动在托盘运行；关闭则只在你手动打开时运行。" }),
		),
	);
	const contractCard = el(
		"section.card.card-wide",
		{},
		cardHead("book", "数据源与契约"),
		el(
			"details.card-more",
			{},
			el("summary", { text: "状态与契约" }),
			el("div.card-hint", {
				text: "自动检测已启用的 MCP；实现契约的标为「契约源」，禅道走内置适配器，知识库是内置源。",
			}),
			sourceList,
			schemaDetails,
			el("div.card-foot", {}, checkButton),
		),
	);
	const quoteArg = (value) => (/[\s"]/u.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value);
	const mcpCommand = [mcp?.command ?? "ton", ...(mcp?.args ?? ["mcp", "serve"])].map(quoteArg).join(" ");
	const mcpJson = JSON.stringify(
		{ mcpServers: { ton: { command: mcp?.command ?? "ton", args: mcp?.args ?? ["mcp", "serve"] } } },
		null,
		2,
	);
	const mcpConfigs = {
		"通用 stdio": mcpCommand,
		"Claude Code": `claude mcp add ton -- ${mcpCommand}`,
		"Cursor / Claude Desktop": mcpJson,
		Codex: `[mcp_servers.ton]\ncommand = ${JSON.stringify(mcp?.command ?? "ton")}\nargs = ${JSON.stringify(mcp?.args ?? ["mcp", "serve"])}`,
	};
	const mcpTest = iconButton("pulse", "测试连接", async (event) => {
		event.currentTarget.disabled = true;
		try {
			const result = await invoke("mcp_info", { args: ["ping"] });
			if (result.ok === false) throw new Error(result.error || "握手失败");
			ctx.toast(`MCP 握手成功：${result.toolCount} 个工具`);
		} catch (error) {
			ctx.toast(`MCP 握手失败：${errorText(error)}`);
		} finally {
			event.currentTarget.disabled = false;
		}
	});
	const clientRows = (mcpClients?.clients ?? [])
		.filter((client) => client.present)
		.map((client) =>
			el(
				"div.mcp-client",
				{ title: client.path },
				el(`span.health-dot.${client.configured ? "ok" : "warn"}`),
				el("span.mcp-client-name", { text: client.name }),
				el("span.mcp-client-state", { text: client.configured ? "已接入" : "未接入" }),
			),
		);
	const mcpTools = mcpInfo?.tools ?? [];
	const code = el("pre");
	const selector = el("select", {
		onchange: () => {
			code.textContent = mcpConfigs[selector.value] ?? "";
		},
	});
	for (const label of Object.keys(mcpConfigs)) selector.append(el("option", { value: label }, label));
	selector.value = "通用 stdio";
	code.textContent = mcpConfigs["通用 stdio"];
	const configDetails = el(
		"details.card-more.mcp-config",
		{},
		el("summary", { text: "接入配置" }),
		selector,
		el("div.mcp-code", {}, code, copyIconButton(() => code.textContent)),
	);
	const mcpCard = el(
		"section.card.card-wide",
		{},
		cardHead("book", "MCP 接入"),
		el(
			"div.mcp-status",
			{},
			el("span", {
				text: mcpInfo
					? `ton ${mcpInfo.version} · ${mcpTools.length} 个工具`
					: "工具信息读取失败",
				title: mcpInfo?.protocols?.join(", ") ?? "",
			}),
			mcpTest,
		),
		clientRows.length > 0
			? el("div.mcp-clients", {}, ...clientRows)
			: el("div.card-hint", { text: "未检测到已安装的 MCP 客户端" }),
		mcp ? null : el("div.card-hint", { text: "未找到 ton 可执行文件，请把命令换成完整路径。" }),
		configDetails,
		mcpTools.length
			? el(
					"details.card-more",
					{},
					el("summary", { text: `工具清单（${mcpTools.length}）` }),
					el("div.card-hint", { text: "微信归档（只读）· 知识库检索 · 记忆/任务（读写）· 助理待办" }),
					el(
						"div.mcp-tools",
						{},
						...mcpTools.map((tool) =>
							el(
								"div.mcp-tool",
								{},
								el("code", { text: tool.name }),
								el("span", { text: tool.description }),
							),
						),
					),
				)
			: null,
	);
	const costLimitInput = el("input.cost-limit-input", {
		type: "number",
		min: "0",
		step: "0.01",
		inputmode: "decimal",
		value: String(Number(settings.dailyCostLimit) || 0),
		title: "0 = 不限",
		"aria-label": "每日成本上限（美元，0 = 不限）",
	});
	let costSaveTimer;
	let costSaving = false;
	const persistCostLimit = async () => {
		if (costSaving) {
			costSaveTimer = setTimeout(() => void persistCostLimit(), 300);
			return;
		}
		const raw = costLimitInput.value.trim();
		const cost = raw === "" ? 0 : Number(raw);
		if (!Number.isFinite(cost) || cost < 0) {
			ctx.toast("成本上限必须是非负数");
			return;
		}
		costSaving = true;
		try {
			await ton("settings", "set", `dailyCostLimit=${cost}`);
			costLimitInput.classList.remove("failed");
			costLimitInput.classList.add("saved");
			setTimeout(() => costLimitInput.classList.remove("saved"), 1200);
		} catch (error) {
			costLimitInput.classList.add("failed");
			ctx.toast(`保存失败：${errorText(error)}`);
		} finally {
			costSaving = false;
		}
	};
	const queueCostLimit = () => {
		clearTimeout(costSaveTimer);
		costSaveTimer = setTimeout(() => void persistCostLimit(), 400);
	};
	costLimitInput.addEventListener("input", queueCostLimit);
	costLimitInput.addEventListener("change", () => {
		clearTimeout(costSaveTimer);
		void persistCostLimit();
	});
	const textCatalog = Object.entries(modelInfo?.models?.textModels ?? {}).map(([id, entry]) => ({ id, ...entry }));
	const imageCatalog = Object.entries(modelInfo?.models?.imageModels ?? {}).map(([id, entry]) => ({ id, ...entry }));
	if (textCatalog.length === 0) {
		textCatalog.push(
			{ id: "deepseek-flash", label: "DeepSeek Flash", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash", runtime: "ton", apiKey: "auth:deepseek" },
			{ id: "qwen", label: "Qwen（本地）", baseUrl: "", model: "text-proofread", runtime: "openai", apiKey: "file:~/.config/ton/qwen-key" },
		);
	}
	if (imageCatalog.length === 0) {
		imageCatalog.push(
			{
				id: "agnes-image-2.1-flash",
				label: "Agnes 生图",
				provider: "agnes",
				baseUrl: "https://apihub.agnes-ai.com/v1",
				apiKey: "file:~/.config/ton/agnes-key",
			},
			{
				id: "agnes-image-2.0-flash",
				label: "Agnes 编图",
				provider: "agnes",
				baseUrl: "https://apihub.agnes-ai.com/v1",
				apiKey: "file:~/.config/ton/agnes-key",
			},
		);
	}
	const modelChoices = (value, entries) =>
		el(
			"select",
			{},
			...entries.map((entry) =>
				el("option", { value: entry.id, text: entry.label, selected: entry.id === value }),
			),
		);
	const triageModel = modelChoices(modelInfo?.models?.triage ?? "deepseek-flash", textCatalog);
	const judgeModel = modelChoices(modelInfo?.models?.judge ?? "qwen", textCatalog);
	const imageGenModel = modelChoices(modelInfo?.models?.imageGen ?? "agnes-image-2.1-flash", imageCatalog);
	const imageEditModel = modelChoices(modelInfo?.models?.imageEdit ?? "agnes-image-2.0-flash", imageCatalog);
	const saveModel = (key, value) => void ctx.save(null, "模型设置已保存", "models", "set", `${key}=${value}`);
	triageModel.addEventListener("change", () => saveModel("triage", triageModel.value));
	judgeModel.addEventListener("change", () => saveModel("judge", judgeModel.value));
	imageGenModel.addEventListener("change", () => saveModel("imageGen", imageGenModel.value.trim()));
	imageEditModel.addEventListener("change", () => saveModel("imageEdit", imageEditModel.value.trim()));
	const modelListBody = el("div.model-list-body");
	const modelRow = (entry, kind) => {
		const label = el("input", { type: "text", value: entry.label ?? "" });
		const id = el("input", { type: "text", value: entry.id ?? "" });
		const baseUrl = el("input", { type: "text", value: entry.baseUrl ?? "", placeholder: "https://…" });
		const model = el("input", { type: "text", value: entry.model ?? "" });
		const key = el("input", { type: "text", value: entry.apiKey ? "*****" : "", placeholder: "Key" });
		let keyDirty = false;
		key.addEventListener("focus", () => {
			if (!keyDirty) key.value = "";
		});
		key.addEventListener("input", () => {
			keyDirty = true;
		});
		key.addEventListener("blur", () => {
			if (!keyDirty) key.value = entry.apiKey ? "*****" : "";
		});
		const runtime = el(
			"select",
			{},
			el("option", { value: "openai", text: "OpenAI 兼容", selected: entry.runtime !== "ton" }),
			el("option", { value: "ton", text: "Ton Agent", selected: entry.runtime === "ton" }),
		);
		const bind = () => {
			entry.id = id.value.trim();
			entry.label = label.value.trim();
			entry.baseUrl = baseUrl.value.trim();
			if (kind === "text") {
				entry.model = model.value.trim();
				entry.runtime = runtime.value === "ton" ? "ton" : "openai";
			}
			if (keyDirty && key.value.trim()) entry.apiKey = key.value.trim();
		};
		for (const input of [label, id, baseUrl, model, key, runtime]) {
			input.addEventListener("input", bind);
			input.addEventListener("change", bind);
		}
		const remove = iconButton("trash", "删除", () => {
			const list = kind === "text" ? textCatalog : imageCatalog;
			const index = list.indexOf(entry);
			if (index >= 0) list.splice(index, 1);
			renderModelList();
		});
		const summary = el(
			"summary",
			{},
			el("span", { text: entry.label || entry.id || "未命名" }),
			el("span.model-id", { text: entry.id || "" }),
		);
		const fields =
			kind === "text"
				? [
						field("名称", null, label),
						field("ID", null, id),
						field("接口", null, baseUrl),
						field("模型", null, model),
						field("Key", null, key),
						field("接入", null, runtime),
					]
				: [field("名称", null, label), field("模型 ID", null, id), field("接口", null, baseUrl), field("Key", null, key)];
		return el("details.model-item", {}, summary, el("div.settings-grid", {}, ...fields, remove));
	};
	const renderModelList = () => {
		const addText = iconButton("plus", "添加文本模型", () => {
			textCatalog.push({ id: `text-${Date.now()}`, label: "新文本模型", baseUrl: "", model: "", runtime: "openai", apiKey: "" });
			renderModelList();
		});
		const addImage = iconButton("plus", "添加图片模型", () => {
			imageCatalog.push({
				id: `image-${Date.now()}`,
				label: "新图片模型",
				provider: "agnes",
				baseUrl: "https://apihub.agnes-ai.com/v1",
				apiKey: "",
			});
			renderModelList();
		});
		const saveCatalog = iconButton(
			"save",
			"保存模型列表",
			async (event) => {
				const button = event.currentTarget;
				button.disabled = true;
				try {
					const textModels = Object.fromEntries(
						textCatalog.filter((entry) => entry.id && entry.label).map(({ id, ...entry }) => [id, entry]),
					);
					const imageModels = Object.fromEntries(
						imageCatalog.filter((entry) => entry.id && entry.label).map(({ id, ...entry }) => [id, entry]),
					);
					const models = {
						...(modelInfo?.models ?? {}),
						triage: textModels[modelInfo?.models?.triage] ? modelInfo.models.triage : Object.keys(textModels)[0],
						judge: textModels[modelInfo?.models?.judge] ? modelInfo.models.judge : Object.keys(textModels)[0],
						imageGen: imageModels[modelInfo?.models?.imageGen] ? modelInfo.models.imageGen : Object.keys(imageModels)[0],
						imageEdit: imageModels[modelInfo?.models?.imageEdit] ? modelInfo.models.imageEdit : Object.keys(imageModels)[0],
						textModels,
						imageModels,
					};
					await ton("models", "set-json", JSON.stringify(models));
					ctx.toast("模型列表已保存");
					await ctx.navigate("settings");
				} catch (error) {
					ctx.toast(`保存模型列表失败：${errorText(error)}`);
				} finally {
					button.disabled = false;
				}
			},
			"primary",
		);
		modelListBody.replaceChildren(
			el("div.model-list-head", {}, el("span.field-label", { text: "文本模型" }), addText),
			...textCatalog.map((entry) => modelRow(entry, "text")),
			el("div.model-list-head", {}, el("span.field-label", { text: "图片模型" }), addImage),
			...imageCatalog.map((entry) => modelRow(entry, "image")),
			el("div.model-list-actions", {}, saveCatalog),
		);
	};
	renderModelList();
	const modelList = el(
		"details.card-more.model-list",
		{},
		el("summary", { text: "模型列表" }),
		modelListBody,
	);

	const modelCard = el(
		"section.card.card-wide",
		{},
		cardHead("sliders", "模型"),
		el(
			"div.settings-grid",
			{},
			field("助理模型", null, triageModel),
			field("判官", null, judgeModel),
			field("生图模型", null, imageGenModel),
			field("编图模型", null, imageEditModel),
		),
		modelList,
	);
	const usageLimitCard = el(
		"section.card.card-wide",
		{},
		cardHead("chart", "每日上限"),
		el(
			"div.settings-inline",
			{},
			el("span.field-label", { text: "每日花费上限" }),
			el(
				"span.cost-limit-inline",
				{ title: "0 = 不限" },
				el("span.cost-limit-unit", { text: "$" }),
				costLimitInput,
			),
			el("span.field-hint", { text: "所有模型 + 外部 Agent；0 = 不限。" }),
		),
	);
	const settingsErrors =
		(loaded.errors ?? []).length > 0 ? el("pre", { text: (loaded.errors ?? []).join("\n") }) : null;
	return [
		settingsErrors,
		el(
			"div.cards.settings",
			{},
			assistantCard,
			modelCard,
			usageLimitCard,
			desktopCard,
			contractCard,
			mcpCard,
		),
	].filter(Boolean);
}

export const settingsTab = {
	label: "设置",
	icon: "sliders",
	render: renderSettings,
};
