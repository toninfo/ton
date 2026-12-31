// Knowledge tab: archive root, content sources and embedding settings.

import { el, errorText, freshnessLabel, invoke, relativeTime } from "../../common.js";
import { cardHead, confirmIconButton, field, iconButton } from "../../ui-kit.js";

/** Knowledge page: native desktop controls, backed by `ton kb desktop … --json`. */
const KB_SOURCE_TONE = {
	ready: "ok",
	"needs-config": "warn",
	"needs-login": "warn",
	stub: "muted",
	idle: "muted",
};

function kbBadge(text, tone = "muted") {
	return el(`span.badge.${tone}`, { text });
}

function kbSourceHint(c, enabled, ownerOther, owner) {
	if (ownerOther) return "打开开关可接管";
	if (!enabled) return "未启用；打开开关后本机接管并同步";
	return c.status === "ready" ? c.hint : c.hint || c.statusLabel;
}

function kbSourceConfig(ctx, c, cfg, meta) {
	const id = c.id;
	const details = el("details.kb-source-config");
	const body = el("div.kb-source-form");
	details.append(el("summary", { text: id === "wechat" ? "采集黑名单" : "连接信息" }), body);

	let collect = () => ({ patch: {} });
	if (id === "wechat") {
		const current = cfg.wechat ?? {};
		const names = el("textarea", {
			rows: "4",
			placeholder: "每行一个显示名，例如：某某群",
		});
		names.value = (current.blacklist ?? []).join("\n");
		const ids = el("textarea", {
			rows: "3",
			placeholder: "每行一个 wxid / roomid；改名也生效",
		});
		ids.value = (current.blacklistIds ?? []).join("\n");
		const lookup = el("input", { type: "text", placeholder: "名称关键词" });
		const popup = el("div.kb-contact-pop");
		popup.hidden = true;
		const addContact = (hit) => {
			const lines = ids.value
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
			if (lines.includes(hit.id)) {
				ctx.toast(`已在黑名单：${hit.name}`);
				return;
			}
			lines.push(hit.id);
			ids.value = lines.join("\n");
			ids.dispatchEvent(new Event("focusout", { bubbles: true }));
			ctx.toast(`已加入黑名单：${hit.name}`);
		};
		let searchSeq = 0;
		let searchTimer = 0;
		let popupListening = false;
		const onOutsidePointer = (event) => {
			if (event.target === lookup || popup.contains(event.target)) return;
			hidePopup();
		};
		const attachPopupListeners = () => {
			if (popupListening) return;
			popupListening = true;
			document.addEventListener("pointerdown", onOutsidePointer, true);
			window.addEventListener("scroll", placePopup, true);
			window.addEventListener("resize", placePopup);
		};
		const detachPopupListeners = () => {
			if (!popupListening) return;
			popupListening = false;
			document.removeEventListener("pointerdown", onOutsidePointer, true);
			window.removeEventListener("scroll", placePopup, true);
			window.removeEventListener("resize", placePopup);
		};
		const hidePopup = () => {
			popup.hidden = true;
			detachPopupListeners();
		};
		const placePopup = () => {
			if (popup.hidden) return;
			const rect = lookup.getBoundingClientRect();
			if (rect.width === 0 || rect.bottom < 0 || rect.top > window.innerHeight) {
				hidePopup();
				return;
			}
			const left = Math.min(Math.max(8, rect.left), window.innerWidth - popup.offsetWidth - 8);
			let top = rect.bottom + 6;
			if (top + popup.offsetHeight > window.innerHeight - 8 && rect.top - popup.offsetHeight - 6 >= 8) {
				top = rect.top - popup.offsetHeight - 6;
			}
			popup.style.left = `${Math.round(left)}px`;
			popup.style.top = `${Math.round(top)}px`;
		};
		const search = async () => {
			const q = lookup.value.trim();
			const seq = ++searchSeq;
			clearTimeout(searchTimer);
			if (!q) {
				hidePopup();
				return;
			}
			try {
				const result = await invoke("knowledge", { args: ["wechat-contacts", q] });
				if (seq !== searchSeq) return;
				const contacts = Array.isArray(result.contacts) ? result.contacts : [];
				popup.replaceChildren();
				if (contacts.length === 0) {
					popup.append(el("div.kb-contact-empty", { text: "没有匹配的联系人或群。" }));
				} else {
					for (const hit of contacts) {
						popup.append(
							el(
								"div.kb-contact-hit",
								{},
								el("span.kb-contact-name", { text: hit.name }),
								el("span.kb-contact-id", { text: hit.id }),
								el("button.small", { text: "加入", onclick: () => addContact(hit) }),
							),
						);
					}
				}
				popup.hidden = false;
				attachPopupListeners();
				placePopup();
			} catch (error) {
				if (seq !== searchSeq) return;
				popup.replaceChildren(el("div.kb-contact-empty", { text: `搜索失败：${errorText(error)}` }));
				popup.hidden = false;
				attachPopupListeners();
				placePopup();
			}
		};
		lookup.addEventListener("input", () => {
			clearTimeout(searchTimer);
			searchTimer = window.setTimeout(() => void search(), 250);
		});
		lookup.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				void search();
			} else if (event.key === "Escape") {
				hidePopup();
			}
		});
		details.addEventListener("toggle", () => {
			if (!details.open) hidePopup();
		});
		body.append(
			el("p.kb-note", { text: "命中黑名单的会话不采集、不做 OCR/媒体。电脑登录微信后点同步即可。" }),
			el(
				"div.kb-blacklist-cols",
				{},
				el(
					"div.kb-blacklist-col",
					{},
					field("黑名单名称", "每行一个，按显示名子串匹配（忽略空白、大小写）", names),
				),
				el(
					"div.kb-blacklist-col",
					{},
					field("黑名单 ID", "每行一个 wxid / roomid；改名也生效", ids),
					el("div.field.kb-search-row", {}, lookup),
					popup,
				),
			),
		);
		collect = () => ({
			patch: {
				wechat: {
					blacklist: names.value.split("\n").map((line) => line.trim()).filter(Boolean),
					blacklistIds: ids.value.split("\n").map((line) => line.trim()).filter(Boolean),
				},
			},
		});
		return { details, body, collect };
	}

	if (id === "email") {
		const configured = Array.isArray(cfg.email) ? cfg.email : [];
		const accounts = configured.length > 0 ? configured : [{}];
		const passwordUsers = new Set((meta.emailPasswordUsers || []).map((user) => String(user).toLowerCase()));
		const envPasswordSet = Boolean(meta.emailEnvPasswordSet);
		const rows = [];
		const list = el("div.kb-email-list");
		const addRow = (account = {}) => {
			const name = el("input", { type: "text", placeholder: "账号名称（可选）", value: account.name || "" });
			const host = el("input", { type: "text", placeholder: "例如 imap.qq.com", value: account.host || "" });
			const port = el("input", { type: "number", placeholder: "993", value: account.port ?? "" });
			const user = el("input", { type: "text", placeholder: "name@example.com", value: account.user || "" });
			const saved = Boolean(account.user && passwordUsers.has(String(account.user).toLowerCase()));
			const password = el("input", {
				type: "password",
				autocomplete: "new-password",
				placeholder: saved
					? "已有密码；留空不修改"
					: envPasswordSet
						? "已用 TON_EMAIL_PASSWORD；留空沿用"
						: "邮箱密码或授权码",
			});
			const env = el("input", {
				type: "text",
				placeholder: "TON_EMAIL_PASSWORD",
				value: account.passwordEnv || "",
			});
			const folders = el("input", {
				type: "text",
				placeholder: "INBOX，多个用逗号分隔",
				value: (account.folders || []).join(", "),
			});
			const tls = el("input", { type: "checkbox" });
			tls.checked = account.tls !== false;
			const entry = { name, host, port, user, password, env, folders, tls };
			const row = el(
				"div.kb-email-row",
				{},
				el(
					"div.kb-email-row-head",
					{},
					name,
					iconButton("trash", "删除账号", () => {
						row.remove();
						const index = rows.indexOf(entry);
						if (index >= 0) rows.splice(index, 1);
					}),
				),
				el(
					"div.settings-grid",
					{},
					field("IMAP 服务器", null, host),
					field("端口", "一般 993", port),
					field("邮箱账号", null, user),
					field("密码", null, password),
					field("密码环境变量", "留空读 TON_EMAIL_PASSWORD", env),
					field("收件箱", "可选，逗号分隔", folders),
				),
				el("label.switch-row", {}, tls, el("span", { text: "加密连接（TLS）" })),
			);
			list.append(row);
			rows.push(entry);
		};
		for (const account of accounts) addRow(account);
		const add = el("button.small", { type: "button", text: "添加邮箱账号" });
		add.addEventListener("click", () => addRow({}));
		body.append(list, el("div.kb-form-foot", {}, add));
		collect = () => {
			const patch = {};
			const secrets = {};
			const passwords = {};
			const seen = new Set();
			const out = [];
			for (const row of rows) {
				const host = row.host.value.trim();
				const user = row.user.value.trim();
				const name = row.name.value.trim();
				if (!host && !user && !name) continue;
				const label = name || user || "邮箱账号";
				if (!host || !user) return { error: `${label}：请填写 IMAP 服务器和邮箱账号。` };
				const key = user.toLowerCase();
				if (seen.has(key)) return { error: `邮箱账号重复：${user}` };
				seen.add(key);
				const account = { host, user, tls: row.tls.checked };
				if (name) account.name = name;
				const portRaw = row.port.value.trim();
				if (portRaw) {
					const port = Number(portRaw);
					if (!Number.isFinite(port) || port <= 0) return { error: `${label}：端口需为正整数。` };
					account.port = port;
				}
				const envName = row.env.value.trim();
				if (envName) account.passwordEnv = envName;
				const foldersRaw = row.folders.value.trim();
				if (foldersRaw) {
					account.folders = foldersRaw
						.split(/[,，]/)
						.map((value) => value.trim())
						.filter(Boolean);
				}
				out.push(account);
				const password = row.password.value;
				if (password) passwords[key] = password;
				else if (!passwordUsers.has(key) && !envPasswordSet) {
					return { error: `${label}：请填写邮箱密码（或授权码）。` };
				}
			}
			if (out.length === 0) return { error: "请至少填写一个邮箱账号。" };
			patch.email = out;
			if (Object.keys(passwords).length > 0) secrets.emailPasswords = passwords;
			return { patch, secrets: Object.keys(secrets).length > 0 ? secrets : undefined };
		};
		return { details, body, collect };
	}

	if (id === "notion") {
		const notion = cfg.notion || {};
		const tokenReady = Boolean(notion.token || notion.tokenFile || meta.notion?.tokenReady);
		const token = el("input", {
			type: "password",
			autocomplete: "off",
			placeholder: tokenReady ? "已保存，留空不修改" : "粘贴 Notion 集成 Token",
		});
		const pages = el("input", {
			type: "text",
			value: (notion.pageIds || []).join(", "),
			placeholder: "页面 ID，逗号分隔；留空按集成权限同步",
		});
		body.append(
			el(
				"div.settings-grid",
				{},
				field("集成 Token", notion.tokenFile ? `来源：${notion.tokenFile}` : null, token),
				field("指定页面", "可选", pages),
			),
		);
		collect = () => {
			const patch = { notion: {} };
			const value = token.value.trim();
			if (value) patch.notion.token = value;
			const raw = pages.value.trim();
			patch.notion.pageIds = raw
				? raw.split(/[,，]/).map((item) => item.trim()).filter(Boolean)
				: [];
			if (!value && !notion.token && !notion.tokenFile && !meta.notion?.tokenReady) {
				return { error: "请粘贴 Notion 集成 Token。" };
			}
			return { patch };
		};
		return { details, body, collect };
	}

	if (id === "obsidian") {
		const vaults = el("textarea.compact", {
			placeholder: "每行一个笔记库路径",
		});
		vaults.value = (cfg.obsidian?.vaults || [])
			.map((entry) => entry.path || "")
			.filter(Boolean)
			.join("\n");
		body.append(field("笔记库文件夹", "文件夹里应有 .obsidian 配置目录", vaults));
		collect = () => {
			const paths = vaults.value
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
			if (paths.length === 0) return { error: "请至少填写一个 Obsidian 笔记库文件夹。" };
			return { patch: { obsidian: { vaults: paths.map((path) => ({ path })) } } };
		};
		return { details, body, collect };
	}

	if (id === "tencent-docs") {
		const tencent = cfg["tencent-docs"] || {};
		const clientId = el("input", {
			type: "text",
			value: tencent.clientId || meta.tencentDocs?.clientId || "",
		});
		const clientSecret = el("input", { type: "password", autocomplete: "off", placeholder: "留空不修改" });
		const openId = el("input", {
			type: "text",
			value: tencent.openId || meta.tencentDocs?.openId || "",
		});
		const accessToken = el("input", {
			type: "password",
			autocomplete: "off",
			placeholder: meta.tencentDocs?.tokenReady ? "已保存，留空不修改" : "访问令牌",
		});
		body.append(
			el(
				"div.settings-grid",
				{},
				field("应用 ID", null, clientId),
				field("应用密钥", null, clientSecret),
				field("用户 openId", null, openId),
				field("访问令牌", tencent.tokenFile ? `来源：${tencent.tokenFile}` : null, accessToken),
			),
		);
		collect = () => {
			const patch = { "tencent-docs": {} };
			const set = (key, input) => {
				const value = input.value.trim();
				if (value) patch["tencent-docs"][key] = value;
			};
			set("clientId", clientId);
			set("clientSecret", clientSecret);
			set("openId", openId);
			set("accessToken", accessToken);
			if (!patch["tencent-docs"].clientId && !tencent.clientId) return { error: "请填写应用 ID。" };
			if (!patch["tencent-docs"].openId && !tencent.openId) return { error: "请填写用户 openId。" };
			if (!patch["tencent-docs"].accessToken && !tencent.accessToken && !tencent.tokenFile) {
				return { error: "请填写访问令牌。" };
			}
			return { patch };
		};
		return { details, body, collect };
	}

	if (id === "git") {
		const repos = el("textarea.compact", {
			placeholder: "每行一个在线 Git 地址，例如 https://github.com/org/repo.git",
		});
		repos.value = (cfg.git?.repos || [])
			.map((entry) => entry.url || "")
			.filter(Boolean)
			.join("\n");
		body.append(field("仓库列表", "各节点按 URL 自行 clone 到归档文件夹的 git 子目录", repos));
		collect = () => {
			const lines = repos.value
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
			if (lines.length === 0) return { error: "请至少填一个在线 Git 地址。" };
			const invalid = lines.find((line) => !/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(line));
			if (invalid) return { error: `只支持在线 Git 地址，不接受本地路径：${invalid}` };
			return { patch: { git: { repos: lines.map((url) => ({ url })) } } };
		};
		return { details, body, collect };
	}

	body.append(el("p.kb-note", { text: "暂无该来源的配置表单。" }));
	return { details, body, collect };
}

