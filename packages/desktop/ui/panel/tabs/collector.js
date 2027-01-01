// Collector tab: archive daemon controls, source health and mirror settings.

import { el, errorText, freshnessLabel, invoke, relativeTime, shortTime } from "../../common.js";
import { cardHead, field, iconButton } from "../../ui-kit.js";

function collectorStatusActions(ctx, running) {
	if (running) {
		return [
			iconButton("power", "停止", async () => {
				await invoke("daemon_stop");
				await ctx.navigate("collector");
			}, "small danger"),
			iconButton("refresh", "重启", async () => {
				await invoke("daemon_restart");
				await ctx.navigate("collector");
			}),
		];
	}
	return [
		iconButton("play", "启动", async () => {
			await invoke("daemon_start");
			await ctx.navigate("collector");
		}, "small primary"),
	];
}

function formatLatency(ms) {
	const value = Number(ms);
	if (!Number.isFinite(value) || value < 0) return "-";
	if (value < 1000) return `${Math.round(value)}ms`;
	const seconds = value / 1000;
	if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = Math.round(seconds - minutes * 60);
	if (minutes < 60) return rest > 0 ? `${minutes}m${rest}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h${minutes - hours * 60}m`;
}

function collectorStatusBody(state, collector) {
	const running = Boolean(state.running);
	const statusText = running ? "运行中" : state.enabled ? "等待启动…" : "已停止";
	const lastRun = collector?.lastRunAt ? `上次 ${relativeTime(collector.lastRunAt)}` : "还没有完成过一轮";
	const duration = typeof collector?.lastDurationMs === "number" ? ` · 耗时 ${(collector.lastDurationMs / 1000).toFixed(1)}s` : "";
	const nextRun = collector?.nextRunAt ? `下次 ${shortTime(collector.nextRunAt)}` : "";
	const latency = collector?.ingestLatency;
	const latencyText =
		latency && typeof latency.samples === "number"
			? latency.samples > 0 && typeof latency.p95Ms === "number"
				? `入库 P95 ${formatLatency(latency.p95Ms)}${latency.meetsTarget === false ? " · 超 5 分钟" : ""}`
				: "入库延迟 暂无样本"
			: "";
	const queues = collector?.queues;
	const queueBits = [];
	if (queues?.ocr) queueBits.push(`OCR ${queues.ocr}`);
	if (queues?.judge) queueBits.push(`判官 ${queues.judge}`);
	if (queues?.media) queueBits.push(`媒体 ${queues.media}`);
	const lastError = state.lastError ? String(state.lastError) : "";
	return [
		el(
			"div.collector-status-line",
			{},
			el(`span.dot${collector?.lastOk === false ? ".bad" : running ? ".running" : ".off"}`),
			el("strong", { text: statusText }),
			running ? el("span.collector-pid", { text: `pid ${state.pid ?? "-"}` }) : null,
		),
		el(
			"div.collector-metrics",
			{},
			el("span.metric", { text: lastRun + duration }),
			nextRun ? el("span.metric", { text: nextRun }) : null,
			latencyText
				? el(`span.metric${latency?.meetsTarget === false ? ".warn" : ""}`, { text: latencyText })
				: null,
			...queueBits.map((text) => el("span.metric.warn", { text })),
		),
		el("div.collector-error", { hidden: !lastError, text: lastError, title: lastError || undefined }),
	];
}

