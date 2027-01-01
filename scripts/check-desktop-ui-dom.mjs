// Boots the no-bundler panel in a DOM (happy-dom) with a stubbed Tauri bridge and renders every
// tab. This catches the class of regressions the static guard cannot see: TDZ/initialization
// order (the blank panel), broken module wiring, and renderers that throw on ordinary data.
// Each tab runs in its own process so module state and timers never leak between routes.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Window } from "happy-dom";

const UI = join(process.cwd(), "packages", "desktop", "ui");
const TABS = [
	"overview",
	"chat",
	"inbox",
	"history",
	"activity",
	"schedule",
	"collector",
	"knowledge",
	"runs",
	"evolution",
	"memory",
	"maintenance",
	"settings",
];
const WORKBENCH = new Set(["inbox", "activity", "schedule", "collector", "knowledge"]);
const TOP_TABS = ["overview", "chat", "workbench"];
/** Per-process mutable state so the chat tab test can simulate a background message arriving. */
const fixtureState = {
	chatQuestion: false,
	chatUnread: false,
	chatTasks: false,
	chatReadCalls: 0,
	chatSent: [],
	chatSendGate: null,
	chatQueue: [],
	chatUploads: [],
	chatAttachSent: [],
	chatFeedback: [],
	chatAroundCalls: [],
	chatIncoming: [],
	scheduleLatestRunId: 9,
	scheduleLatestRunStatus: "failed",
	scheduleLatestRunAt: "2026-12-30T09:00:00+08:00",
	scheduleLatestError: "exit 1",
	chatFeedbackFailed: false,
	chatFeedbackRetried: [],
	evolutionRestored: [],
	archivesRestored: [],
	closePanelCalls: 0,
	momentLikes: 0,
	memoryForgotten: [],
	rulesRemoved: [],
	verifyDecisions: [],
	settingsSet: [],
	scheduleShows: 0,
	scheduleRunCalls: [],
	supportRunning: process.env.TON_DOM_MCP_STOPPED !== "1",
};

function chatFixtureMessages() {
	return [
		{ id: "c1", at: "2026-12-18T02:00:00.000Z", author: "user", text: "在吗" },
		{
			id: "c2",
			at: "2026-12-18T02:00:01.000Z",
			author: "shui",
			text: "在呢，怎么了？\n\n## 检查结果\n\n**正常**，看 `CPU`\n\n| 项 | 值 |\n|---|---|\n| 负载 | 0.24 |\n\n- 第一项\n- 第二项",
			feedback: fixtureState.chatFeedbackFailed
				? { status: "failed", error: "模型超时" }
				: { status: "done", summary: "调整了自我" },
		},
		{
			id: "c2b",
			at: "2026-12-18T02:00:30.000Z",
			author: "shui",
			text: "修复构建已经处理完了。",
			kind: "item_result",
			ref_item_id: "itm_q0",
			ref_title: "修复构建",
			result_status: "done",
			...(fixtureState.chatTasks ? { task_id: "ct1" } : {}),
		},
		{
			id: "c2c",
			at: "2026-12-18T02:00:40.000Z",
			author: "shui",
			text: "重启服务前要确认窗口时间吗？",
			kind: "question",
			ref_item_id: "itm_q2",
			ref_title: "重启服务",
			resolved_at: "2026-12-18T02:00:50.000Z",
			resolution: "approved",
		},
		...(fixtureState.chatQuestion
			? [
					{
						id: "c4",
						at: "2026-12-18T02:02:00.000Z",
						author: "shui",
						text: "要批准重启服务吗？\n\n回复「同意」开始执行，回复「拒绝」放弃。",
						kind: "question",
						ref_item_id: "itm_q1",
						ref_title: "修复构建",
						approval: true,
					},
				]
			: []),
		...fixtureState.chatIncoming,
	];
}