function kbSourceMain(c, cfg, meta, owner, node, hasArchive, last) {
	const ownerOther = Boolean(owner && owner !== node);
	const enabled = Boolean(c.enabled) && !ownerOther;
	const badges = [];
	if (c.indexedDocs > 0) badges.push(kbBadge(`${c.indexedDocs} 条`, "ok"));
	if (enabled && c.status !== "ready" && c.status !== "idle") {
		badges.push(kbBadge(c.statusLabel || c.status, KB_SOURCE_TONE[c.status] || "warn"));
	}
	if (ownerOther) badges.push(kbBadge(`节点 ${owner}`, "muted"));
	return el(
		"div.kb-source-main",
		{},
		el("div.kb-source-title", {}, el("strong", { text: c.label }), ...badges),
		el("div.kb-source-hint", { text: kbSourceHint(c, enabled, ownerOther, owner) || "" }),
		last
			? el("div.kb-source-meta", {
					text: `上次 ${relativeTime(last.at) || "刚刚"}${last.ok ? "" : " · 失败"}${last.ok ? "" : last.note ? ` · ${last.note}` : ""}`,
				})
			: null,
	);
}

function kbAgentMain(c, hasArchive, last) {
	const enabled = Boolean(c.enabled);
	const badges = [];
	if (c.docs > 0) badges.push(kbBadge(`${c.docs} 条`, "ok"));
	if (enabled && c.status !== "ready") {
		badges.push(kbBadge(c.statusLabel || c.status, KB_SOURCE_TONE[c.status] || "warn"));
	}
	return el(
		"div.kb-source-main",
		{},
		el("div.kb-source-title", {}, el("strong", { text: c.label }), ...badges),
		...(hasArchive
			? c.hint
				? [el("div.kb-source-hint", { text: c.hint })]
				: []
			: [el("div.kb-source-hint", { text: "先设置归档文件夹，再启用这个 Agent 来源。" })]),
		last
			? el("div.kb-source-meta", {
					text: `上次 ${relativeTime(last.at) || "刚刚"}${last.ok ? "" : " · 失败"}${last.ok ? "" : last.note ? ` · ${last.note}` : ""}`,
				})
			: null,
	);
}