function collectorHealthRows(ctx, collector) {
	const paused = new Set(collector?.config?.pausedSources ?? []);
	const healthItems = (collector?.lastSources ?? []).slice();
	for (const source of paused) {
		if (!healthItems.some((item) => item.id === source)) {
			healthItems.push({ id: source, kind: "source", ok: true, note: "已暂停（本机）", at: null });
		}
	}
	if (healthItems.length === 0) {
		return [el("div.card-hint", { text: "还没有采集结果；等待第一轮或查看日志。" })];
	}
	return healthItems.map((item) =>
		el(
			"div.collector-row",
			{ "data-ok": item.ok ? "1" : "0" },
			el(`span.health-dot.${item.ok ? "ok" : "bad"}`),
			el("span.collector-id", { text: item.id }),
			el("span.collector-note", { text: item.note, title: item.note }),
			item.kind === "source"
				? iconButton(
						paused.has(item.id) ? "play" : "power",
						paused.has(item.id) ? "恢复" : "暂停",
						async () => {
							await invoke("collector", { args: [paused.has(item.id) ? "resume" : "pause", item.id] });
							await ctx.navigate("collector");
						},
					)
				: el("span"),
		),
	);
}

/** Collector daemon: start/stop/restart and the tail of its log. */
async function renderCollector(ctx) {
	const [state, collector, fleetStatus] = await Promise.all([
		invoke("daemon_state"),
		invoke("collector", { args: ["status"] }).catch(() => null),
		invoke("fleet", { args: ["status"] }).catch(() => null),
	]);
	const running = Boolean(state.running);
	const updatedAt = Date.now();
	const updatedNode = el("span.card-updated", { text: freshnessLabel(updatedAt) });
	const statusHead = cardHead("pulse", "采集服务");
	statusHead.append(updatedNode);
	const statusActions = el("div.collector-head-actions", {}, ...collectorStatusActions(ctx, running));
	const statusBody = el("div", {}, ...collectorStatusBody(state, collector));
	const statusCard = el(
		"section.card",
		{},
		el("div.collector-head", {}, statusHead, statusActions),
		statusBody,
	);
	const rowsWrap = el("div.collector-table", {}, ...collectorHealthRows(ctx, collector));
	const onlyErrors = el("input", { type: "checkbox" });
	const applyRowFilter = () => {
		for (const row of rowsWrap.querySelectorAll(".collector-row")) {
			row.hidden = onlyErrors.checked && row.dataset.ok === "1";
		}
	};
	onlyErrors.addEventListener("change", applyRowFilter);
	const collectorCard = el(
		"section.card",
		{},
		el(
			"div.collector-head",
			{},
			cardHead("list", "采集明细"),
			el("label.switch-row.collector-filter", {}, onlyErrors, el("span", { text: "只看异常" })),
		),
		rowsWrap,
	);
	const logsPre = el("pre", { text: "展开后加载…" });
	const logsDetails = el(
		"details.card-more",
		{},
		el("summary", { text: "查看最近 100 行" }),
		logsPre,
	);
	let logsLoaded = false;
	logsDetails.addEventListener("toggle", () => {
		if (!logsDetails.open || logsLoaded) return;
		logsLoaded = true;
		logsPre.textContent = "加载中…";
		invoke("daemon_logs", { lines: 100 })
			.then((logs) => {
				logsPre.textContent = (logs.lines ?? []).join("\n") || "（暂无日志）";
			})
			.catch((error) => {
				logsLoaded = false;
				logsPre.textContent = `读取失败：${errorText(error)}`;
			});
	});
	const logsCard = el("section.card", {}, cardHead("note", "采集日志"), logsDetails);
	let mirrorCard;
	try {
		const mirror = await invoke("mirror_status");
		const config = mirror.config ?? {};
		const lease = mirror.lease;
		const node = mirror.node || "本机";
		const tick = mirror.leases?.tick;
		const last = mirror.last;
		const sourceHint = el("div.card-hint", {
			text: "单源单采；本机离线时对端接管；同步从对端拉取。",
		});
		const sourceRows = Object.entries(mirror.leases?.sources ?? {}).map(([source, entry]) => {
			const ownedLocally = entry?.node === node;
			return el(
				"div.mirror-source",
				{},
				el("span.mirror-source-name", { text: source }),
				el("span.mirror-source-owner", {
					text: ownedLocally ? "本机采集" : `由 ${entry?.node ?? "?"} 采集`,
				}),
				el(
					"span.mirror-source-actions",
					{},
					iconButton(ownedLocally ? "power" : "play", ownedLocally ? "释放" : "接管", async () => {
						try {
							await invoke("fleet", { args: [ownedLocally ? "release" : "claim", source] });
							await ctx.navigate("collector");
						} catch (error) {
							ctx.toast(`失败：${errorText(error)}`);
						}
					}),
					ownedLocally
						? null
						: iconButton("refresh", "重新拉取", async (event) => {
								event.currentTarget.disabled = true;
								try {
									const result = await invoke("mirror", { args: ["pull", source] });
									if (result.ok === false) throw new Error(result.error || "拉取失败");
									ctx.toast(`${source} 已重新拉取`);
									await ctx.navigate("collector");
								} catch (error) {
									ctx.toast(`拉取失败：${errorText(error)}`);
								} finally {
									event.currentTarget.disabled = false;
								}
							}),
				),
			);
		});
		const fleetButtons = el(
			"div.card-foot",
			{},
			iconButton("refresh", "拉取共享配置", async () => {
				try {
					await invoke("fleet", { args: ["sync"] });
					await ctx.navigate("collector");
				} catch (error) {
					ctx.toast(`失败：${errorText(error)}`);
				}
			}),
			iconButton("save", "发布本机配置", async () => {
				try {
					await invoke("fleet", { args: ["push"] });
					await ctx.navigate("collector");
				} catch (error) {
					ctx.toast(`失败：${errorText(error)}`);
				}
			}),
		);
		const peerHost = el("input", { type: "text", spellcheck: "false", value: config.peer?.host ?? "" });
		const peerUser = el("input", { type: "text", spellcheck: "false", value: config.peer?.user ?? "" });
		const peerPort = el("input", { type: "number", min: "1", max: "65535", value: config.peer?.port ?? "" });
		const peerKey = el("input", { type: "text", spellcheck: "false", value: config.peer?.sshKey ?? "" });
		const remoteRoot = el("input", { type: "text", spellcheck: "false", value: config.peer?.remoteArchiveRoot ?? "" });
		const rsyncPath = el("input", { type: "text", spellcheck: "false", value: config.sync?.rsync ?? "" });
		const initiator = el("input", { type: "checkbox" });
		initiator.checked = config.sync?.initiator === true;
		const saveSync = iconButton("save", "保存同步设置", async () => {
				const args = [
					"config",
					"set",
					"--peer-host",
					peerHost.value.trim(),
					"--peer-user",
					peerUser.value.trim(),
					"--peer-key",
					peerKey.value.trim(),
					"--remote-root",
					remoteRoot.value.trim(),
					"--initiator",
					initiator.checked ? "true" : "false",
					"--rsync",
					rsyncPath.value.trim(),
				];
				if (peerPort.value.trim()) args.push("--peer-port", peerPort.value.trim());
				await ctx.saveWith(saveSync, "同步设置已保存", () => invoke("mirror", { args }));
				setTimeout(() => { if (ctx.current === "collector") void ctx.navigate("collector"); }, 800);
		});
		const syncNow = iconButton("refresh", "立即同步", async (event) => {
				event.currentTarget.disabled = true;
				try {
					const result = await invoke("mirror", { args: ["sync"] });
					if (result.ok === false) throw new Error("同步有失败项");
					ctx.toast("同步完成");
					await ctx.navigate("collector");
				} catch (error) {
					ctx.toast(`同步失败：${errorText(error)}`);
				} finally {
					event.currentTarget.disabled = false;
				}
		});
		const sshField = field("SSH 私钥路径", null, peerKey);
		sshField.classList.add("wide");
		const remoteField = field("对端归档目录", null, remoteRoot);
		remoteField.classList.add("wide");
		const rsyncField = field("rsync 路径（可选）", null, rsyncPath);
		rsyncField.classList.add("wide");
		const syncSettings = el(
			"details.card-more",
			{},
			el("summary", { text: "网络与同步（高级）" }),
			el(
				"div.settings-grid.sync-grid",
				{},
				field("对端 IP / 主机", null, peerHost),
				field("对端用户", null, peerUser),
				field("SSH 端口", null, peerPort),
				field(
					"由本机发起同步",
					"笔记本 / 非固定 IP 打开；固定锚点关闭",
					el("label.switch", {}, initiator, el("span.switch-track")),
				),
				sshField,
				remoteField,
				rsyncField,
			),
			el("span.card-path", { text: `本机归档：${mirror.localRoot ?? "见采集器配置"}` }),
			el("div.card-foot", {}, saveSync, syncNow),
		);
		const summaryRows = [
			["本机", node],
			["对端", `${config.peer?.host || "未配置"}${mirror.current?.note ? ` · ${mirror.current.note}` : ""}`],
			["提醒", tick?.node ? `${tick.node} 负责` : "未分配"],
			["同步", config.sync?.initiator ? "本机主动" : "对端发起"],
			["上次", last ? (last.ok ? "成功" : "失败") : "从未"],
		];
		mirrorCard = el(
			"section.card",
			{},
			cardHead("refresh", "节点与同步"),
			el(
				"div.mirror-summary",
				{},
				...summaryRows.map(([key, value]) =>
					el("span.mirror-kv", {}, el("span.mirror-k", { text: key }), el("span.mirror-v", { text: value })),
				),
			),
			sourceHint,
			...sourceRows,
			syncSettings,
			fleetButtons,
		);
	} catch (error) {
		mirrorCard = el(
			"div.card",
			{},
			el("div.card-title", { text: "节点与同步" }),
			el("pre", { text: `未配置或读取失败：${errorText(error)}` }),
		);
	}
	collectorView = { ctx, statusActions, statusBody, rowsWrap, applyRowFilter, updatedNode, updatedAt };
	return [el("div.collector-stack", {}, statusCard, collectorCard, logsCard, mirrorCard)];
}