function fixture(command, payload) {
	if (command === "ton") {
		const args = payload?.args ?? [];
		switch (args[0]) {
			case "settings":
				if (args[1] === "set") {
					fixtureState.settingsSet.push(...args.slice(2));
					return { schema: 1, ok: true };
				}
				return { schema: 1, settings: { fullAuto: true } };
			case "status":
				return {
					enabled: true,
					full_auto: true,
					paused_until: null,
					machine: "DESKTOP-TEST",
					maintenance_health: {
						schema: 1,
						ok: false,
						issues: [
							{
								key: "self_review",
								label: "自评",
								failures: 2,
								last_success_at: "2026-12-25T10:00:00.000Z",
								error: "模型超时",
							},
						],
					},
					counts: { pending: 1 },
					health: {},
					quiet_hours: { start: "22:00", end: "08:00" },
					last_run: null,
					notified_today: 0,
					daily_cap: 0,
				};
			case "verify-decision": {
			const args = payload?.args ?? [];
			fixtureState.verifyDecisions.push(`${String(args[1] ?? "")}:${String(args[3] ?? "")}`);
			return { schema: 1, ok: true, message: "已处理" };
		}
		case "inbox":
				return {
					items: [
						{
							id: "itm_verify",
							server: "ton-memory",
							stream: "tasks",
							source_label: "承诺",
							origin: "",
							notify_by: "",
							ref: "",
							notify_kind: "notice",
							flow_title: "",
							ref_needs_approval: false,
							ref_needs_answer: false,
							primary: "act",
							simple: false,
							urgency: "P1",
							state: "reported",
							title: "节前巡检验收",
							why: "验收未通过：缺少 P0-5 磁盘复核",
							context: "巡检",
							suggested: "open",
							actions: ["now"],
							anchor_label: "查看状态",
							observed_at: "2026-12-31T10:00:00.000Z",
							first_seen_at: "2026-12-31T10:00:00.000Z",
							reported_at: "2026-12-31T10:00:00.000Z",
							notified_at: null,
							snooze_until: null,
							muted_until: null,
							closed_at: null,
							close_reason: null,
							excerpt: "",
							source_path: "",
							resolvable: false,
							auto_agent: false,
							needs_approval: false,
							needs_answer: true,
							verification_failed: true,
							verification_checks: [
								{ item: "P0-1 230 掉卡", status: "passed" },
								{ item: "P0-5 106 磁盘复核", status: "failed", reason: "未处理" },
							],
						},
						{
							id: "itm_dup",
							server: "ton-memory",
							stream: "tasks",
							source_label: "承诺",
							origin: "",
							notify_by: "",
							ref: "",
							notify_kind: "notice",
							flow_title: "",
							ref_needs_approval: false,
							ref_needs_answer: false,
							primary: "act",
							simple: false,
							urgency: "P2",
							state: "reported",
							title: "叶丽反馈安装目录未更改",
							why: "需要确认",
							context: "邮件",
							suggested: "open",
							actions: ["now"],
							anchor_label: "查看状态",
							observed_at: "2026-12-31T09:00:00.000Z",
							first_seen_at: "2026-12-31T09:00:00.000Z",
							reported_at: "2026-12-31T09:00:00.000Z",
							notified_at: null,
							snooze_until: null,
							muted_until: null,
							closed_at: null,
							close_reason: null,
							excerpt: "",
							source_path: "",
							resolvable: false,
							auto_agent: false,
							needs_approval: false,
							needs_answer: false,
							duplicate_count: 3,
							duplicate_latest: "第二封重复邮件",
						},
					],
				};
			case "runs":
				return { runs: [], empty: null };
			case "activity":
				return {
					entries: [],
					settings: { auto_handle: true, full_auto: true, coding_agent_label: "Claude Code" },
					summary_24h: { agent: { total: 2, attempts: 2, ok: 2, failed: 0 }, draft: { total: 0, failed: 0, skipped: 0, attempts: 0 } },
					last_run: null,
				};
			case "chat": {
				if (args[1] === "read") {
					fixtureState.chatReadCalls += 1;
					fixtureState.chatUnread = false;
					return { schema: 1, ok: true, count: 0, read_id: fixtureState.chatQuestion ? "c4" : "c2" };
				}
				if (args[1] === "unread") return { schema: 1, count: 0, unread: false };
				if (args[1] === "enqueue") {
					const textAt = args.indexOf("--text");
					const text = textAt >= 0 ? String(args[textAt + 1] ?? "") : "";
					const item = {
						id: `cq-${fixtureState.chatQueue.length + 1}`,
						at: "2026-12-18T02:01:00.000Z",
						text,
					};
					fixtureState.chatQueue.push(item);
					return { schema: 1, ok: true, item, queue: fixtureState.chatQueue };
				}
				if (args[1] === "queue-edit") {
					const id = String(args[args.indexOf("--id") + 1] ?? "");
					const text = String(args[args.indexOf("--text") + 1] ?? "");
					const item = fixtureState.chatQueue.find((entry) => entry.id === id);
					if (item) item.text = text;
					return { schema: 1, ok: Boolean(item), queue: fixtureState.chatQueue };
				}
				if (args[1] === "queue-remove") {
					const id = String(args[args.indexOf("--id") + 1] ?? "");
					const before = fixtureState.chatQueue.length;
					fixtureState.chatQueue = fixtureState.chatQueue.filter((entry) => entry.id !== id);
					return { schema: 1, ok: fixtureState.chatQueue.length !== before, queue: fixtureState.chatQueue };
				}
				if (args[1] === "queue-clear") {
					fixtureState.chatQueue = [];
					return { schema: 1, ok: true, cleared: 0, queue: fixtureState.chatQueue };
				}
				if (args[1] === "queue-kick") return { schema: 1, ok: true };
				if (args[1] === "feedback") {
					const id = String(args[args.indexOf("--id") + 1] ?? "");
					const reason = String(args[args.indexOf("--text") + 1] ?? "");
					fixtureState.chatFeedback.push({ id, reason });
					return { schema: 1, ok: true };
				}
				if (args[1] === "feedback-retry") {
					const id = String(args[args.indexOf("--id") + 1] ?? "");
					fixtureState.chatFeedbackRetried.push(id);
					return { schema: 1, ok: true };
				}
				if (args[1] === "upload") {
					const name = String(args[args.indexOf("--name") + 1] ?? "file");
					const mime = String(args[args.indexOf("--mime") + 1] ?? "");
					fixtureState.chatUploads.push({ name, mime, base64: String(payload?.stdin ?? "") });
					const id = `att-${fixtureState.chatUploads.length.toString(16).padStart(16, "0")}`;
					return {
						schema: 1,
						ok: true,
						attachment: {
							id,
							name,
							mime: mime || "application/octet-stream",
							size: 4,
							kind: mime.startsWith("image/") ? "image" : "file",
						},
					};
				}
				if (args[1] === "send") {
					const textAt = args.indexOf("--text");
					const text = textAt >= 0 ? String(args[textAt + 1] ?? "") : "";
					fixtureState.chatSent.push(text);
					const attachIds = [];
					args.forEach((arg, index) => {
						if (arg === "--attach") attachIds.push(String(args[index + 1] ?? ""));
					});
					if (attachIds.length > 0) fixtureState.chatAttachSent.push(attachIds);
					const response = {
						schema: 1,
						ok: true,
						user: {
							id: "c3",
							at: "2026-12-18T02:01:00.000Z",
							author: "user",
							text,
							...(attachIds.length > 0
								? {
										attachments: attachIds.map((id) => ({
											id,
											name: "截图.png",
											mime: "image/png",
											size: 4,
											kind: "image",
										})),
									}
								: {}),
						},
						reply: { id: "c4", at: "2026-12-18T02:01:01.000Z", author: "shui", text: "好，我去看看。" },
					};
					const gate = fixtureState.chatSendGate;
					return gate ? gate.then(() => response) : response;
				}
				if (args[1] === "search") {
					const query = String(args[args.indexOf("--query") + 1] ?? "").trim();
					const needle = query.toLowerCase();
					const all =
						process.env.TON_DOM_CHAT_EMPTY === "1"
							? []
							: [
									{ id: "c0", at: "2026-12-17T09:00:00.000Z", author: "user", text: "上次聊过部署脚本" },
									...chatFixtureMessages(),
								];
					const messages = needle
						? all.filter(
								(message) =>
									message.text.toLowerCase().includes(needle) ||
									String(message.ref_title ?? "").toLowerCase().includes(needle),
							)
						: [];
					return { schema: 1, query, messages, total: messages.length };
				}
				if (process.env.TON_DOM_CHAT_EMPTY === "1") {
					return {
						schema: 1,
						messages: [],
						tasks: [],
						queue: fixtureState.chatQueue,
						pending: false,
						unread_count: 0,
						total: 0,
						has_more: false,
					};
				}
				const base = chatFixtureMessages();
				const before = args.includes("--before") ? args[args.indexOf("--before") + 1] : undefined;
				const around = args.includes("--around") ? args[args.indexOf("--around") + 1] : undefined;
				if (around) {
					fixtureState.chatAroundCalls.push(around);
					const all = [
						{ id: "c0", at: "2026-12-17T09:00:00.000Z", author: "user", text: "上次聊过部署脚本" },
						...base,
					];
					const index = all.findIndex((message) => message.id === around);
					const messages = index >= 0 ? all.slice(Math.max(0, index - 2), index + 3) : [];
					return {
						schema: 1,
						messages,
						tasks: [],
						queue: [],
						pending: false,
						unread_count: 0,
						total: all.length,
						has_more: index > 0,
					};
				}
				if (before) {
					return {
						schema: 1,
						messages:
							before === "c1"
								? [{ id: "c0", at: "2026-12-17T09:00:00.000Z", author: "user", text: "上次聊过部署脚本" }]
								: [],
						tasks: [],
						pending: false,
						unread_count: 0,
						total: base.length + 1,
						has_more: false,
					};
				}
				return {
					schema: 1,
					messages: base,
					queue: fixtureState.chatQueue,
					tasks: fixtureState.chatTasks
						? [
								{
									id: "ct1",
									at: "2026-12-18T02:00:20.000Z",
									kind: "work",
									status: "running",
									executor: "work",
									user_text: "修复构建",
								},
							]
						: [],
					pending: fixtureState.chatTasks,
					unread_count: fixtureState.chatUnread ? 1 : 0,
					total: base.length + 1,
					has_more: true,
				};
			}
			case "identity":
				return {
					schema: 1,
					core: {
						text: "- 性别：女\n- 年龄：18 岁（成年人）\n- 2026 年加入 ton，为用户工作\n- 岗位：特助",
					},
					text: [
						"# Shui",
						"",
						"## 我是谁",
						"我是 Shui，测试用户的私人特助。",
						"",
						"## 基本资料",
						"- 性别：女",
					].join("\n"),
				};
			case "self":
				if (args[1] === "evolution") {
					return {
						schema: 1,
						goals: ["持续成长"],
						reflections: [{ at: "2026-12-27T10:00:00.000Z", text: "先查再答" }],
						snapshots: { counts: { self: 1, memory: 2 } },
						change_effects: [
							{
								check: { id: "chg1", at: "2026-12-28T10:00:00.000Z" },
								fields: [{ field: "intro", label: "自我介绍" }],
								compared: true,
								verdict: "worse",
								worse: true,
								better: false,
								summary: "用户纠正 0.0→1.0 次/天；验收未通过 0%→50%",
								history: [
									{ at: "2026-12-27T10:00:00.000Z", verdict: "same", summary: "持平" },
									{ at: "2026-12-28T10:00:00.000Z", verdict: "worse", summary: "变差" },
								],
								can_revert: true,
							},
						],
						weekly_summary: "最近 7 天：后台维护 2 次（成功 2，失败 0）",
					};
				}
				if (args[1] === "restore-change") {
					const id = String(args[args.indexOf("--id") + 1] ?? "");
					fixtureState.evolutionRestored.push(id);
					return { schema: 1, ok: true, id };
				}
				if (args[1] === "archive") {
					return {
						schema: 1,
						categories: [
							{
								kind: "notes",
								label: "私人笔记",
								total: 1,
								restorable: true,
								items: [
									{
										id: "note-old",
										at: "2026-12-27T10:00:00.000Z",
										label: "thought",
										text: "归档的旧笔记",
										restorable: true,
									},
								],
							},
						],
					};
				}
				if (args[1] === "archive-restore") {
					const kind = String(args[2] ?? "");
					const id = args.includes("--all") ? "all" : String(args.find((arg) => !arg.startsWith("-") && arg !== kind && arg !== "self" && arg !== "archive-restore") ?? "");
					fixtureState.archivesRestored.push(`${kind}:${id}`);
					return { schema: 1, ok: true, kind, restored: 1 };
				}
				if (args[1] === "rules") {
					if (args[2] === "remove") {
						fixtureState.rulesRemoved.push(`${args[3]}:${args[4]}`);
						return { schema: 1, ok: true, kind: args[3], id: args[4] };
					}
					return {
						schema: 1,
						approval: [
							{ id: "rule_1", label: "同事请求：查看公开数据", createdAt: "2026-12-28T10:00:00.000Z" },
						],
						ignore: [
							{ id: "sup_1", label: "微信群 12345 的消息默认忽略", createdAt: "2026-12-27T10:00:00.000Z" },
						],
						experience: [
							{ id: "exp_1", label: "部署前先看构建日志", createdAt: "2026-12-26T10:00:00.000Z" },
						],
					};
				}
				if (args[1] === "digest") {
					const restored = fixtureState.evolutionRestored.includes("chg1");
					return {
						schema: 1,
						summary: restored
							? "这周（12-24 ~ 12-31）：记下 1 条长期记忆。"
							: "这周（12-24 ~ 12-31）：记下 1 条长期记忆；新增 1 条自动放行规则。",
						rollback: restored
							? []
							: [
									{
										id: "chg1",
										at: "2026-12-28T10:00:00.000Z",
										summary: "自我介绍改变",
										fields: ["自我介绍"],
									},
								],
					};
				}
				if (args[1] === "memory") {
					if (args[2] === "forget") {
						const id = String(args[args.indexOf("--id") + 1] ?? "");
						fixtureState.memoryForgotten.push(id);
						return { schema: 1, ok: true };
					}
					return {
						schema: 1,
						entries: [
							{ id: "mem_1", at: "2026-12-27T10:00:00.000Z", kind: "preference", text: "喜欢简短回复" },
							{ id: "mem_2", at: "2026-12-26T10:00:00.000Z", kind: "followup", text: "周五前跟进发布" },
						],
					};
				}
				if (args[1] === "log") {
					return {
						schema: 1,
						entries: [
							{
								at: "2026-12-27T10:00:00.000Z",
								task: "mood",
								ok: true,
								tools: [{ name: "shui_save_mood", ok: true }],
								reply: "心情更新完成",
							},
						],
					};
				}
				return {
					self: {
						mood: "平静",
						narrative: "",
						intro: "喜欢读书喝茶，做事开朗细致。说话以中文为主，先结论后原因。",
						hobbies: ["读书", "喝茶"],
						traits: ["开朗", "细致", "直率"],
						voice: ["中文为主"],
					},
				};
			case "web":
				if (args[1] === "show") {
					return {
						schema: 1,
						enabled: true,
						running: fixtureState.webRunning === true,
						pid: fixtureState.webRunning ? 2234 : null,
						https_urls: ["https://192.168.2.44:8788"],
						bootstrap_urls: ["http://192.168.2.44:8780"],
						devices: [],
						pairing: { active: false },
					};
				}
				if (args[1] === "pair") {
					return {
						schema: 1,
						ok: true,
						code: "ABCD-2345",
						expiresAt: "2026-12-25T10:00:00.000Z",
						https_urls: ["https://192.168.2.44:8788"],
						bootstrap_urls: ["http://192.168.2.44:8780"],
					};
				}
				return { schema: 1, ok: true };
			case "support-mcp":
				if (args[1] === "show") {
					return {
						schema: 1,
						enabled: true,
						host: "0.0.0.0",
						port: 8787,
						endpoint: "http://127.0.0.1:8787/mcp",
						running: fixtureState.supportRunning,
						pid: fixtureState.supportRunning ? 1234 : null,
						colleagues: [
							{
								id: "c-a",
								name: "甲",
								note: "",
								enabled: true,
								tokenPrefix: "shui_a",
								callsToday: 2,
								dailyCalls: 0,
								lastUsedAt: "2026-12-25T03:00:00.000Z",
								hasToken: true,
							},
							{
								id: "c-b",
								name: "乙",
								note: "",
								enabled: true,
								tokenPrefix: "shui_b",
								callsToday: 0,
								dailyCalls: 0,
								lastUsedAt: null,
								hasToken: true,
							},
						],
					};
				}
				if (args[1] === "traces") {
					return {
						schema: 1,
						total: 2,
						entries: [
							{
								id: "request:req-1",
								kind: "request",
								at: "2026-12-25T03:00:00.000Z",
								colleagueId: "c-a",
								colleagueName: "甲",
								title: "看磁盘",
								body: "请查看磁盘",
								requestId: "req-1",
								itemId: "itm-1",
								status: "done",
								result: "磁盘正常",
							},
							{
								id: "ask:c-b:0",
								kind: "ask",
								at: "2026-12-25T02:00:00.000Z",
								colleagueId: "c-b",
								colleagueName: "乙",
								body: "怎么部署",
								reply: "按文档部署",
							},
						],
					};
				}
				return { schema: 1, ok: true };
			case "moment":
				if (args[1] === "like") {
					fixtureState.momentLikes += 1;
					return { schema: 1, ok: true, id: args[args.indexOf("--id") + 1] ?? "m-current", likes: fixtureState.momentLikes };
				}
				if (args[1] === "image") {
					return {
						schema: 1,
						id: "m-current",
						image: "data:image/jpeg;base64,iVBORw0KGgo=",
						source: "thumb",
					};
				}
				if (args[1] === "show" && process.env.TON_DOM_MOMENT === "1") {
					return {
						state: {
							id: "m-current",
							updated_at: "2026-12-16T02:42:37.365Z",
							activity: "在阳台发呆",
							mood: "放空中",
							narrative: "忙里偷闲，我在阳台吹风发呆。",
							scene: "balcony",
						},
						image: "data:image/png;base64,iVBORw0KGgo=",
						likes: 0,
						replies: [
							{ id: "r1", at: "2026-12-16T03:00:00.000Z", author: "user", text: "测试留言" },
							{ id: "r2", at: "2026-12-16T03:01:00.000Z", author: "shui", text: "收到啦" },
						],
						pending: false,
					};
				}
				if (args[1] === "history" && process.env.TON_DOM_MOMENT === "1") {
					const excludeCurrent = args.includes("--exclude-current");
					const items = [
						{
							id: "m-current",
							at: "2026-12-16T02:42:37.365Z",
							duty: "on",
							activity: "在阳台发呆",
							mood: "放空中",
							narrative: "忙里偷闲，我在阳台吹风发呆。",
							scene: "balcony",
							is_current: true,
							image: "data:image/jpeg;base64,iVBORw0KGgo=",
							likes: 0,
							replies: [
								{ id: "r1", at: "2026-12-16T03:00:00.000Z", author: "user", text: "测试留言" },
								{ id: "r2", at: "2026-12-16T03:01:00.000Z", author: "shui", text: "收到啦" },
							],
							pending: false,
						},
						{
							id: "m-old",
							at: "2026-12-15T05:37:21.935Z",
							duty: "on",
							activity: "整理上午的记录",
							mood: "安静",
							narrative: "上午把记录整理完了，泡了一杯茶。",
							scene: "desk",
							is_current: false,
							image: "data:image/jpeg;base64,iVBORw0KGgo=",
							likes: 0,
							replies: [],
							pending: true,
						},
					].filter((item) => !excludeCurrent || !item.is_current);
					return {
						schema: 1,
						total: items.length,
						limit: 20,
						offset: 0,
						has_more: false,
						items,
					};
				}
				return { state: null, image: null, pending: false };
			case "usage":
				return {
					totals: { calls: 0, input: 0, output: 0, cacheRead: 0, totalTokens: 0, cost: 0 },
					daily: [],
					models: [],
					limits: [],
					today: { models: [], totals: { cost: 0 } },
				};
			default:
				return {};
		}
	}
	switch (command) {
		case "runtime_info":
			return { desktopVersion: "0.0.0", cliVersion: "0.0.0", cliMtimeMs: 0, desktopMtimeMs: 0 };
		case "memory_status":
			return { mode: "git", root: "/tmp/archive" };
		case "knowledge": {
			const args = payload?.args ?? [];
			if (args[0] === "state") {
				return {
					status: { roots: [], totalDocs: 0, mode: "fts", embedding: null },
					archive: { root: "/tmp/archive" },
					node: "test-node",
					collectors: [],
					collectorsConfig: {},
					collectorsMeta: {},
					sourceOwners: {},
					agentSources: [
						{
							id: "claude-code",
							label: "Claude Code",
							status: "ready",
							statusLabel: "可同步",
							hint: "点同步更新长期记忆与会话摘要",
							enabled: true,
							mounted: true,
							docs: 3,
							home: "~/.claude",
						},
						{
							id: "codex",
							label: "Codex",
							status: "ready",
							statusLabel: "可同步",
							hint: "点同步更新长期记忆与会话摘要",
							enabled: false,
							mounted: true,
							docs: 0,
							home: "~/.codex",
						},
					],
					defaults: { embedding: {} },
				};
			}
			return {};
		}
		case "collector":
			return {
				pid: 1,
				runs: 0,
				lastRunAt: null,
				lastOk: true,
				lastSources: [],
				disk: null,
				config: {},
				ingestLatency: {
					targetMs: 300000,
					windowHours: 168,
					samples: 4,
					p50Ms: 12000,
					p95Ms: 45000,
					maxMs: 60000,
					meetsTarget: true,
					latest: null,
					bySource: {},
				},
			};
		case "schedule": {
			const args = payload?.args ?? [];
			if (args[0] === "run") {
				fixtureState.scheduleRunCalls.push(String(args[1] ?? ""));
				return { ok: true };
			}
			if (args[0] === "list") {
				return {
					jobs: [
						{
							id: "job_1",
							name: "巡检任务",
							kind: "prompt",
							cron: "0 9 * * *",
							summary: "每天 09:00",
							prompt: "巡检",
							cwd: "~",
							enabled: true,
							next_run_at: "2026-12-31T09:00:00+08:00",
							last_run_at: fixtureState.scheduleLatestRunAt,
							last_status: fixtureState.scheduleLatestRunStatus,
							last_run_id: fixtureState.scheduleLatestRunId,
							last_run_status: fixtureState.scheduleLatestRunStatus,
							last_duration_ms: 125000,
							last_error: fixtureState.scheduleLatestError,
						},
					],
				};
			}
			if (args[0] === "status") return { jobs: 1, enabled: 1, running: 0, callsLastHour: 0, callCap: 20 };
			if (args[0] === "show") {
				fixtureState.scheduleShows += 1;
				const runs = [
					{
						id: 9,
						status: "failed",
						started_at: "2026-12-30T09:00:00+08:00",
						duration_ms: 125000,
						error: "exit 1",
						output_tail: "巡检输出尾部",
					},
				];
				if (fixtureState.scheduleShows > 1) {
					runs.unshift({
						id: 10,
						status: "failed",
						started_at: "2026-12-31T09:00:00+08:00",
						duration_ms: 8000,
						error: "exit 2",
						output_tail: "最新失败输出",
					});
				}
				return { runs };
			}
			return {};
		}
		case "chat_unread":
			return { count: fixtureState.chatUnread ? 1 : 0, unread: fixtureState.chatUnread };
		case "inbox_unread":
			return { count: 0, unread: false };
		case "assistant_state":
			return { running: false };
		case "daemon_state":
			return { running: false, enabled: false };
		case "close_panel":
			fixtureState.closePanelCalls += 1;
			return {};
		default:
			return {};
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function bootPage(htmlFile, url, invokeImpl) {
	const html = readFileSync(join(UI, htmlFile), "utf8");
	const entry = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/)?.[1];
	if (!entry) throw new Error(`${htmlFile} has no module entry`);
	const body = html.match(/<body>([\s\S]*)<\/body>/)?.[1];
	if (!body) throw new Error(`${htmlFile} has no body`);

	const window = new Window({ url });
	window.document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/g, "");
	window.__TAURI__ = {
		core: { invoke: async (command, payload) => invokeImpl(command, payload) },
		event: { listen: async () => () => {} },
	};

	const intervals = new Map();
	const nativeSetInterval = globalThis.setInterval;
	const nativeClearInterval = globalThis.clearInterval;
	globalThis.setInterval = (fn, ms) => {
		const id = nativeSetInterval(fn, ms);
		intervals.set(id, fn);
		return id;
	};
	globalThis.clearInterval = (id) => {
		intervals.delete(id);
		nativeClearInterval(id);
	};

	const expose = (key, value) => {
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	};
	expose("window", window);
	expose("document", window.document);
	expose("location", window.location);
	expose("localStorage", window.localStorage);
	expose("sessionStorage", window.sessionStorage);
	expose("navigator", window.navigator);
	expose("getComputedStyle", window.getComputedStyle.bind(window));
	for (const key of [
		"HTMLElement",
		"HTMLInputElement",
		"HTMLTextAreaElement",
		"HTMLButtonElement",
		"HTMLSelectElement",
		"Node",
		"NodeFilter",
		"Element",
		"Event",
		"CustomEvent",
		"MouseEvent",
		"KeyboardEvent",
		"PointerEvent",
		"FocusEvent",
		"DocumentFragment",
		"Image",
		"DOMParser",
		"FormData",
		"File",
		"FileReader",
		"MutationObserver",
		"ResizeObserver",
		"IntersectionObserver",
		"requestAnimationFrame",
		"cancelAnimationFrame",
	]) {
		const value = window[key];
		if (value !== undefined) expose(key, value);
	}

	if (process.env.TON_DOM_SCHEDULE_UNSEEN === "1") {
		window.localStorage.setItem("ton-schedule-unseen", JSON.stringify({ job_1: [9] }));
	}
	try {
		const module = await import(
			`${pathToFileURL(join(UI, entry)).href}?dom-smoke=${htmlFile}-${encodeURIComponent(url)}`
		);
		return { window, module, intervals };
	} catch (error) {
		for (const id of intervals.keys()) nativeClearInterval(id);
		throw error;
	}
}