function knowledgeSummary(status, node, coverage, coveredChunks, totalChunks, ocrPending) {
	return `${node ? `本机 ${node} · ` : ""}${status.totalDocs ?? 0} 条文档 · ${status.mode ?? "fts"}${
		coverage === null ? "" : ` · 向量 ${coverage}%（${coveredChunks}/${totalChunks} 块）`
	}${Number.isFinite(ocrPending) ? ` · OCR 待处理 ${ocrPending}` : ""}`;
}

function knowledgeMetrics(data) {
	const status = data.status || {};
	const archive = data.archive || {};
	const root = archive.root || "";
	const node = data.node || "";
	const hasArchive = Boolean(root.trim());
	const collector = data.collectorStatus || null;
	const totalChunks = Number(status.totalChunks) || 0;
	const vectorChunks = Number(status.vectorDocs) || 0;
	const coveredChunks = Math.min(vectorChunks, totalChunks);
	const coverage =
		status.mode === "hybrid" && totalChunks > 0 ? Math.round((coveredChunks / totalChunks) * 100) : null;
	const ocrRaw = Number(collector?.lastQueues?.ocrPending);
	const ocrPending = Number.isFinite(ocrRaw) ? ocrRaw : undefined;
	return {
		status,
		root,
		node,
		hasArchive,
		totalChunks,
		coveredChunks,
		coverage,
		ocrPending,
		lastSources: Array.isArray(collector?.lastSources) ? collector.lastSources : [],
	};
}