let collectorView = null;
let collectorRefreshBusy = false;

function collectorEditing() {
	const active = document.activeElement;
	if (active instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit"].includes(active.type)) {
		return true;
	}
	return active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement;
}

setInterval(() => {
	const node = collectorView?.updatedNode;
	if (node?.isConnected && collectorView.updatedAt) node.textContent = freshnessLabel(collectorView.updatedAt);
}, 1000);

async function refreshCollector(ctx) {
	if (ctx.current !== "collector" || collectorRefreshBusy) return true;
	if (collectorEditing()) return true;
	if (!collectorView || !collectorView.statusBody.isConnected) return true;
	collectorRefreshBusy = true;
	try {
		const [state, collector] = await Promise.all([
			invoke("daemon_state"),
			invoke("collector", { args: ["status"] }).catch(() => null),
		]);
		const view = collectorView;
		if (ctx.current !== "collector" || !view.statusBody.isConnected) return true;
		view.statusActions.replaceChildren(...collectorStatusActions(ctx, Boolean(state.running)));
		view.statusBody.replaceChildren(...collectorStatusBody(state, collector));
		view.rowsWrap.replaceChildren(...collectorHealthRows(ctx, collector));
		view.applyRowFilter();
		view.updatedAt = Date.now();
		view.updatedNode.textContent = freshnessLabel(view.updatedAt);
	} catch {
		// Keep current content; the next poll retries.
	} finally {
		collectorRefreshBusy = false;
	}
	return true;
}

export const collectorTab = {
	label: "采集器",
	title: "归档采集服务",
	icon: "pulse",
	render: renderCollector,
	live: true,
	pollEvery: 30000,
	poll(ctx) {
		return refreshCollector(ctx);
	},
	refresh(ctx) {
		return refreshCollector(ctx);
	},
};