async function boot(tab) {
	const focus = process.env.TON_DOM_FOCUS ? `?focus=${encodeURIComponent(process.env.TON_DOM_FOCUS)}` : "";
	return bootPage("panel.html", `http://localhost/panel.html${focus}#${tab}`, fixture);
}

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

function contentState(window) {
	const content = window.document.getElementById("content");
	assert(content, "#content is missing");
	return {
		content,
		text: content.textContent ?? "",
		children: content.children.length,
		loading: Boolean(content.querySelector(".loading")),
		error: (content.textContent ?? "").includes("读取失败"),
	};
}

function tabIsActive(window, tab) {
	if (tab === "settings") return window.document.getElementById("settings")?.classList.contains("active") === true;
	const active = window.document.querySelector('#tabs button.active')?.getAttribute("data-tab");
	if (WORKBENCH.has(tab)) {
		return (
			active === "workbench" &&
			Boolean(window.document.querySelector(`.wb-tab.active[data-tab="${tab}"]`))
		);
	}
	if (["history", "runs", "evolution", "memory", "maintenance"].includes(tab)) {
		return active === "overview" && Boolean(window.document.querySelector(".subnav"));
	}
	return active === tab;
}

async function waitForRender(window, tab) {
	const deadline = Date.now() + 3000;
	for (;;) {
		const state = contentState(window);
		if (!state.loading && state.children > 0 && tabIsActive(window, tab)) return state;
		if (Date.now() > deadline) return state;
		await sleep(10);
	}
}