function applyArchiveWarn(node, coverage) {
	const show = coverage !== null && coverage < 95;
	node.hidden = !show;
	if (show) {
		node.replaceChildren(
			kbBadge("向量未补齐", "warn"),
			el("span", { text: "后台会按轮补；也可点右侧重建索引。" }),
		);
	} else {
		node.replaceChildren();
	}
}

function kbSourceCard(ctx, c, cfg, meta, owner, node, hasArchive, last, view) {
	const ownerOther = Boolean(owner && owner !== node);
	const enabled = Boolean(c.enabled) && !ownerOther;
	const toggle = el("input", { type: "checkbox" });
	toggle.checked = enabled;
	toggle.disabled = !hasArchive;
	toggle.addEventListener("change", async () => {
		const on = toggle.checked;
		toggle.disabled = true;
		try {
			await invoke("knowledge", {
				args: ["patch", "-"],
				stdin: JSON.stringify({ enabled: { [c.id]: on } }),
			});
			ctx.toast(on ? "已启用；另一节点会在下一轮停止采集" : "已停用，已从检索索引移除");
			await ctx.navigate("knowledge");
		} catch (error) {
			toggle.checked = !on;
			ctx.toast(`失败：${errorText(error)}`);
		} finally {
			toggle.disabled = !hasArchive;
		}
	});

	const main = kbSourceMain(c, cfg, meta, owner, node, hasArchive, last);
	view?.sourceMains.set(c.id, main);
	view?.sourceToggles.set(c.id, toggle);

	const actions = [];
	if (enabled && c.runnable) {
		const sync = iconButton("refresh", "立即同步", async () => {
			sync.disabled = true;
			try {
				const result = await invoke("knowledge", { args: ["sync", c.id] });
				const note = (result.results || []).map((item) => `${item.id}: ${item.note}`).join("；");
				ctx.toast(note || "同步完成");
			} catch (error) {
				ctx.toast(`同步失败：${errorText(error)}`);
			} finally {
				sync.disabled = false;
			}
		});
		actions.push(sync);
	}
	if (!hasArchive) actions.push(el("span.card-hint", { text: "先设置归档文件夹" }));

	const children = [
		el(
			"div.kb-source",
			{},
			el(
				"div.kb-source-head",
				{},
				el("label.switch", {}, toggle, el("span.switch-track")),
				main,
				el("div.kb-source-actions", {}, ...actions),
			),
		),
	];

	if (enabled) {
		const { details, body, collect } = kbSourceConfig(ctx, c, cfg, meta);
		if (c.status === "needs-config" || c.status === "needs-login") details.open = true;
		const saveButton = iconButton("save", c.id === "wechat" ? "保存黑名单" : "保存连接信息", () => void persist(false), "primary");
		const persist = async (silent) => {
			const payload = collect();
			if (payload.error) {
				if (!silent) ctx.toast(payload.error);
				return;
			}
			const bodyPayload = payload.secrets ? { ...payload.patch, secrets: payload.secrets } : payload.patch;
			await ctx.saveWith(saveButton, "已保存", () =>
				invoke("knowledge", {
					args: ["patch", "-"],
					stdin: JSON.stringify(bodyPayload),
				}),
			);
		};
		// 文本框离开连接信息区域时自动保存；控件本身仍保留保存按钮。
		body.addEventListener("focusout", (event) => {
			const target = event.target;
			if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
			const next = event.relatedTarget;
			if (next instanceof Node && body.contains(next)) return;
			void persist(true);
		});
		body.append(el("div.kb-form-foot", {}, saveButton));
		children.push(details);
	}
	return el("div.kb-source-card", {}, ...children);
}