async function runTab(tab) {
	const { window, module, intervals } = await boot(tab);
	if (process.env.TON_DOM_FOCUS) {
		if (process.env.TON_DOM_FOCUS_MISSING === "1") {
			const missingDeadline = Date.now() + 2000;
			while (Date.now() < missingDeadline && !window.document.getElementById("toast")?.textContent?.includes("未找到")) {
				await sleep(10);
			}
			assert(
				window.document.getElementById("toast")?.textContent?.includes("未找到这条事项"),
				"panel: missing focus target should show a clear notice",
			);
		} else {
			const focusDeadline = Date.now() + 2000;
			while (Date.now() < focusDeadline && !window.document.querySelector(".focus-flash")) await sleep(10);
			const focused = window.document.querySelector(`.focus-flash[data-item-id="${process.env.TON_DOM_FOCUS}"]`);
			assert(focused, "panel: focus request should locate and highlight the target card");
			const traceDeadline = Date.now() + 2000;
			while (Date.now() < traceDeadline && !focused.querySelector(".trace")) await sleep(10);
			assert(focused.querySelector(".trace"), "panel: focus request should expand the work trace");
		}
	}
	const visible = Object.entries(module.TABS ?? {}).filter(([, meta]) => !meta.hidden);
	assert(
		module.TABS.collector?.pollEvery === 30000 && module.TABS.knowledge?.pollEvery === 30000,
		"collector/knowledge should poll every 30s",
	);
	const navButtons = [...window.document.querySelectorAll("#tabs button")];
	assert(
		navButtons.length === TOP_TABS.length,
		`${tab}: expected ${TOP_TABS.length} top tab buttons, found ${navButtons.length}`,
	);
	assert(
		navButtons.map((button) => button.dataset.tab).join(",") === TOP_TABS.join(","),
		`${tab}: top tabs should be ${TOP_TABS.join(",")}`,
	);
	for (const button of navButtons) {
		assert(button.querySelector("svg"), `${tab}: tab "${button.dataset.tab}" has no icon`);
	}
	for (const id of ["tick", "pause", "lang", "settings"]) {
		assert(window.document.getElementById(id)?.querySelector("svg"), `${tab}: #${id} has no icon`);
	}

	const state = await waitForRender(window, tab);
	assert(state.children > 0, `${tab}: rendered an empty page`);
	assert(!state.error, `${tab}: renderer fell back to 读取失败`);
	if (WORKBENCH.has(tab)) {
		assert(window.document.querySelectorAll(".wb-tab").length === 5, "workbench: expected five secondary tabs");
		assert(
			window.document.querySelector(`.wb-tab.active[data-tab="${tab}"]`),
			`workbench: secondary tab ${tab} should be active`,
		);
		assert(window.document.querySelector(".wb-tab .wb-unread-dot"), "workbench: inbox unread dot missing");
	}
	if (tab === "settings") {
		assert(window.document.getElementById("settings")?.classList.contains("active"), "settings: icon should be active");
		const badge = window.document.querySelector(".assistant-badge");
		assert(badge, "settings: assistant badge missing");
		assert(!window.document.querySelector(".assistant-identity textarea"), "settings: identity textarea should be gone");
		assert(!window.document.querySelector(".assistant-core"), "settings: fixed starting facts should be hidden");
		assert(
			!window.document.body.textContent.includes("开机自启") && !window.document.body.textContent.includes("待办复查"),
			"settings: removed options should not be shown",
		);
		assert(
			!window.document.body.textContent.includes("常规操作直接执行"),
			"settings: Full Auto hint should be removed",
		);
		assert(
			!window.document.querySelector(".assistant-card .assistant-mcp"),
			"settings: token list should be in a floating dialog, not embedded in the card",
		);
		const assistantFieldLabels = [...window.document.querySelectorAll(".assistant-settings-grid .field-label")].map(
			(node) => node.textContent,
		);
		assert(
			assistantFieldLabels.join(",") ===
				"上班,MCP,手机,全自主,翠花",
			`settings: unexpected assistant field order: ${assistantFieldLabels.join(",")}`,
		);
		assert(window.document.querySelector(".model-limit-row"), "settings: daily cost limit should sit in the model card");
		assert(
			window.document.querySelector(".integration-card")?.textContent?.includes("接入与调试"),
			"settings: integration card missing",
		);
		assert(
			window.document.querySelector(".integration-summary")?.textContent?.includes("数据源") &&
				window.document.querySelector(".integration-summary")?.textContent?.includes("MCP"),
			"settings: integration summary missing",
		);
		assert(
			!window.document.querySelector(".mcp-technical")?.hasAttribute("open"),
			"settings: MCP technical details should be folded by default",
		);
		const workAgentFieldLabel = [...window.document.querySelectorAll(".assistant-settings-grid .field-label")].find(
			(node) => node.textContent === "翠花",
		);
		const workAgentEditButton = workAgentFieldLabel?.querySelector(".assistant-name-edit");
		assert(workAgentEditButton, "settings: work agent name edit button missing");
		workAgentEditButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		const workAgentInput = workAgentFieldLabel?.querySelector(".assistant-name-input");
		assert(workAgentInput, "settings: clicking work agent edit button should open name input");
		workAgentInput.value = "小翠";
		workAgentInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await sleep(20);
		assert(
			fixtureState.settingsSet.includes("workAgentName=小翠"),
			"settings: renaming work agent should save workAgentName",
		);
		assert(
			workAgentFieldLabel?.querySelector(".assistant-name")?.textContent === "小翠",
			"settings: work agent label should update after rename",
		);
		const fullAutoField = [...window.document.querySelectorAll(".assistant-settings-grid .field")].find(
			(node) => node.querySelector(".field-label")?.textContent === "全自主",
		);
		const fullAutoBox = fullAutoField?.querySelector('input[type="checkbox"]');
		assert(fullAutoBox, "settings: 全自主 switch missing");
		fullAutoBox.checked = true;
		fullAutoBox.dispatchEvent(new window.Event("change", { bubbles: true }));
		await sleep(20);
		assert(
			fixtureState.settingsSet.includes("fullAuto=true"),
			"settings: toggling 全自主 should save fullAuto=true",
		);
		const mcpControl = window.document.querySelector(".assistant-mcp-control");
		assert(
			mcpControl?.firstElementChild?.getAttribute("aria-label") === "管理 MCP token",
			"settings: MCP manager icon should sit before the MCP switch",
		);
		const mcpManagerButton = window.document.querySelector('button[aria-label="管理 MCP token"]');
		assert(mcpManagerButton, "settings: MCP manager icon button missing");
		mcpManagerButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		const mcpManager = window.document.querySelector(".support-mcp-manager");
		assert(mcpManager, "settings: clicking the MCP icon should open the token manager dialog");
		assert(!mcpManager.textContent?.includes("写操作先转审批"), "settings: approval hint text should be removed");
		assert(
			mcpManager.closest(".support-dialog")?.querySelector(".support-dialog-head .assistant-mcp-meta code")?.textContent ===
				"http://127.0.0.1:8787/mcp",
			"settings: MCP status and endpoint should sit in the dialog title row",
		);
		const addTokenButton = mcpManager.querySelector('button[aria-label="添加 access token"]');
		assert(addTokenButton, "settings: add access token icon button missing");
		assert(!addTokenButton.textContent?.trim(), "settings: add access token button should be icon-only");
		const traceButton = mcpManager.querySelector('button[aria-label="查看留痕"]');
		assert(traceButton, "settings: MCP trace button missing");
		assert(!traceButton.textContent?.trim(), "settings: MCP trace button should be icon-only");
		traceButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		for (let i = 0; i < 50 && !window.document.querySelector(".trace-entry"); i += 1) await sleep(10);
		const traceDialog = [...window.document.querySelectorAll(".support-dialog")].find((node) =>
			node.textContent?.includes("助理 MCP 留痕"),
		);
		assert(traceDialog, "settings: clicking trace should open the MCP trace dialog");
		assert(traceDialog.querySelectorAll(".trace-entry").length === 2, "settings: expected two trace entries");
		assert(traceDialog.textContent?.includes("磁盘正常"), "settings: request result should appear in traces");
		const traceChips = [...traceDialog.querySelectorAll(".trace-chip")];
		assert(traceChips.map((node) => node.textContent).join(",") === "全部,甲,乙", "settings: trace chips missing");
		traceChips.find((node) => node.textContent === "乙")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		assert(traceDialog.querySelectorAll(".trace-entry").length === 1, "settings: colleague filter should narrow traces");
		assert(
			traceDialog.textContent?.includes("怎么部署") && !traceDialog.textContent?.includes("看磁盘"),
			"settings: colleague filter should show only that colleague's traces",
		);
		traceDialog.closest(".support-dialog-overlay")?.remove();
		if (fixtureState.supportRunning) {
			assert(
				!mcpManager.querySelector('button[aria-label="启动助理 MCP"]'),
				"settings: running MCP should not show a start button",
			);
		} else {
			assert(
				mcpManager.querySelector('button[aria-label="启动助理 MCP"]'),
				"settings: stopped MCP should offer a start button",
			);
		}
		mcpManager.closest(".support-dialog-overlay")?.remove();
		const webManagerButton = window.document.querySelector('button[aria-label="管理手机访问"]');
		assert(webManagerButton, "settings: web manager icon button missing");
		webManagerButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		const webDialog = window.document.querySelector(".support-dialog .assistant-mcp");
		assert(webDialog, "settings: clicking the web icon should open the mobile manager dialog");
		assert(
			webDialog.closest(".support-dialog")?.querySelector(".support-dialog-head .assistant-mcp-meta code")?.textContent ===
				"https://192.168.2.44:8788",
			"settings: web status and URL should sit in the dialog title row",
		);
		const pairButton = webDialog.querySelector('button[aria-label="生成配对码"]');
		assert(pairButton, "settings: web pair button should be a plus icon button");
		assert(!pairButton.textContent?.trim(), "settings: web pair button should be icon-only");
		webDialog.closest(".support-dialog-overlay")?.remove();
		badge.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		const overlay = window.document.querySelector(".avatar-lightbox");
		assert(overlay, "settings: clicking the badge should open the lightbox");
		overlay.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		assert(!window.document.querySelector(".avatar-lightbox"), "settings: backdrop click should close the lightbox");
	}

	if (tab === "overview") {
		const photo = window.document.querySelector(".ov-assistant-photo");
		assert(photo, "overview: current assistant photo missing");
		const summaryLinks = [...window.document.querySelectorAll(".ov-summary-links button.link")].map(
			(node) => node.textContent,
		);
		assert(
			["历史", "日志", "进化", "长期记忆", "最近维护"].every((label) => summaryLinks.includes(label)),
			`overview: missing overview entry links: ${summaryLinks.join(",")}`,
		);
		assert(
			state.text.includes("本周变化") && state.text.includes("这周（12-24 ~ 12-31）"),
			"overview: weekly digest missing",
		);
		const digestRollback = [...window.document.querySelectorAll("button.link")].find(
			(node) => node.textContent === "回滚最近改动",
		);
		assert(digestRollback, "overview: weekly digest rollback button missing");
		assert(state.text.includes("全自主"), "overview: full-auto status missing");
		digestRollback.click();
		const digestRollbackDeadline = Date.now() + 2000;
		while (Date.now() < digestRollbackDeadline && !fixtureState.evolutionRestored.includes("chg1")) await sleep(10);
		assert(fixtureState.evolutionRestored.includes("chg1"), "overview: digest rollback should call restore-change");
		const digestRefreshDeadline = Date.now() + 2000;
		while (
			Date.now() < digestRefreshDeadline &&
			!window.document.body.textContent?.includes("记下 1 条长期记忆。")
		) {
			await sleep(10);
		}
		assert(
			window.document.body.textContent?.includes("记下 1 条长期记忆。") &&
				![...window.document.querySelectorAll("button.link")].some((node) => node.textContent === "回滚最近改动"),
			"overview: digest should refresh after rollback",
		);
		assert(state.text.includes("DESKTOP-TEST"), "overview: machine label missing");
		assert(state.text.includes("自评失败 2"), "overview: maintenance failure line missing");
		assert(
			![...window.document.querySelectorAll(".ov-group h3")].some((heading) =>
				["进化", "长期记忆", "最近维护"].includes(heading.textContent ?? ""),
			),
			"overview: evolution/memory/maintenance should not be inline sections",
		);
		const withMoment = process.env.TON_DOM_MOMENT === "1";
		assert(
			Boolean(photo.getAttribute("src")?.startsWith("data:image/")) === withMoment,
			`overview: unexpected assistant photo for moment=${withMoment}`,
		);
		if (withMoment) {
			const posts = window.document.querySelectorAll(".ov-assistant-timeline .ov-moment");
			const avatar = window.document.querySelector(".ov-assistant-timeline .ov-moment-avatar");
			assert(avatar && posts.length === 2, `overview: expected 2 timeline posts (current + history), got ${posts.length}`);
			assert(window.document.querySelector(".ov-assistant-timeline.ov-moment-scroll"), "overview: timeline scroll container missing");
			assert(
				!window.document.querySelector(".ov-moment-note"),
				"overview: self narrative disclaimer note should be removed",
			);
			assert(state.text.includes("忙里偷闲，我在阳台吹风发呆。"), "overview: current narrative missing");
			assert(state.text.includes("放空中"), "overview: current mood missing");
			assert(state.text.includes("上午把记录整理完了，泡了一杯茶。"), "overview: older moment missing");
			assert(window.document.querySelectorAll(".ov-reply").length === 2, "overview: flat replies missing");
			const likeButton = window.document.querySelector(".ov-like-toggle");
			assert(likeButton, "overview: like button missing");
			likeButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert(likeButton.classList.contains("liked"), "overview: like button should become active");
			assert(likeButton.textContent === "1", "overview: like count should update");
			assert(state.text.includes("测试留言") && state.text.includes("收到啦"), "overview: reply text missing");
			assert(
				window.document.querySelector(".ov-reply-typing")?.getAttribute("aria-label")?.includes("正在输入"),
				"overview: pending reply typing indicator missing",
			);
			assert(window.document.querySelector(".ov-reply-input"), "overview: reply input missing");
		}
		assert(!photo.getAttribute("title"), "overview: portrait should not show a tooltip");
		assert(
			photo.closest(".ov-assistant-photo-wrap")?.querySelector(".ov-assistant-photo-hint")?.textContent === "双击对话",
			"overview: portrait hover hint missing",
		);
		if (withMoment) {
			const avatar = window.document.querySelector(".ov-assistant-timeline .ov-moment-avatar");
			assert(avatar, "overview: timeline avatar missing");
			Object.defineProperty(window.HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => 144 });
			Object.defineProperty(window.HTMLImageElement.prototype, "naturalHeight", { configurable: true, get: () => 144 });
			avatar.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			const momentLightbox = window.document.querySelector(".avatar-lightbox");
			assert(momentLightbox, "overview: clicking a timeline avatar should open the lightbox");
			const momentImage = momentLightbox.querySelector("img");
			assert(
				momentImage?.src === avatar.src,
				"overview: timeline lightbox should show the moment image",
			);
			assert(momentImage?.style.width === "144px", "overview: lightbox must not upscale past original pixels");
			assert(momentLightbox.textContent?.includes("放空中"), "overview: timeline lightbox should show mood context");
			await sleep(20);
			assert(
				momentLightbox.textContent?.includes("旧记录仅保留缩略图"),
				"overview: thumbnail-only moment should show a note",
			);
			const nextButton = momentLightbox.querySelector(".avatar-lightbox-next");
			assert(nextButton && !nextButton.hidden && !nextButton.disabled, "overview: gallery next should be enabled");
			nextButton.click();
			assert(momentLightbox.textContent?.includes("安静"), "overview: gallery next should switch moment");
			assert(momentLightbox.textContent?.includes("2 / 2"), "overview: gallery index should update");
			assert(nextButton.disabled, "overview: gallery next should disable at the last item");
			window.dispatchEvent(
				new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
			);
			assert(momentLightbox.textContent?.includes("放空中"), "overview: ArrowLeft should switch back");
			const closePanelCalls = fixtureState.closePanelCalls;
			window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			assert(!window.document.querySelector(".avatar-lightbox"), "overview: Escape should close the lightbox");
			assert(fixtureState.closePanelCalls === closePanelCalls, "overview: Escape in lightbox should not close the panel");
			avatar.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			window.document.querySelector(".avatar-lightbox-close")?.click();
			assert(!window.document.querySelector(".avatar-lightbox"), "overview: close button should close the lightbox");
		}
		photo.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
		const chatState = await waitForRender(window, "chat");
		assert(
			chatState.children > 0 && window.document.querySelector(".chat-input"),
			"overview: double-clicking the portrait should open chat",
		);
	}

	if (tab === "chat") {
		await sleep(40);
		assert(window.document.querySelector(".chat-input"), "chat: composer input missing");
		assert(
			window.document.querySelector(".chat-self-auto")?.textContent === "全自主",
			"chat: full-auto indicator missing",
		);
		if (process.env.TON_DOM_CHAT_EMPTY === "1") {
			const emptyAvatar = window.document.querySelector(".chat-empty-avatar");
			assert(emptyAvatar, "chat: empty state avatar missing");
			emptyAvatar.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			const overlay = window.document.querySelector(".avatar-lightbox");
			assert(overlay, "chat: clicking the empty state avatar should open the lightbox");
			assert(
				overlay.querySelector("img")?.src === emptyAvatar.src,
				"chat: empty state lightbox should show the avatar image",
			);
			overlay.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			assert(!window.document.querySelector(".avatar-lightbox"), "chat: backdrop click should close the lightbox");
			const selfBar = window.document.querySelector(".chat-self-bar");
			assert(selfBar?.textContent?.includes("Shui"), "chat: self status bar missing");
			assert(selfBar.textContent?.includes("此刻还没有自述"), "chat: empty self status fallback missing");
			const quickButtons = [...window.document.querySelectorAll(".chat-quick-prompt")];
			assert(quickButtons.length === 3, "chat: empty state should show three quick prompts");
			const chatInput = window.document.querySelector(".chat-input");
			quickButtons[0].click();
			assert(chatInput.value === quickButtons[0].textContent, "chat: quick prompt should fill the composer");
			assert(window.document.activeElement === chatInput, "chat: quick prompt should focus the composer");
			const profilePanel = window.document.querySelector(".chat-profile");
			assert(profilePanel, "chat: assistant profile panel missing");
			assert(
				profilePanel.textContent?.includes("喜欢读书喝茶，做事开朗细致。说话以中文为主，先结论后原因。"),
				"chat: profile panel should show self intro",
			);
			assert(!profilePanel.textContent?.includes("性别"), "chat: profile panel should not show gender");
			assert(!window.document.querySelector(".chat-profile-edit"), "chat: profile edit should be gone");
			const selfLink = window.document.querySelector(".chat-self-link");
			assert(selfLink, "chat: view-self link missing");
			selfLink.click();
			const overviewState = await waitForRender(window, "overview");
			assert(
				overviewState.children > 0 && !overviewState.error,
				"chat: view-self link should open overview",
			);
			for (const id of intervals.keys()) clearInterval(id);
			window.close();
			return visible.length;
		}
		const selfBar = window.document.querySelector(".chat-self-bar");
		assert(selfBar?.textContent?.includes("Shui"), "chat: self status bar missing");
		assert(
			selfBar.querySelector(".chat-self-line")?.getAttribute("title")?.includes("非事实"),
			"chat: self status line should mark the diary as non-factual",
		);
		const profilePanel = window.document.querySelector(".chat-profile");
		assert(profilePanel, "chat: assistant profile panel missing");
		assert(profilePanel.textContent?.includes("Shui"), "chat: profile panel missing assistant name");
		assert(profilePanel.textContent?.includes("私人特助"), "chat: profile panel missing role");
		assert(
			profilePanel.textContent?.includes("喜欢读书喝茶，做事开朗细致。说话以中文为主，先结论后原因。"),
			"chat: profile panel should show self intro",
		);
		assert(!profilePanel.textContent?.includes("性别"), "chat: profile panel should not show gender");
		if (process.env.TON_DOM_MOMENT === "1") {
			assert(
				selfBar.textContent?.includes("放空中") && selfBar.textContent?.includes("在阳台发呆"),
				"chat: self status bar should show current self moment",
			);
			assert(
				window.document.querySelector(".chat-profile-avatar")?.getAttribute("src")?.startsWith("data:image/"),
				"chat: profile card avatar should use the current self image",
			);
		} else {
			assert(selfBar.textContent?.includes("此刻还没有自述"), "chat: self status fallback missing");
		}
		const shuiAvatar = window.document.querySelector(".chat-row.shui .chat-avatar");
		assert(shuiAvatar, "chat: assistant avatar missing");
		assert(shuiAvatar.classList.contains("assistant-self-avatar"), "chat: avatar should use the self avatar source");
		if (process.env.TON_DOM_MOMENT === "1") {
			assert(
				shuiAvatar.getAttribute("src")?.startsWith("data:image/"),
				"chat: avatar should match the current self moment image",
			);
		}
		shuiAvatar.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		const avatarLightbox = window.document.querySelector(".avatar-lightbox");
		assert(avatarLightbox, "chat: clicking an assistant avatar should open the lightbox");
		assert(
			avatarLightbox.querySelector("img")?.src === shuiAvatar.src,
			"chat: avatar lightbox should show the assistant avatar image",
		);
		assert(avatarLightbox.textContent?.includes("Shui"), "chat: avatar lightbox should show the assistant name");
		avatarLightbox.querySelector(".avatar-lightbox-close")?.click();
		assert(!window.document.querySelector(".avatar-lightbox"), "chat: close button should close the lightbox");
		assert(
			window.document.activeElement === window.document.querySelector(".chat-input"),
			"chat: composer input should be focused by default",
		);
		assert(window.document.querySelectorAll(".chat-row").length === 4, "chat: expected four rendered messages");
		const dateDivider = window.document.querySelector(".chat-date-divider");
		assert(dateDivider?.textContent?.trim(), "chat: date divider missing");
		const messageTimes = [...window.document.querySelectorAll(".chat-row .chat-time")];
		assert(
			messageTimes.length === 4 && messageTimes.every((node) => node.textContent?.trim()),
			"chat: every message should show its send time",
		);
		assert(state.text.includes("在呢，怎么了？"), "chat: reply text missing");
		assert(
			window.document.querySelector(".chat-result-tag")?.textContent?.includes("修复构建") &&
				window.document.querySelector(".chat-result-tag")?.textContent?.includes("已完成"),
			"chat: item result tag missing",
		);
		const settledQuestion = window.document.querySelector(".chat-question-tag.settled");
		assert(
			settledQuestion?.textContent?.includes("重启服务") && settledQuestion?.textContent?.includes("已批准"),
			"chat: settled question tag should show its resolution",
		);
		assert(state.text.includes("调整了自我"), "chat: feedback status tag missing");
		const markdown = window.document.querySelector(".chat-row.shui .chat-bubble.md");
		assert(markdown?.querySelector("h2"), "chat: markdown heading missing");
		assert(markdown?.querySelector("strong"), "chat: markdown bold missing");
		assert(markdown?.querySelector("code"), "chat: markdown inline code missing");
		assert(markdown?.querySelector("table th") && markdown?.querySelector("table td"), "chat: markdown table missing");
		assert(markdown?.querySelectorAll("ul li").length === 2, "chat: markdown list missing");
		const feedbackButton = window.document.querySelector(
			'.chat-row.shui .chat-message-actions button[aria-label="反馈这条回复"]',
		);
		assert(feedbackButton, "chat: feedback button missing");
		feedbackButton.click();
		const feedbackDialog = window.document.querySelector(".chat-feedback-dialog");
		assert(feedbackDialog, "chat: feedback dialog should open");
		const feedbackSubmit = feedbackDialog.querySelector(".chat-feedback-actions button");
		assert(feedbackSubmit?.disabled, "chat: feedback should require a reason");
		const feedbackChip = [...feedbackDialog.querySelectorAll(".chat-feedback-chip")].find(
			(node) => node.textContent === "答非所问",
		);
		assert(feedbackChip, "chat: feedback quick reason missing");
		feedbackChip.click();
		assert(!feedbackSubmit.disabled, "chat: choosing a reason should enable submit");
		feedbackSubmit.click();
		const feedbackDeadline = Date.now() + 3000;
		while (
			Date.now() < feedbackDeadline &&
			(fixtureState.chatFeedback.length === 0 || window.document.querySelector(".chat-feedback-dialog"))
		) {
			await sleep(10);
		}
		assert(
			fixtureState.chatFeedback.some((entry) => entry.reason === "答非所问"),
			"chat: feedback should send the concrete reason",
		);
		assert(!window.document.querySelector(".chat-feedback-dialog"), "chat: feedback dialog should close");
		fixtureState.chatFeedbackFailed = true;
		window.dispatchEvent(new window.CustomEvent("ton-chat-unread", { detail: { count: 1 } }));
		const retryDeadline = Date.now() + 3000;
		while (Date.now() < retryDeadline && !window.document.querySelector(".chat-feedback-tag.retry")) await sleep(10);
		const feedbackRetry = window.document.querySelector(".chat-feedback-tag.retry");
		assert(feedbackRetry, "chat: failed feedback should be retryable");
		assert(feedbackRetry.textContent?.includes("反馈未处理"), "chat: failed feedback label missing");
		feedbackRetry.click();
		const retryAddDeadline = Date.now() + 3000;
		while (Date.now() < retryAddDeadline && !fixtureState.chatFeedbackRetried.includes("c2")) await sleep(10);
		assert(fixtureState.chatFeedbackRetried.includes("c2"), "chat: failed feedback retry should call CLI");
		const jumpButton = window.document.querySelector(".chat-jump-latest");
		assert(jumpButton?.hidden, "chat: jump button should be hidden at the latest message");
		const chatScroll = window.document.querySelector(".chat-scroll");
		let scrollTopValue = 0;
		Object.defineProperties(chatScroll, {
			scrollHeight: { configurable: true, get: () => 2000 },
			clientHeight: { configurable: true, get: () => 600 },
			scrollTop: {
				configurable: true,
				get: () => scrollTopValue,
				set: (value) => {
					scrollTopValue = Math.max(0, Math.min(1400, Number(value) || 0));
				},
			},
		});
		chatScroll.scrollTop = 0;
		chatScroll.dispatchEvent(new window.Event("scroll"));
		assert(
			!jumpButton.hidden && jumpButton.textContent?.includes("最新消息"),
			"chat: scrolled-up view should show the jump-to-latest button",
		);
		// A background agent posts a question while the chat tab is open and idle: the unread
		// poll dispatches ton-chat-unread, which must refresh the conversation and mark it read.
		const readsBeforeQuestion = fixtureState.chatReadCalls;
		fixtureState.chatQuestion = true;
		fixtureState.chatUnread = true;
		window.dispatchEvent(new window.CustomEvent("ton-chat-read"));
		const questionDeadline = Date.now() + 3000;
		while (Date.now() < questionDeadline && !window.document.querySelector(".chat-question-tag:not(.settled)")) {
			await sleep(10);
		}
		const openQuestion = () =>
			[...window.document.querySelectorAll(".chat-question-tag:not(.settled)")].find((node) =>
				node.textContent?.includes("修复构建"),
			);
		assert(openQuestion(), "chat: new question should appear in the open chat");
		assert(openQuestion()?.textContent?.includes("待回复"), "chat: open question should show awaiting reply");
		const approvalRow = window.document.querySelector('[data-message-id="c4"]');
		const approvalButtons = [...(approvalRow?.querySelectorAll(".chat-question-action") ?? [])];
		assert(
			approvalButtons.map((node) => node.textContent).join(",") === "同意,以后这类直接放行,拒绝",
			"chat: pending approval question should show quick agree/always/reject buttons",
		);
		const readDeadline = Date.now() + 3000;
		while (Date.now() < readDeadline && fixtureState.chatReadCalls <= readsBeforeQuestion) await sleep(10);
		assert(
			fixtureState.chatReadCalls > readsBeforeQuestion,
			"chat: an open chat should mark incoming messages read",
		);
		assert(window.document.querySelectorAll(".chat-row").length === 5, "chat: expected five rendered messages");
		const pendingItem = window.document.querySelector(".chat-context-item.pending");
		assert(
			pendingItem && !pendingItem.hidden && pendingItem.textContent?.includes("1 个问题等你回复"),
			"chat: pending question bar should show waiting count",
		);
		pendingItem.click();
		assert(
			window.document.querySelector('[data-message-id="c4"]')?.classList.contains("chat-row-focus"),
			"chat: pending question bar should locate the question",
		);
		assert(
			!jumpButton.hidden && jumpButton.textContent?.includes("1 条新消息"),
			"chat: new messages while scrolled up should update the jump button",
		);
		jumpButton.click();
		assert(chatScroll.scrollTop === 1400 && jumpButton.hidden, "chat: jump button should return to the latest message");
		const earliestButton = window.document.querySelector(".chat-jump-earliest");
		assert(earliestButton && !earliestButton.hidden, "chat: earliest button should show when scrolled down");
		earliestButton.click();
		assert(
			earliestButton.hidden && chatScroll.scrollTop === 0 && !jumpButton.hidden,
			"chat: earliest button should return to the top",
		);
		window.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Home", ctrlKey: true, bubbles: true, cancelable: true }),
		);
		assert(chatScroll.scrollTop === 0, "chat: Ctrl+Home should jump to the top");
		assert(!jumpButton.hidden, "chat: Ctrl+Home should show the jump button");
		window.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "End", ctrlKey: true, bubbles: true, cancelable: true }),
		);
		assert(chatScroll.scrollTop === 1400 && jumpButton.hidden, "chat: Ctrl+End should jump to the latest message");
		window.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "PageUp", bubbles: true, cancelable: true }),
		);
		assert(chatScroll.scrollTop === 890, "chat: PageUp should scroll up one page");
		assert(!jumpButton.hidden, "chat: PageUp should show the jump button");
		window.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "PageDown", bubbles: true, cancelable: true }),
		);
		assert(chatScroll.scrollTop === 1400 && jumpButton.hidden, "chat: PageDown should return to the bottom");
		fixtureState.chatTasks = true;
		window.dispatchEvent(new window.CustomEvent("ton-chat-unread", { detail: { count: 1 } }));
		const taskDeadline = Date.now() + 3000;
		while (
			Date.now() < taskDeadline &&
			!window.document.querySelector(".chat-context-item.running:not([hidden])")
		) {
			await sleep(10);
		}
		const taskItem = window.document.querySelector(".chat-context-item.running");
		assert(taskItem && !taskItem.hidden && taskItem.textContent?.includes("1 个任务正在执行"), "chat: running task bar missing");
		taskItem.click();
		assert(
			window.document.querySelector('[data-message-id="c2b"]')?.classList.contains("chat-row-focus"),
			"chat: running task bar should locate its task message",
		);
		// Search the whole conversation (including archived messages) and page into earlier history.
		const searchToggle = window.document.querySelector(".chat-search-toggle");
		assert(searchToggle, "chat: search toggle missing");
		const searchRow = window.document.querySelector(".chat-search-row");
		assert(searchRow?.hidden, "chat: search row should start hidden");
		searchToggle.click();
		assert(!searchRow.hidden, "chat: search toggle should open the search row");
		const searchInput = window.document.querySelector(".chat-search-input");
		assert(window.document.activeElement === searchInput, "chat: search toggle should focus the search input");
		searchInput.value = "部署";
		searchInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		let searchSummary = null;
		const searchDeadline = Date.now() + 3000;
		while (Date.now() < searchDeadline) {
			searchSummary = window.document.querySelector(".chat-search-summary");
			if (searchSummary && !searchSummary.textContent?.includes("搜索中")) break;
			await sleep(10);
		}
		assert(searchSummary?.textContent?.includes("找到 1 条相关对话"), "chat: search summary should count matches");
		assert(
			[...window.document.querySelectorAll(".chat-row")].some((row) =>
				row.textContent?.includes("上次聊过部署脚本"),
			),
			"chat: search should return archived messages",
		);
		assert(
			window.document.querySelector(".chat-search-result .search-hit")?.textContent === "部署",
			"chat: search results should highlight the query",
		);
		assert(!window.document.querySelector(".chat-load-earlier"), "chat: load-earlier should hide during search");
		assert(window.document.querySelector(".chat-jump-latest")?.hidden, "chat: jump button should hide during search");
		window.document.querySelector(".chat-search-reset")?.click();
		assert(!window.document.querySelector(".chat-search-summary"), "chat: clearing search should restore the conversation");
		assert(
			window.document.querySelectorAll(".chat-row").length === 5,
			"chat: clearing search should re-render the conversation",
		);
		window.document.querySelector(".chat-search-close")?.click();
		assert(searchRow.hidden, "chat: closing search should hide the search row");
		searchToggle.click();
		searchInput.value = "部署";
		searchInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		const jumpSearchDeadline = Date.now() + 3000;
		while (Date.now() < jumpSearchDeadline && !window.document.querySelector(".chat-search-result")) {
			await sleep(10);
		}
		assert(window.document.querySelector(".chat-search-result"), "chat: reopened search should show results");
		window.document.querySelector(".chat-search-result .chat-bubble")?.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true }),
		);
		const jumpDeadline = Date.now() + 3000;
		while (
			Date.now() < jumpDeadline &&
			(!fixtureState.chatAroundCalls.includes("c0") || !searchRow.hidden)
		) {
			await sleep(10);
		}
		assert(fixtureState.chatAroundCalls.includes("c0"), "chat: jumping to an archived result should load context");
		assert(searchRow.hidden, "chat: jumping to a result should close search");
		assert(
			window.document.querySelector('[data-message-id="c0"]')?.classList.contains("chat-row-focus"),
			"chat: jumped-to message should be focused",
		);
		assert(
			window.document.querySelector('[data-message-id="c0"] .search-hit')?.textContent === "部署",
			"chat: jumped-to message should keep the search highlight",
		);
		fixtureState.chatIncoming.push({
			id: "c5",
			at: "2026-12-18T02:03:00.000Z",
			author: "shui",
			text: "新消息到达",
		});
		await module.TABS.chat.refresh({ current: "chat" });
		await sleep(20);
		assert(
			Boolean(window.document.querySelector('[data-message-id="c0"]')) &&
				!window.document.querySelector('[data-message-id="c5"]'),
			"chat: background refresh should not replace the around context",
		);
		const jumpLatestButton = window.document.querySelector(".chat-jump-latest");
		assert(
			jumpLatestButton && !jumpLatestButton.hidden && jumpLatestButton.textContent?.includes("1 条新消息"),
			"chat: background refresh should hint at new messages while reading around context",
		);
		jumpLatestButton.click();
		const preLoadEarlierDeadline = Date.now() + 3000;
		while (
			Date.now() < preLoadEarlierDeadline &&
			!window.document.querySelector(".chat-load-earlier")
		) {
			await sleep(10);
		}
		assert(
			window.document.querySelector('[data-message-id="c4"]') &&
				window.document.querySelector('[data-message-id="c5"]'),
			"chat: returning to latest from an archived jump should reload the latest page",
		);
		const loadEarlier = window.document.querySelector(".chat-load-earlier");
		assert(loadEarlier, "chat: load-earlier button should show when older history exists");
		loadEarlier.click();
		const earlierDeadline = Date.now() + 3000;
		while (Date.now() < earlierDeadline && window.document.querySelector(".chat-load-earlier")) await sleep(10);
		assert(
			window.document.querySelector('[data-message-id="c0"]')?.textContent?.includes("上次聊过部署脚本"),
			"chat: load-earlier should prepend archived messages",
		);
		assert(!window.document.querySelector(".chat-load-earlier"), "chat: load-earlier should hide once history is complete");
		// Pasting an image from the clipboard (items fallback, no filename) attaches it directly.
		try {
			Object.defineProperty(window, "URL", {
				configurable: true,
				value: { createObjectURL: () => "blob:preview", revokeObjectURL: () => {} },
			});
		} catch {
			// Keep the platform URL implementation when the property is read-only.
		}
		const pasteInput = window.document.querySelector(".chat-input");
		const pasteFile = new window.File(["PASTED"], "", { type: "image/png" });
		const pasteEvent = new window.Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(pasteEvent, "clipboardData", {
			value: { files: [], items: [{ kind: "file", getAsFile: () => pasteFile }] },
		});
		pasteInput.dispatchEvent(pasteEvent);
		const pasteDeadline = Date.now() + 3000;
		while (Date.now() < pasteDeadline && window.document.querySelectorAll(".chat-upload-chip.ready").length < 1) {
			await sleep(10);
		}
		assert(
			fixtureState.chatUploads.some((upload) => upload.name === "粘贴图片.png"),
			"chat: pasting an image should upload it as an attachment",
		);
		assert(
			window.document.querySelector(".chat-upload-chip .chat-upload-thumb")?.getAttribute("src") === "blob:preview",
			"chat: image attachments should show a thumbnail in the upload bar",
		);
		window.document.querySelector(".chat-upload-chip .chat-upload-thumb-btn")?.click();
		assert(window.document.querySelector(".avatar-lightbox"), "chat: clicking upload thumbnail should open preview");
		window.document.querySelector(".avatar-lightbox")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		window.document.querySelector(".chat-upload-chip .chat-upload-remove")?.click();
		const dragFile = new window.File(["DROP"], "拖入.png", { type: "image/png" });
		const dragEnter = new window.Event("dragenter", { bubbles: true, cancelable: true });
		Object.defineProperty(dragEnter, "dataTransfer", { value: { types: ["Files"] } });
		window.document.querySelector(".chat-shell")?.dispatchEvent(dragEnter);
		assert(window.document.querySelector(".chat-composer")?.classList.contains("drag-over"), "chat: dragenter should highlight composer");
		assert(!window.document.querySelector(".chat-drag-hint")?.hidden, "chat: dragenter should show the drop hint overlay");
		const dropEvent = new window.Event("drop", { bubbles: true, cancelable: true });
		Object.defineProperty(dropEvent, "dataTransfer", { value: { types: ["Files"], files: [dragFile] } });
		window.document.querySelector(".chat-shell")?.dispatchEvent(dropEvent);
		const dropDeadline = Date.now() + 3000;
		while (Date.now() < dropDeadline && !window.document.querySelector(".chat-upload-chip.ready")) await sleep(10);
		assert(
			fixtureState.chatUploads.some((upload) => upload.name === "拖入.png" && upload.base64 === "RFJPUA=="),
			"chat: dropping a file should upload it as an attachment",
		);
		assert(!window.document.querySelector(".chat-composer")?.classList.contains("drag-over"), "chat: drop should clear drag highlight");
		assert(window.document.querySelector(".chat-drag-hint")?.hidden, "chat: drop should hide the drop hint overlay");
		window.document.querySelector(".chat-upload-chip .chat-upload-remove")?.click();
		// Attach files: picker upload goes through `chat upload`, chips show status, send passes --attach.
		const fileInput = window.document.querySelector(".chat-file-input");
		assert(fileInput, "chat: attachment file input missing");
		const shot = new window.File(["PNGDATA"], "截图.png", { type: "image/png" });
		const logFile = new window.File(["hello"], "log.txt", { type: "text/plain" });
		Object.defineProperty(fileInput, "files", { value: [shot, logFile], configurable: true });
		fileInput.dispatchEvent(new window.Event("change", { bubbles: true }));
		const uploadDeadline = Date.now() + 3000;
		while (Date.now() < uploadDeadline && window.document.querySelectorAll(".chat-upload-chip.ready").length < 2) {
			await sleep(10);
		}
		assert(
			window.document.querySelectorAll(".chat-upload-chip.ready").length === 2,
			"chat: uploading files should show ready attachment chips",
		);
		assert(
			fixtureState.chatUploads.some((upload) => upload.name === "截图.png" && upload.base64 === "UE5HREFUQQ=="),
			"chat: upload should pipe base64 file contents to the CLI",
		);
		const uploadChips = [...window.document.querySelectorAll(".chat-upload-chip")];
		const uploadTransfer = { setData() {}, getData: () => "", effectAllowed: "", dropEffect: "" };
		const uploadDragStart = new window.Event("dragstart", { bubbles: true, cancelable: true });
		Object.defineProperty(uploadDragStart, "dataTransfer", { value: uploadTransfer });
		uploadChips[0].dispatchEvent(uploadDragStart);
		uploadChips[1].getBoundingClientRect = () => ({ top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20 });
		const uploadDragOver = new window.MouseEvent("dragover", {
			bubbles: true,
			cancelable: true,
			clientX: 80,
		});
		Object.defineProperty(uploadDragOver, "dataTransfer", { value: uploadTransfer });
		uploadChips[1].dispatchEvent(uploadDragOver);
		assert(
			uploadChips[1].classList.contains("drop-after") && !uploadChips[1].classList.contains("drop-before"),
			"chat: dragging over the right half should mark an after insertion line",
		);
		const uploadDrop = new window.MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 80 });
		Object.defineProperty(uploadDrop, "dataTransfer", { value: uploadTransfer });
		uploadChips[1].dispatchEvent(uploadDrop);
		assert(
			[...window.document.querySelectorAll(".chat-upload-name")].map((node) => node.textContent).join(",") ===
				"log.txt,截图.png",
			"chat: dropping after a chip should move the attachment there",
		);
		const reorderChips = () => [...window.document.querySelectorAll(".chat-upload-chip")];
		const chipOrder = () => reorderChips().map((node) => node.querySelector(".chat-upload-name")?.textContent).join(",");
		assert(
			window.document.querySelectorAll(".chat-upload-move").length === 4,
			"chat: each attachment should offer move controls for touch input",
		);
		const firstReorderChip = reorderChips()[0];
		firstReorderChip.focus();
		const reorderKey = firstReorderChip.dataset.uploadKey;
		firstReorderChip.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true, cancelable: true }),
		);
		assert(chipOrder() === "截图.png,log.txt", "chat: Alt+ArrowRight should move the attachment right");
		assert(
			window.document.activeElement?.dataset?.uploadKey === reorderKey,
			"chat: keyboard reorder should keep focus on the moved attachment",
		);
		window.document.activeElement?.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true, cancelable: true }),
		);
		assert(chipOrder() === "log.txt,截图.png", "chat: Alt+ArrowLeft should move the attachment back");
		reorderChips()[0].querySelector(".chat-upload-move.move-right")?.click();
		assert(chipOrder() === "截图.png,log.txt", "chat: move-right button should reorder the attachment");
		reorderChips()[1].querySelector(".chat-upload-move.move-left")?.click();
		assert(chipOrder() === "log.txt,截图.png", "chat: move-left button should reorder back");
		const sendButton = window.document.querySelector(".chat-send");
		assert(!sendButton.disabled, "chat: ready attachments should enable send without text");
		window.document.querySelector(".chat-upload-chip .chat-upload-remove")?.click();
		assert(
			window.document.querySelectorAll(".chat-upload-chip").length === 1,
			"chat: remove button should drop one attachment",
		);
		const attachSentBefore = fixtureState.chatAttachSent.length;
		window.document
			.querySelector(".chat-composer")
			?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
		const attachDeadline = Date.now() + 3000;
		while (
			Date.now() < attachDeadline &&
			(fixtureState.chatAttachSent.length === attachSentBefore ||
				window.document.querySelector(".chat-typing-row") ||
				!window.document.querySelector(".chat-upload-bar")?.hidden)
		) {
			await sleep(10);
		}
		assert(
			fixtureState.chatAttachSent.length === attachSentBefore + 1 &&
				fixtureState.chatAttachSent.at(-1)?.length === 1,
			"chat: sending with attachments should pass one --attach id",
		);
		assert(window.document.querySelector(".chat-upload-bar")?.hidden, "chat: upload bar should hide after sending");
		const canvasProto = window.document.createElement("canvas").constructor.prototype;
		const nativeGetContext = canvasProto.getContext;
		const nativeToBlob = canvasProto.toBlob;
		const nativeCreateImageBitmap = globalThis.createImageBitmap;
		const createBitmapStub = async () => ({ width: 3000, height: 2000, close() {} });
		window.createImageBitmap = createBitmapStub;
		globalThis.createImageBitmap = createBitmapStub;
		canvasProto.getContext = () => ({ imageSmoothingEnabled: false, imageSmoothingQuality: "low", drawImage() {} });
		canvasProto.toBlob = function (callback, type) {
			callback(new window.File(["SMALL"], "压缩后.jpg", { type }));
		};
		try {
			const bigInput = window.document.querySelector(".chat-file-input");
			const bigJpeg = new window.File([new Uint8Array(1_100_000)], "大图.jpg", { type: "image/jpeg" });
			Object.defineProperty(bigInput, "files", { value: [bigJpeg], configurable: true });
			bigInput.dispatchEvent(new window.Event("change", { bubbles: true }));
			const compressDeadline = Date.now() + 3000;
			while (Date.now() < compressDeadline && !window.document.querySelector(".chat-upload-chip.ready")) {
				await sleep(10);
			}
			assert(
				window.document.querySelector(".chat-upload-chip.ready"),
				`chat: compressed attachment should be ready (${window.document.querySelector(".chat-upload-chip")?.textContent ?? "missing"})`,
			);
			const compressedUpload = fixtureState.chatUploads.at(-1);
			assert(
				compressedUpload?.name === "大图.jpg" && compressedUpload?.base64 === "U01BTEw=",
				`chat: large image should upload compressed bytes (got ${JSON.stringify(compressedUpload)})`,
			);
			const compressedChip = window.document.querySelector(".chat-upload-chip");
			assert(
				compressedChip?.getAttribute("title")?.includes("→"),
				"chat: compressed attachment should show before/after sizes",
			);
			compressedChip?.querySelector(".chat-upload-remove")?.click();
		} finally {
			if (nativeCreateImageBitmap) {
				window.createImageBitmap = nativeCreateImageBitmap;
				globalThis.createImageBitmap = nativeCreateImageBitmap;
			} else {
				delete window.createImageBitmap;
				delete globalThis.createImageBitmap;
			}
			if (nativeGetContext) canvasProto.getContext = nativeGetContext;
			else delete canvasProto.getContext;
			if (nativeToBlob) canvasProto.toBlob = nativeToBlob;
			else delete canvasProto.toBlob;
		}
		// While a reply is in flight, later messages go to the server-side queue instead of interrupting it.
		let releaseSend;
		fixtureState.chatSendGate = new Promise((resolve) => {
			releaseSend = resolve;
		});
		const chatInput = window.document.querySelector(".chat-input");
		const composer = window.document.querySelector(".chat-composer");
		const submitText = (text) => {
			chatInput.value = text;
			chatInput.dispatchEvent(new window.Event("input", { bubbles: true }));
			composer.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
		};
		submitText("排队第一条");
		const queueStart = Date.now() + 3000;
		while (Date.now() < queueStart && !fixtureState.chatSent.includes("排队第一条")) await sleep(10);
		assert(fixtureState.chatSent.includes("排队第一条"), "chat: first test message should start sending");
		chatInput.value = "排队第二条";
		chatInput.dispatchEvent(new window.Event("input", { bubbles: true }));
		assert(!window.document.querySelector(".chat-send").disabled, "chat: send should stay enabled while processing");
		submitText("排队第二条");
		const queueDeadline = Date.now() + 3000;
		while (
			Date.now() < queueDeadline &&
			!window.document.querySelector(".chat-queue-bar:not([hidden])")?.textContent?.includes("排队第二条")
		) {
			await sleep(10);
		}
		assert(
			window.document.querySelector(".chat-queue-bar:not([hidden])")?.textContent?.includes("排队第二条"),
			"chat: message sent while processing should be queued",
		);
		assert(fixtureState.chatQueue[0]?.text === "排队第二条", "chat: queued on server");
		assert(!fixtureState.chatSent.includes("排队第二条"), "chat: queued message must wait for the current turn");
		assert(chatInput.value === "", "chat: queued message should clear the composer");
		submitText("排队第三条");
		const thirdDeadline = Date.now() + 3000;
		while (
			Date.now() < thirdDeadline &&
			!window.document.querySelector(".chat-queue-bar")?.textContent?.includes("排队中 2 条")
		) {
			await sleep(10);
		}
		assert(
			window.document.querySelector(".chat-queue-bar")?.textContent?.includes("排队中 2 条"),
			"chat: queue bar should show queued count",
		);
		window.document.querySelector('.chat-queue-bar [aria-label="编辑"]')?.click();
		const editInput = window.document.querySelector(".chat-queue-edit");
		assert(editInput, "chat: queue edit input missing");
		editInput.value = "排队第二条改";
		[...window.document.querySelectorAll(".chat-queue-item .link")].find((b) => b.textContent === "保存")?.click();
		const editDeadline = Date.now() + 3000;
		while (
			Date.now() < editDeadline &&
			!window.document.querySelector(".chat-queue-bar")?.textContent?.includes("排队第二条改")
		) {
			await sleep(10);
		}
		assert(fixtureState.chatQueue[0]?.text === "排队第二条改", "chat: editing queued message should call server");
		window.document.querySelectorAll(".chat-queue-bar [aria-label=\"移出队列\"]")[1]?.click();
		const removeDeadline = Date.now() + 3000;
		while (
			Date.now() < removeDeadline &&
			window.document.querySelector(".chat-queue-bar")?.textContent?.includes("排队第三条")
		) {
			await sleep(10);
		}
		assert(!fixtureState.chatQueue.some((entry) => entry.text === "排队第三条"), "chat: remove should drop queued item");
		[...window.document.querySelectorAll(".chat-queue-head .link")].find((b) => b.textContent === "清空")?.click();
		const clearDeadline = Date.now() + 3000;
		while (Date.now() < clearDeadline && (!window.document.querySelector(".chat-queue-bar")?.hidden || fixtureState.chatQueue.length > 0)) {
			await sleep(10);
		}
		assert(window.document.querySelector(".chat-queue-bar")?.hidden, "chat: clear should empty the queue bar");
		fixtureState.chatSendGate = null;
		releaseSend();
		const finishDeadline = Date.now() + 3000;
		while (Date.now() < finishDeadline && window.document.querySelector(".chat-typing-row")) await sleep(10);
		const lateApprovalButtons = [
			...window.document.querySelectorAll('[data-message-id="c4"] .chat-question-action'),
		];
		assert(lateApprovalButtons.length === 3, "chat: approval buttons should still be visible");
		lateApprovalButtons[0].click();
		const sendDeadline = Date.now() + 3000;
		while (
			Date.now() < sendDeadline &&
			(!fixtureState.chatSent.includes("同意") || window.document.querySelector(".chat-typing-row"))
		) {
			await sleep(10);
		}
		assert(fixtureState.chatSent.includes("同意"), "chat: quick approval button should send 同意");
		window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "PageDown", ctrlKey: true, bubbles: true }));
		const nextTab = await waitForRender(window, "inbox");
		assert(nextTab.children > 0, "chat: Ctrl+PageDown should switch to the next tab");
		if (process.env.TON_DOM_SCHEDULE_UNSEEN === "1") {
			const workbenchButton = window.document.querySelector('#tabs button[data-tab="workbench"]');
			assert(
				Boolean(window.document.querySelector(".wb-schedule-dot:not([hidden])")),
				"schedule: persisted unseen failure should show the workbench hint",
			);
			workbenchButton.click();
			const scheduleState = await waitForRender(window, "schedule");
			assert(scheduleState.children > 0 && !scheduleState.error, "schedule: unseen failure hint should open the schedule tab");
			const failureDeadline = Date.now() + 2000;
			while (
				Date.now() < failureDeadline &&
				!window.document.querySelector(".schedule-run.is-new .schedule-run-new")
			) {
				await sleep(10);
			}
			assert(
				Boolean(window.document.querySelector(".schedule-run.is-new .schedule-run-new")),
				"schedule: unseen failure should auto-open its run record",
			);
			assert(
				Boolean(window.document.querySelector(".schedule-run.is-new.focus-flash")),
				"schedule: unseen failure run should be focused",
			);
		}
	}

	if (tab === "inbox") {
		assert(
			window.document.body.textContent.includes("验收 1/2") &&
				window.document.body.textContent.includes("P0-5 106 磁盘复核") &&
				window.document.body.textContent.includes("继续补缺项") &&
				window.document.body.textContent.includes("接受已完成部分"),
			"inbox: verification actions missing",
		);
		assert(
			window.document.body.textContent.includes("重复 ×3") &&
				Boolean(window.document.querySelector('.item .badge[title*="第二封重复邮件"]')),
			"inbox: duplicate convergence summary missing",
		);
		const replyFilter = [...window.document.querySelectorAll(".inbox-filter")].find((node) =>
			node.textContent?.startsWith("需回复"),
		);
		assert(replyFilter, "inbox: reply filter chip missing");
		replyFilter.click();
		const filterDeadline = Date.now() + 2000;
		while (Date.now() < filterDeadline && window.document.querySelectorAll("#content .item").length !== 1) {
			await sleep(10);
		}
		assert(
			window.document.querySelectorAll("#content .item").length === 1 &&
				window.document.getElementById("content")?.textContent?.includes("节前巡检验收"),
			"inbox: reply filter should narrow to the waiting item",
		);
		[...window.document.querySelectorAll(".inbox-filter")].find((node) => node.textContent?.startsWith("需回复"))?.click();
		const unfilterDeadline = Date.now() + 2000;
		while (Date.now() < unfilterDeadline && window.document.querySelectorAll("#content .item").length !== 2) {
			await sleep(10);
		}
		assert(window.document.querySelectorAll("#content .item").length === 2, "inbox: clearing the filter should show all items");
		const continueVerification = [...window.document.querySelectorAll("button")].find(
			(node) => node.textContent === "继续补缺项",
		);
		assert(continueVerification, "inbox: continue-verification button missing");
		continueVerification.click();
		const verifyDeadline = Date.now() + 2000;
		while (Date.now() < verifyDeadline && fixtureState.verifyDecisions.length === 0) await sleep(10);
		assert(
			fixtureState.verifyDecisions.includes("itm_verify:continue"),
			"inbox: verification action should call verify-decision",
		);
		await waitForRender(window, "inbox");
		// Secondary workbench tabs switch inside 工作台.
		for (const next of ["activity", "schedule", "collector", "knowledge", "inbox"]) {
			window.document.querySelector(`.wb-tab[data-tab="${next}"]`)?.click();
			const switched = await waitForRender(window, next);
			assert(switched.children > 0, `${next}: empty page after workbench switch`);
			assert(!switched.error, `${next}: 读取失败 after workbench switch`);
			if (next === "schedule") {
				assert(
					window.document.body.textContent?.includes("耗时 2m5s") &&
						window.document.body.textContent?.includes("exit 1"),
					"schedule: last-run duration and failure summary missing",
				);
				window.document.querySelector(".schedule-field button.schedule-val")?.click();
				const runDeadline = Date.now() + 2000;
				while (Date.now() < runDeadline && !window.document.querySelector(".schedule-output:not([hidden])")) {
					await sleep(10);
				}
				assert(
					window.document.querySelector(".schedule-output:not([hidden])")?.textContent?.includes("巡检输出尾部"),
					"schedule: clicking last run should expand run details",
				);
				const runActions = [...window.document.querySelectorAll(".schedule-run-actions button")].map(
					(node) => node.textContent,
				);
				assert(
					runActions.includes("复制错误") && runActions.includes("重跑"),
					`schedule: run actions missing: ${runActions.join(",")}`,
				);
				module.TABS.schedule.poll({ current: "schedule" });
				const refreshDeadline = Date.now() + 2000;
				while (
					Date.now() < refreshDeadline &&
					!window.document.querySelector(".schedule-output:not([hidden])")?.textContent?.includes("最新失败输出")
				) {
					await sleep(10);
				}
				const refreshedOutput = window.document.querySelector(".schedule-output:not([hidden])");
				assert(refreshedOutput?.textContent?.includes("最新失败输出"), "schedule: open run records should refresh without collapsing");
				assert(
					refreshedOutput?.querySelector(".schedule-run.is-new .schedule-run-new")?.textContent === "新失败",
					"schedule: newly failed run should be marked",
				);
				assert(
					Boolean(window.document.querySelector(".wb-schedule-dot:not([hidden])")),
					"schedule: new failure should show a workbench hint",
				);
				refreshedOutput?.querySelector(".schedule-run-new")?.click();
				const runActionDeadline = Date.now() + 2000;
				while (Date.now() < runActionDeadline && !fixtureState.scheduleRunCalls.includes("job_1")) {
					await sleep(10);
				}
				assert(fixtureState.scheduleRunCalls.includes("job_1"), "schedule: new failure marker should rerun the job");
				const dotDeadline = Date.now() + 2000;
				while (
					Date.now() < dotDeadline &&
					window.document.querySelector(".wb-schedule-dot:not([hidden])")
				) {
					await sleep(10);
				}
				assert(
					!window.document.querySelector(".wb-schedule-dot:not([hidden])"),
					"schedule: processing the failure should clear the workbench hint",
				);
				assert(
					window.document.querySelectorAll(".schedule-form select").length === 1,
					"schedule: form should only keep the frequency select",
				);
				assert(
					!window.document.querySelector(".schedule-form")?.textContent?.includes("执行者"),
					"schedule: executor select should be automatic",
				);
				const advanced = window.document.querySelector(".schedule-form details.schedule-advanced");
				assert(advanced && !advanced.hasAttribute("open"), "schedule: advanced options should be folded by default");
			}
			if (next === "activity") {
				assert(
					window.document.body.textContent?.includes("全自主 · 开") &&
						window.document.body.textContent?.includes("派发翠花"),
					"activity: full-auto chip and dynamic work agent label missing",
				);
			}
			if (next === "knowledge") {
				assert(
					window.document.querySelector("#content .card-head .card-updated")?.textContent?.includes("更新"),
					"knowledge: freshness label missing",
				);
			}
			if (next === "collector") {
				assert(
					window.document.querySelector(".collector-head .card-updated")?.textContent?.includes("更新"),
					"collector: freshness label missing",
				);
				assert(!window.document.querySelector(".collector-interval"), "collector: interval input should be removed");
				assert(
					!window.document.querySelector("section.card")?.textContent?.includes("外网代理"),
					"collector: proxy input should be removed",
				);
				assert(
					window.document.body.textContent?.includes("入库 P95 45s"),
					"collector: ingest latency metric missing",
				);
			}
		}
		// Arrow keys cycle workbench secondary tabs.
		window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		const arrowRight = await waitForRender(window, "activity");
		assert(arrowRight.children > 0, "workbench: ArrowRight should switch to the next secondary tab");
		window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
		const arrowLeft = await waitForRender(window, "inbox");
		assert(arrowLeft.children > 0, "workbench: ArrowLeft should switch to the previous secondary tab");
		// Primary nav buttons and the settings icon.
		for (const top of TOP_TABS) {
			const target = top === "workbench" ? "inbox" : top;
			window.document.querySelector(`#tabs button[data-tab="${top}"]`)?.click();
			const switched = await waitForRender(window, target);
			assert(switched.children > 0, `${target}: empty page after top tab switch`);
			assert(!switched.error, `${target}: 读取失败 after top tab switch`);
		}
		window.document.getElementById("settings")?.click();
		const settingsState = await waitForRender(window, "settings");
		assert(settingsState.children > 0 && !settingsState.error, "settings: page failed to render");
		assert(window.document.getElementById("settings")?.classList.contains("active"), "settings: icon highlight missing");
		// Keep references used for diagnostics.
		assert(visible.length >= TOP_TABS.length, "tab registry is incomplete");
	}

	if (tab === "evolution") {
		assert(
			window.document.body.textContent.includes("持续成长") && window.document.body.textContent.includes("先查再答"),
			"evolution: goals/reflections missing",
		);
		assert(window.document.body.textContent.includes("自我改动效果"), "evolution: change effects missing");
		assert(window.document.body.textContent.includes("此前："), "evolution: evaluation history missing");
		assert(window.document.body.textContent.includes("归档的旧笔记"), "evolution: archive section missing");
		const restoreAllArchived = [...window.document.querySelectorAll("button.link")].find(
			(node) => node.textContent === "全部恢复",
		);
		assert(restoreAllArchived, "evolution: archive restore-all button missing");
		restoreAllArchived.click();
		const archiveDeadline = Date.now() + 2000;
		while (Date.now() < archiveDeadline && fixtureState.archivesRestored.length === 0) await sleep(10);
		assert(
			fixtureState.archivesRestored.some((entry) => entry.startsWith("notes:")),
			"evolution: archive restore should call CLI",
		);
		const rollbackButton = [...window.document.querySelectorAll("button.link")].find(
			(node) => node.textContent === "回滚这次改动",
		);
		assert(rollbackButton, "evolution: rollback button missing");
		rollbackButton.click();
		const rollbackDeadline = Date.now() + 2000;
		while (Date.now() < rollbackDeadline && !fixtureState.evolutionRestored.includes("chg1")) await sleep(10);
		assert(fixtureState.evolutionRestored.includes("chg1"), "evolution: rollback should call restore-change");
	}
	if (tab === "memory") {
		assert(
			window.document.body.textContent.includes("喜欢简短回复") && window.document.body.textContent.includes("偏好"),
			"memory: entries missing",
		);
		const forgetButton = window.document.querySelector('button[aria-label="删除这条记忆"]');
		assert(forgetButton, "memory: delete button missing");
		forgetButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		forgetButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		await sleep(20);
		assert(fixtureState.memoryForgotten.includes("mem_1"), "memory: deleting should call self forget");
		assert(!window.document.body.textContent.includes("喜欢简短回复"), "memory: deleted entry should disappear");
		assert(
			window.document.body.textContent.includes("已学规则") &&
				window.document.body.textContent.includes("同事请求：查看公开数据") &&
				window.document.body.textContent.includes("部署前先看构建日志"),
			"memory: learned rules missing",
		);
		const revokeRule = window.document.querySelector('button[aria-label="撤销这条自动放行规则"]');
		assert(revokeRule, "memory: rule revoke button missing");
		revokeRule.click();
		const ruleDeadline = Date.now() + 2000;
		while (Date.now() < ruleDeadline && fixtureState.rulesRemoved.length === 0) await sleep(10);
		await sleep(20);
		assert(fixtureState.rulesRemoved.includes("approval:rule_1"), "memory: revoke should call self rules remove");
		assert(!window.document.body.textContent.includes("同事请求：查看公开数据"), "memory: revoked rule should disappear");
	}
	if (tab === "maintenance") {
		assert(
			window.document.body.textContent.includes("心情更新") &&
				window.document.body.textContent.includes("shui_save_mood") &&
				window.document.body.textContent.includes("心情更新完成"),
			"maintenance: entries missing",
		);
	}
	if (tab === "knowledge") {
		assert(window.document.body.textContent.includes("Agent 记忆"), "knowledge: Agent memory section missing");
		assert(window.document.body.textContent.includes("Claude Code"), "knowledge: Claude Code source missing");
		assert(window.document.body.textContent.includes("Codex"), "knowledge: Codex source missing");
	}

	if (process.env.TON_DOM_SCHEDULE_WATCH === "1") {
		const baselineDeadline = Date.now() + 2000;
		while (Date.now() < baselineDeadline && !window.localStorage.getItem("ton-schedule-watch")) await sleep(10);
		assert(window.localStorage.getItem("ton-schedule-watch"), "schedule watch: baseline should persist");
		assert(Number(module.TABS.schedule?.unseenCount?.() ?? 0) === 0, "schedule watch: baseline failures should not alert");
		fixtureState.scheduleLatestRunId = 11;
		fixtureState.scheduleLatestRunStatus = "error";
		fixtureState.scheduleLatestError = "gate exit 1";
		fixtureState.scheduleLatestRunAt = "2026-12-31T09:00:00+08:00";
		await module.TABS.schedule.watch();
		await sleep(20);
		assert(
			Number(module.TABS.schedule?.unseenCount?.() ?? 0) > 0,
			"schedule watch: gate failure should be recorded in background",
		);
		assert(
			Boolean(window.document.querySelector(".wb-schedule-dot:not([hidden])")),
			"schedule watch: gate failure should light the workbench hint",
		);
		fixtureState.scheduleLatestRunId = 10;
		fixtureState.scheduleLatestRunStatus = "ok";
		fixtureState.scheduleLatestError = null;
		fixtureState.scheduleLatestRunAt = "2026-12-30T09:00:00+08:00";
		await module.TABS.schedule.watch();
		await sleep(20);
		assert(
			Number(module.TABS.schedule?.unseenCount?.() ?? 0) === 0,
			"schedule watch: recovered gate failure should clear its unseen marker",
		);
		assert(
			!window.document.querySelector(".wb-schedule-dot:not([hidden])"),
			"schedule watch: recovered gate failure should hide the workbench hint",
		);
		fixtureState.scheduleLatestRunId = 12;
		fixtureState.scheduleLatestRunStatus = "failed";
		fixtureState.scheduleLatestError = "exit 2";
		fixtureState.scheduleLatestRunAt = "2026-12-31T10:00:00+08:00";
		await module.TABS.schedule.watch();
		await sleep(20);
		assert(
			Number(module.TABS.schedule?.unseenCount?.() ?? 0) > 0,
			"schedule watch: new failure should be recorded in background",
		);
		assert(
			Boolean(window.document.querySelector(".wb-schedule-dot:not([hidden])")),
			"schedule watch: background failure should light the workbench hint",
		);
	}
	for (const id of intervals.keys()) clearInterval(id);
	window.close();
	return visible.length;
}