function kbAgentCard(ctx, c, hasArchive, last, view) {
	const enabled = Boolean(c.enabled);
	const toggle = el("input", { type: "checkbox" });
	toggle.checked = enabled;
	toggle.disabled = !hasArchive;
	toggle.addEventListener("change", async () => {
		const on = toggle.checked;
		toggle.disabled = true;
		try {
			await invoke("knowledge", {
				args: ["agents-patch", "-"],
				stdin: JSON.stringify({ enabled: { [c.id]: on } }),
			});
			ctx.toast(on ? "已启用；点同步更新长期记忆与会话摘要" : "已停用，已从检索索引移除");
			await ctx.navigate("knowledge");
		} catch (error) {
			toggle.checked = !on;
			ctx.toast(`失败：${errorText(error)}`);
		} finally {
			toggle.disabled = !hasArchive;
		}
	});

	const main = kbAgentMain(c, hasArchive, last);
	view?.agentMains.set(c.id, main);
	view?.agentToggles.set(c.id, toggle);

	const actions = [];
	if (enabled && hasArchive) {
		const sync = iconButton("refresh", "立即同步", async () => {
			sync.disabled = true;
			try {
				const result = await invoke("knowledge", { args: ["sync", c.id] });
				const note = (result.results || []).map((item) => `${item.id}: ${item.note}`).join("；");
				ctx.toast(note || "同步完成");
				await ctx.navigate("knowledge");
			} catch (error) {
				ctx.toast(`同步失败：${errorText(error)}`);
			} finally {
				sync.disabled = false;
			}
		});
		actions.push(sync);
	}
	if (!hasArchive) actions.push(el("span.card-hint", { text: "先设置归档文件夹" }));

	return el(
		"div.kb-source-card",
		{},
		el(
			"div.kb-source",
			{},
			el(
				"div.kb-source-head",
				{},
				el("label.switch", {}, toggle, el("span.switch-track")),
				main,
				el("div.kb-source-actions", {}, ...actions),
			),
		),
	);
}