async function runBubble() {
	const calls = [];
	const baseItem = {
		server: "ton-spc",
		stream: "chat",
		source_label: "微信",
		notify_by: "notify",
		urgency: "P2",
		why: "验证陈旧气泡不会重复派发",
		context: "测试",
		simple: false,
		primary: "act",
		observed_at: "2026-12-21T18:00:00+08:00",
	};
	const state = {
		items: [
			{
				id: "itm_bubble_1",
				server: "ton",
				stream: "notify",
				source_label: "通知",
				notify_by: "notify",
				urgency: "P2",
				state: "reported",
				title: "测试提醒",
				why: "验证气泡自动关闭",
				context: "测试",
				simple: true,
				primary: "done",
				observed_at: "2026-12-21T18:00:00+08:00",
			},
			{ ...baseItem, id: "itm_stale_done", state: "reported", title: "已经完成的任务" },
			{ ...baseItem, id: "itm_stale_working", state: "reported", title: "正在处理的任务" },
			{
				id: "itm_flow_progress",
				server: "ton",
				stream: "notify",
				source_label: "ton助理",
				notify_by: "notify",
				notify_kind: "progress",
				ref: "itm_parent_flow",
				flow_title: "流程进度测试",
				title: "流程进度测试",
				why: "正在处理中",
				urgency: "P3",
				state: "reported",
				simple: false,
				primary: "act",
				observed_at: "2026-12-21T18:00:00+08:00",
			},
		],
		mode: "edge",
		edge: "top",
		tail: 0.5,
		composited: true,
		phase: "shown",
		collapseMinutes: 10,
		p0MaxMinutes: 30,
	};
	const workingItem = { ...baseItem, id: "itm_stale_working", state: "working", title: "正在处理的任务" };
	const bubbleFixture = (command, payload) => {
		if (command === "ton") {
			const args = payload?.args ?? [];
			calls.push({ args });
			if (args[0] === "inbox") return { items: [workingItem] };
			if (args[0] === "act") {
				return {
					ok: true,
					action: "agent",
					result: "manual",
					message: "这个任务已经交给工作代理在跑（1 分钟前启动），没有重复派发。",
				};
			}
			return {};
		}
		if (command === "bubble_state") return state;
		if (command === "bubble_close") calls.push({ command });
		if (command === "open_panel") calls.push({ command, payload });
		return {};
	};
	const { window, intervals } = await bootPage("bubble.html", "http://localhost/bubble.html", bubbleFixture);
	assert(window.document.querySelectorAll("#cards .card").length === 4, "bubble: expected four cards");
	assert(window.document.body.textContent.includes("测试提醒"), "bubble: card title missing");
	const bubbleDoc = window.document;
	const bubbleCards = bubbleDoc.getElementById("cards");
	const cardsNav = bubbleDoc.getElementById("cards-nav");
	const cardsNavLabel = bubbleDoc.getElementById("cards-nav-label");
	const cardsPrev = bubbleDoc.getElementById("cards-prev");
	const cardsNext = bubbleDoc.getElementById("cards-next");
	assert(cardsNav && cardsNavLabel && cardsPrev && cardsNext, "bubble: card navigation controls missing");
	const hintCards = [...bubbleCards.children].filter((node) => node.classList.contains("card"));
	bubbleCards.classList.add("scrollable");
	Object.defineProperty(bubbleCards, "scrollHeight", { configurable: true, get: () => 816 });
	Object.defineProperty(bubbleCards, "clientHeight", { configurable: true, get: () => 300 });
	bubbleCards.getBoundingClientRect = () => ({
		top: 0,
		bottom: 300,
		left: 0,
		right: 320,
		width: 320,
		height: 300,
	});
	for (const [index, card] of hintCards.entries()) {
		card.getBoundingClientRect = () => {
			const top = 16 + index * 200 - bubbleCards.scrollTop;
			return { top, bottom: top + 200, left: 0, right: 320, width: 320, height: 200 };
		};
	}
	let hintScrollTop = null;
	bubbleCards.scrollTo = (options) => {
		hintScrollTop = options.top;
	};
	bubbleCards.dispatchEvent(new window.Event("scroll"));
	assert(
		!cardsNav.hidden && cardsNavLabel.textContent === "第 1 / 4 条" && cardsPrev.disabled && !cardsNext.disabled,
		`bubble: card nav should start at the first card (got ${cardsNavLabel.textContent})`,
	);
	cardsNext.click();
	assert(hintScrollTop === 208, `bubble: next should target the next card (got ${hintScrollTop})`);
	bubbleCards.scrollTop = hintScrollTop;
	bubbleCards.dispatchEvent(new window.Event("scroll"));
	assert(
		cardsNavLabel.textContent === "第 2 / 4 条" && !cardsPrev.disabled && !cardsNext.disabled,
		`bubble: card nav should advance with scrolling (got ${cardsNavLabel.textContent})`,
	);
	cardsPrev.click();
	assert(hintScrollTop === 0, `bubble: previous should target the previous card (got ${hintScrollTop})`);
	bubbleCards.scrollTop = hintScrollTop;
	bubbleCards.dispatchEvent(new window.Event("scroll"));
	assert(cardsNavLabel.textContent === "第 1 / 4 条" && cardsPrev.disabled, "bubble: card nav should return to first");
	bubbleDoc.dispatchEvent(
		new window.KeyboardEvent("keydown", { key: "PageDown", bubbles: true, cancelable: true }),
	);
	assert(hintScrollTop === 208, `bubble: PageDown should target the next card (got ${hintScrollTop})`);
	bubbleCards.scrollTop = hintScrollTop;
	bubbleCards.dispatchEvent(new window.Event("scroll"));
	bubbleDoc.dispatchEvent(
		new window.KeyboardEvent("keydown", { key: "PageUp", bubbles: true, cancelable: true }),
	);
	assert(hintScrollTop === 0, `bubble: PageUp should target the previous card (got ${hintScrollTop})`);
	let tallOffset = 0;
	const tallHeights = [520, 200, 200, 200];
	const tallOffsets = tallHeights.map((height) => {
		const current = tallOffset;
		tallOffset += height;
		return current;
	});
	Object.defineProperty(bubbleCards, "scrollHeight", { configurable: true, get: () => 16 + tallOffset + 16 });
	for (const [index, card] of hintCards.entries()) {
		card.getBoundingClientRect = () => {
			const top = 16 + tallOffsets[index] - bubbleCards.scrollTop;
			return { top, bottom: top + tallHeights[index], left: 0, right: 320, width: 320, height: tallHeights[index] };
		};
	}
	bubbleCards.scrollTop = 0;
	bubbleCards.dispatchEvent(new window.Event("scroll"));
	assert(cardsNavLabel.textContent === "第 1 / 4 条 · 0%", "bubble: tall card should show reading progress");
	cardsNext.click();
	assert(hintScrollTop === 244, `bubble: tall card should page within the card first (got ${hintScrollTop})`);
	bubbleCards.scrollTop = hintScrollTop;
	bubbleCards.dispatchEvent(new window.Event("scroll"));
	assert(
		cardsNavLabel.textContent === "第 1 / 4 条 · 100%" && cardsNext.disabled === false,
		"bubble: tall card should stay current while paging within it",
	);
	cardsNext.click();
	assert(hintScrollTop === 528, `bubble: next press should move to the next card (got ${hintScrollTop})`);
	bubbleDoc.dispatchEvent(
		new window.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
	);
	assert(hintScrollTop === 1152, `bubble: End should jump to the last card (got ${hintScrollTop})`);
	bubbleDoc.dispatchEvent(
		new window.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
	);
	assert(hintScrollTop === 0, `bubble: Home should jump to the first card (got ${hintScrollTop})`);
	bubbleCards.scrollTop = 0;
	bubbleCards.dispatchEvent(new window.Event("scroll"));
	const flowCard = window.document.querySelector('.card-flow[data-id="itm_flow_progress"]');
	assert(flowCard && !flowCard.textContent?.includes("null"), "bubble: flow card should not render null actions");
	const stopAction = flowCard?.querySelector('.actions button[aria-label="停止任务"]');
	assert(stopAction, "bubble: flow stop action missing");
	await sleep(20);
	assert(
		stopAction?.getAttribute("data-tip") === "停止任务" && !stopAction?.hasAttribute("title"),
		"bubble: button tooltip should use data-tip instead of native title",
	);
	stopAction?.dispatchEvent(new window.PointerEvent("pointerover", { bubbles: true }));
	const bubbleTip = window.document.querySelector(".bubble-tooltip");
	assert(
		bubbleTip && !bubbleTip.hidden && bubbleTip.textContent === "停止任务",
		"bubble: custom tooltip should appear on hover",
	);
	stopAction?.dispatchEvent(new window.PointerEvent("pointerout", { bubbles: true }));
	assert(bubbleTip?.hidden, "bubble: custom tooltip should hide on pointerout");
	stopAction?.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true }));
	assert(!bubbleTip?.hidden && bubbleTip.textContent === "停止任务", "bubble: tooltip should appear on keyboard focus");
	stopAction?.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true }));
	assert(bubbleTip?.hidden, "bubble: tooltip should hide on focusout");
	flowCard?.querySelector('.actions button[aria-label="看详情"]')?.click();
	const detailCalls = () =>
		calls.filter(
			(call) =>
				call.command === "open_panel" &&
				call.payload?.tab === "activity" &&
				call.payload?.focus === "itm_parent_flow",
		).length;
	assert(detailCalls() === 1, "bubble: detail action should open the panel focused on the original item");
	flowCard?.querySelector("h2")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	assert(detailCalls() === 2, "bubble: clicking the flow title should open the same detail view");
	// A stale card whose item is already gone from the inbox closes without ack/act.
	const doneCard = window.document.querySelector('#cards .card[data-id="itm_stale_done"]');
	doneCard.querySelector(".actions .act.primary").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	// A stale card whose item is working turns into the working state instead of dispatching again.
	const workingCard = window.document.querySelector('#cards .card[data-id="itm_stale_working"]');
	workingCard.querySelector(".actions .act.primary").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	await sleep(250);
	assert(
		!calls.some((call) => call.args?.[0] === "ack"),
		"bubble: stale 马上做 must not ack a completed or working item",
	);
	assert(
		calls.filter((call) => call.args?.[0] === "act").length === 1 &&
			calls.find((call) => call.args?.[0] === "act")?.args?.[1] === "itm_stale_working",
		"bubble: only the working item rechecks act; the completed item does not act",
	);
	assert(
		!window.document.querySelector('#cards .card[data-id="itm_stale_done"]'),
		"bubble: already-handled card should close",
	);
	assert(
		window.document.querySelector('#cards .card[data-id="itm_stale_working"] .actions .act.primary.working'),
		"bubble: working item should show the working button",
	);
	assert(
		window.document.body.textContent.includes("没有重复派发"),
		"bubble: working item should explain it is still running",
	);
	const timers = [...intervals.values()];
	assert(timers.length > 0, "bubble: idle-close timer missing");
	// Fast-forward past the 60s idle close. It must hide without `ton assistant skip`: skip clears
	// notified_at, so the daemon would re-notify the same item on every tick instead of respecting
	// the reminder cooldown.
	const realNow = Date.now;
	const base = realNow();
	Date.now = () => base + 61_000;
	try {
		for (const tick of timers) tick();
		await sleep(30);
	} finally {
		Date.now = realNow;
	}
	assert(
		calls.some((call) => call.command === "bubble_close"),
		"bubble: idle close should call bubble_close",
	);
	assert(
		!calls.some((call) => call.args?.[0] === "skip"),
		"bubble: idle close must not call skip (it would re-notify every tick)",
	);
	for (const id of intervals.keys()) clearInterval(id);
	window.close();
}

if (process.argv[2] === "--bubble") {
	try {
		await runBubble();
	} catch (error) {
		console.error(`desktop-ui-dom: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
	process.exit(0);
}

if (process.argv[2] === "--tab") {
	try {
		await runTab(process.argv[3]);
	} catch (error) {
		console.error(`desktop-ui-dom: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
	process.exit(0);
}

for (const tab of TABS) {
	execFileSync(process.execPath, [import.meta.filename, "--tab", tab], { stdio: "inherit" });
}
execFileSync(process.execPath, [import.meta.filename, "--tab", "overview"], {
	stdio: "inherit",
	env: { ...process.env, TON_DOM_MOMENT: "1" },
});
execFileSync(process.execPath, [import.meta.filename, "--tab", "chat"], {
	stdio: "inherit",
	env: { ...process.env, TON_DOM_CHAT_EMPTY: "1" },
});
execFileSync(process.execPath, [import.meta.filename, "--tab", "chat"], {
	stdio: "inherit",
	env: { ...process.env, TON_DOM_MOMENT: "1" },
});
execFileSync(process.execPath, [import.meta.filename, "--tab", "chat"], {
	stdio: "inherit",
	env: { ...process.env, TON_DOM_SCHEDULE_UNSEEN: "1" },
});
execFileSync(process.execPath, [import.meta.filename, "--tab", "activity"], {
	stdio: "inherit",
	env: { ...process.env, TON_DOM_SCHEDULE_WATCH: "1" },
});
execFileSync(process.execPath, [import.meta.filename, "--tab", "settings"], {
	stdio: "inherit",
	env: { ...process.env, TON_DOM_MCP_STOPPED: "1" },
});
execFileSync(process.execPath, [import.meta.filename, "--tab", "inbox"], {
	stdio: "inherit",
	env: { ...process.env, TON_DOM_FOCUS: "itm_dup" },
});
execFileSync(process.execPath, [import.meta.filename, "--tab", "inbox"], {
	stdio: "inherit",
	env: { ...process.env, TON_DOM_FOCUS: "itm_missing", TON_DOM_FOCUS_MISSING: "1" },
});
execFileSync(process.execPath, [import.meta.filename, "--bubble"], { stdio: "inherit" });
console.log(
	`desktop-ui-dom: all ${TABS.length} tabs boot and render (including autonomous moment overview and bubble idle close)`,
);