async function renderKnowledge(ctx) {
	const data = await invoke("knowledge", { args: ["state"] });
	const status = data.status || {};
	const archive = data.archive || {};
	const root = archive.root || "";
	const collectors = Array.isArray(data.collectors) ? data.collectors : [];
	const agentSources = Array.isArray(data.agentSources) ? data.agentSources : [];
	const cfg = data.collectorsConfig || {};
	const meta = data.collectorsMeta || {};
	const owners = data.sourceOwners || {};
	const node = data.node || "";
	const hasArchive = Boolean(root.trim());
	const embedding = status.embedding;
	const defaults = data.defaults?.embedding || {};
	const collector = data.collectorStatus || null;
	const lastSources = Array.isArray(collector?.lastSources) ? collector.lastSources : [];
	const metrics = knowledgeMetrics(data);
	const lastBySource = new Map(metrics.lastSources.map((entry) => [entry.id, entry]));
	const totalChunks = metrics.totalChunks;
	const coveredChunks = metrics.coveredChunks;
	const coverage = metrics.coverage;
	const ocrPending = metrics.ocrPending;

	const archiveInput = el("input", { type: "text", value: root, placeholder: "例如 ~/Documents/ton-archive" });
	const persistRoot = async () => {
		const path = archiveInput.value.trim();
		if (!path) {
			ctx.toast("先填写归档文件夹。");
			return;
		}
		await ctx.saveWith(saveRoot, "归档文件夹已保存", () =>
			invoke("knowledge", { args: ["archive-root", path] }),
		);
		setTimeout(() => { if (ctx.current === "knowledge") void ctx.navigate("knowledge"); }, 800);
	};
	const saveRoot = iconButton("save", "保存归档文件夹", () => void persistRoot(), "primary");
	archiveInput.title = "修改后点击右侧保存；失焦不会保存，避免误改归档目录";
	const syncSaveState = () => {
		saveRoot.disabled = !archiveInput.value.trim() || archiveInput.value.trim() === root.trim();
	};
	archiveInput.addEventListener("input", syncSaveState);
	syncSaveState();
	const reindex = iconButton("pulse", "重建索引", async () => {
		reindex.disabled = true;
		try {
			await invoke("knowledge", { args: ["reindex"] });
			ctx.toast("索引重建完成");
		} catch (error) {
			ctx.toast(`重建失败：${errorText(error)}`);
		} finally {
			reindex.disabled = false;
		}
	});
	const archiveSummary = el("div.card-hint", {
		text: knowledgeSummary(status, metrics.node, coverage, coveredChunks, totalChunks, ocrPending),
	});
	const archiveWarn = el("div.kb-warn", { hidden: true });
	applyArchiveWarn(archiveWarn, coverage);
	const view = {
		ctx,
		node: metrics.node,
		hasArchive: metrics.hasArchive,
		sourceMains: new Map(),
		agentMains: new Map(),
		sourceToggles: new Map(),
		agentToggles: new Map(),
		archiveSummary,
		archiveWarn,
		updatedAt: Date.now(),
		updatedNode: el("span.card-updated", { text: freshnessLabel(Date.now()) }),
		idsKey: `${collectors.map((c) => c.id).join(",")}|${agentSources.map((c) => c.id).join(",")}`,
	};
	knowledgeView = view;
	const archiveHead = cardHead("book", "知识库");
	archiveHead.append(view.updatedNode);
	const archiveCard = el(
		"section.card",
		{},
		archiveHead,
		archiveSummary,
		archiveWarn,
		el("div.kb-path-row", {}, archiveInput, saveRoot, reindex),
	);

	const sourceList = collectors.map((c) =>
		kbSourceCard(ctx, c, cfg, meta, owners[c.id], node, hasArchive, lastBySource.get(c.id), view),
	);
	const agentList = agentSources.map((c) => kbAgentCard(ctx, c, hasArchive, lastBySource.get(c.id), view));

	const extraRoots = (status.roots || []).filter((item) => !String(item.id).startsWith("archive-"));
	const rootsCard = el(
		"section.card",
		{},
		cardHead("note", "额外索引目录"),
		el("div.card-hint", { text: "不经过同步、直接索引的本地文件夹。" }),
		extraRoots.length === 0
			? el("div.card-hint", { text: "暂无额外目录。" })
			: el(
					"div.kb-root-list",
					{},
					...extraRoots.map((item) =>
						el(
							"div.kb-root",
							{},
							el("span.kb-root-name", { text: item.id }),
							el("span.kb-root-path", { text: `${item.path} · ${item.docs} 条` }),
							confirmIconButton("trash", "移除目录", async () => {
								try {
									await invoke("knowledge", { args: ["root-rm", item.id] });
									ctx.toast("已移除");
									await ctx.navigate("knowledge");
								} catch (error) {
									ctx.toast(`移除失败：${errorText(error)}`);
								}
							}),
						),
					),
				),
	);
	const rootPath = el("input", { type: "text", placeholder: "目录路径" });
	const rootId = el("input", { type: "text", placeholder: "可选 id" });
	const addRoot = iconButton("plus", "添加目录", async () => {
		const path = rootPath.value.trim();
		if (!path) {
			ctx.toast("先填写目录路径。");
			return;
		}
		addRoot.disabled = true;
		try {
			await invoke("knowledge", {
				args: ["root-add", path, ...(rootId.value.trim() ? ["--id", rootId.value.trim()] : [])],
			});
			ctx.toast("已添加目录");
			await ctx.navigate("knowledge");
		} catch (error) {
			ctx.toast(`添加失败：${errorText(error)}`);
		} finally {
			addRoot.disabled = false;
		}
	});
	rootsCard.append(el("div.kb-path-row.kb-root-add", {}, rootPath, rootId, addRoot));

	const embModel = el("input", {
		type: "text",
		value: embedding?.model || defaults.model || "text-embedding-3-small",
	});
	const embBase = el("input", {
		type: "url",
		value: embedding?.baseUrl || defaults.baseUrl || "",
	});
	const embEnv = el("input", {
		type: "text",
		value: embedding?.apiKeyEnv || defaults.apiKeyEnv || "OPENAI_API_KEY",
	});
	const embProvider = el("input", {
		type: "text",
		value: embedding?.provider || defaults.provider || "openai-compatible",
	});
	const embDims = el("input", {
		type: "number",
		value: embedding?.dimensions ?? "",
		placeholder: "留空按模型默认",
	});
	const saveEmb = iconButton("save", "保存 Embedding", () => void persistEmbedding(), "primary");
	const persistEmbedding = async () => {
		const dimensions = embDims.value.trim() ? Number(embDims.value) : undefined;
		if (dimensions !== undefined && (!Number.isFinite(dimensions) || dimensions <= 0)) {
			ctx.toast("维度需为正整数。");
			return;
		}
		await ctx.saveWith(saveEmb, "Embedding 已保存；重建索引后生效", () =>
			invoke("knowledge", {
				args: ["embedding", "-"],
				stdin: JSON.stringify({
					model: embModel.value.trim(),
					baseUrl: embBase.value.trim(),
					apiKeyEnv: embEnv.value.trim(),
					provider: embProvider.value.trim(),
					...(dimensions ? { dimensions } : {}),
				}),
			}),
		);
		setTimeout(() => { if (ctx.current === "knowledge") void ctx.navigate("knowledge"); }, 800);
	};
	const configButtons = [saveEmb];
	if (embedding) {
		const clearEmb = iconButton("trash", "关闭 Embedding", async () => {
			await ctx.saveWith(clearEmb, "已关闭 Embedding", () =>
				invoke("knowledge", { args: ["embedding", "-"], stdin: JSON.stringify({ clear: true }) }),
			);
			setTimeout(() => { if (ctx.current === "knowledge") void ctx.navigate("knowledge"); }, 800);
		}, "danger");
		configButtons.push(clearEmb);
	}
	const embeddingCard = el(
		"details.card.card-more",
		{},
		el("summary", { text: "语义搜索（Embedding，一般不用动）" }),
		el(
			"div.settings-grid",
			{},
			field("模型", null, embModel),
			field("API 地址", null, embBase),
			field("密钥环境变量名", null, embEnv),
			field("提供方", null, embProvider),
			field("维度", "留空按模型默认", embDims),
		),
		el("div.card-foot", {}, ...configButtons),
	);

	const pages = [
		archiveCard,
		el("section.card", {}, cardHead("pulse", "内容来源"), el("div.kb-source-list", {}, ...sourceList)),
	];
	if (agentList.length > 0) {
		pages.push(
			el(
				"section.card",
				{},
				cardHead("book", "Agent 记忆"),
				el("div.kb-source-list", {}, ...agentList),
			),
		);
	}
	pages.push(rootsCard, embeddingCard);
	return pages;
}

let knowledgeView = null;
let knowledgeRefreshBusy = false;

function knowledgeEditing() {
	const active = document.activeElement;
	if (active instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit"].includes(active.type)) {
		return true;
	}
	return active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement;
}

setInterval(() => {
	const node = knowledgeView?.updatedNode;
	if (node?.isConnected && knowledgeView.updatedAt) node.textContent = freshnessLabel(knowledgeView.updatedAt);
}, 1000);

async function refreshKnowledge(ctx) {
	if (ctx.current !== "knowledge" || knowledgeRefreshBusy) return true;
	if (knowledgeEditing()) return true;
	if (!knowledgeView || !knowledgeView.archiveSummary.isConnected) return true;
	knowledgeRefreshBusy = true;
	try {
		const data = await invoke("knowledge", { args: ["state"] });
		const view = knowledgeView;
		if (ctx.current !== "knowledge" || !view.archiveSummary.isConnected) return true;
		const collectors = Array.isArray(data.collectors) ? data.collectors : [];
		const agentSources = Array.isArray(data.agentSources) ? data.agentSources : [];
		const idsKey = `${collectors.map((c) => c.id).join(",")}|${agentSources.map((c) => c.id).join(",")}`;
		if (idsKey !== view.idsKey) {
			await ctx.navigate("knowledge");
			return true;
		}
		const cfg = data.collectorsConfig || {};
		const meta = data.collectorsMeta || {};
		const owners = data.sourceOwners || {};
		const node = data.node || view.node;
		const hasArchive = Boolean((data.archive?.root || "").trim());
		const metrics = knowledgeMetrics(data);
		const lastBySource = new Map(metrics.lastSources.map((entry) => [entry.id, entry]));
		const summary = knowledgeSummary(
			metrics.status,
			metrics.node,
			metrics.coverage,
			metrics.coveredChunks,
			metrics.totalChunks,
			metrics.ocrPending,
		);
		if (view.archiveSummary.textContent !== summary) view.archiveSummary.textContent = summary;
		applyArchiveWarn(view.archiveWarn, metrics.coverage);
		view.updatedAt = Date.now();
		view.updatedNode.textContent = freshnessLabel(view.updatedAt);
		for (const c of collectors) {
			const toggle = view.sourceToggles.get(c.id);
			if (toggle) {
				const ownerOther = Boolean(owners[c.id] && owners[c.id] !== node);
				toggle.checked = Boolean(c.enabled) && !ownerOther;
				toggle.disabled = !hasArchive;
			}
			const current = view.sourceMains.get(c.id);
			if (!current) continue;
			const next = kbSourceMain(c, cfg, meta, owners[c.id], node, hasArchive, lastBySource.get(c.id));
			if (next.outerHTML !== current.outerHTML) {
				current.replaceWith(next);
				view.sourceMains.set(c.id, next);
			}
		}
		for (const c of agentSources) {
			const toggle = view.agentToggles.get(c.id);
			if (toggle) {
				toggle.checked = Boolean(c.enabled);
				toggle.disabled = !hasArchive;
			}
			const current = view.agentMains.get(c.id);
			if (!current) continue;
			const next = kbAgentMain(c, hasArchive, lastBySource.get(c.id));
			if (next.outerHTML !== current.outerHTML) {
				current.replaceWith(next);
				view.agentMains.set(c.id, next);
			}
		}
	} catch {
		// Keep current content; the next poll retries.
	} finally {
		knowledgeRefreshBusy = false;
	}
	return true;
}

export const knowledgeTab = {
	label: "知识库",
	title: "归档与内容来源",
	icon: "book",
	render: renderKnowledge,
	live: true,
	pollEvery: 30000,
	poll(ctx) {
		return refreshKnowledge(ctx);
	},
	refresh(ctx) {
		return refreshKnowledge(ctx);
	},
};
