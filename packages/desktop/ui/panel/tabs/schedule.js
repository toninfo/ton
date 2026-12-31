// Schedule tab: cron jobs backed by the desktop schedule command.

import { copyText, el, errorText, invoke, schedule, shortTime } from "../../common.js";
import { icon } from "../../icons.js";
import { cardHead, confirmIconButton, emptyState, field, iconButton } from "../../ui-kit.js";

/** Schedule form has unsaved text; background refresh must leave it alone. */
let scheduleDirty = false;
/** Jobs whose run output the reader has expanded; polling must not collapse them. */
const openRunDetails = new Set();
/** Current schedule DOM handles, so polling updates data in place instead of rebuilding the page. */
let scheduleView = null;
const UNSEEN_KEY = "ton-schedule-unseen";
const WATCH_KEY = "ton-schedule-watch";
const unseenFailures = new Map();
let scheduleFocusFailure = false;
let scheduleWatchRunning = false;

function loadUnseenFailures() {
	unseenFailures.clear();
	try {
		const raw = JSON.parse(localStorage.getItem(UNSEEN_KEY) || "{}");
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		for (const [jobId, value] of Object.entries(raw)) {
			if (!jobId || !Array.isArray(value)) continue;
			const ids = new Set(
				value.map((entry) => Number(entry)).filter((entry) => Number.isFinite(entry)),
			);
			if (ids.size > 0) unseenFailures.set(jobId, ids);
		}
	} catch {
		// Unseen state is best-effort.
	}
}

function persistUnseenFailures() {
	try {
		const data = {};
		for (const [jobId, ids] of unseenFailures) {
			if (ids.size > 0) data[jobId] = [...ids];
		}
		if (Object.keys(data).length === 0) localStorage.removeItem(UNSEEN_KEY);
		else localStorage.setItem(UNSEEN_KEY, JSON.stringify(data));
	} catch {
		// Unseen state is best-effort.
	}
}

function scheduleUnseenCount() {
	let count = 0;
	for (const ids of unseenFailures.values()) count += ids.size;
	return count;
}

function emitScheduleUnseen() {
	try {
		window.dispatchEvent(new CustomEvent("ton-schedule-unseen", { detail: { count: scheduleUnseenCount() } }));
	} catch {
		// Navigation indicators are optional.
	}
}

function addUnseenFailure(jobId, runId) {
	let ids = unseenFailures.get(jobId);
	if (!ids) {
		ids = new Set();
		unseenFailures.set(jobId, ids);
	}
	if (ids.has(runId)) return;
	ids.add(runId);
	persistUnseenFailures();
	emitScheduleUnseen();
}

function clearBackendUnseen(jobId, runId = null) {
	void invoke("schedule_unseen_clear", { jobId: jobId ?? null, runId }).catch(() => {});
}

function clearUnseenRun(jobId, runId) {
	const ids = unseenFailures.get(jobId);
	if (ids?.delete(runId)) {
		if (ids.size === 0) unseenFailures.delete(jobId);
		persistUnseenFailures();
		emitScheduleUnseen();
	}
	clearBackendUnseen(jobId, runId);
}

function clearUnseenFailures(jobId) {
	if (unseenFailures.delete(jobId)) {
		persistUnseenFailures();
		emitScheduleUnseen();
	}
	clearBackendUnseen(jobId, null);
}

function unseenRunIdsFor(jobId) {
	return unseenFailures.get(jobId) || new Set();
}

function readScheduleWatch() {
	try {
		const raw = localStorage.getItem(WATCH_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function isFailedRunStatus(status) {
	return status === "failed" || status === "error" || status === "timeout";
}

async function syncBackendUnseen() {
	try {
		const remote = await invoke("schedule_unseen");
		const failures = Array.isArray(remote?.failures) ? remote.failures : [];
		for (const failure of failures) {
			const jobId = typeof failure?.job_id === "string" ? failure.job_id : "";
			const runId = Number(failure?.run_id);
			if (jobId && Number.isFinite(runId)) addUnseenFailure(jobId, runId);
		}
	} catch {
		// Backend failure sync is best-effort.
	}
}

async function pollScheduleFailures() {
	if (scheduleWatchRunning) return;
	scheduleWatchRunning = true;
	try {
		await syncBackendUnseen();
		const data = await schedule(["list"]);
		const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
		const stored = readScheduleWatch();
		const firstRun = stored === null;
		const previous = stored ?? {};
		const next = {};
		for (const job of jobs) {
			if (!job?.id) continue;
			const runId = Number.isFinite(Number(job.last_run_id)) ? Number(job.last_run_id) : null;
			const status = typeof job.last_run_status === "string" ? job.last_run_status : null;
			const gateError = typeof job.last_error === "string" && /^gate(?:d)? /.test(job.last_error);
			const failed = isFailedRunStatus(status);
			const runAt = typeof job.last_run_at === "string" ? job.last_run_at : null;
			const earlier = previous[job.id];
			if (earlier && earlier.gateError && isFailedRunStatus(earlier.status) && earlier.runId !== null) {
				const stillSameGateFailure = gateError && failed && earlier.runId === runId;
				if (!stillSameGateFailure) clearUnseenRun(job.id, earlier.runId);
			}
			if (!firstRun && failed && runId !== null) {
				const runTime = Date.parse(runAt || "");
				const earlierTime = Date.parse(earlier?.runAt || "");
				const newer = !Number.isFinite(earlierTime) || !Number.isFinite(runTime) || runTime > earlierTime;
				const becameFailed = !earlier || (earlier.runId === runId ? !isFailedRunStatus(earlier.status) : newer);
				if (becameFailed) addUnseenFailure(job.id, runId);
			}
			next[job.id] = { runId, status, gateError, runAt };
		}
		try {
			localStorage.setItem(WATCH_KEY, JSON.stringify(next));
		} catch {
			// Background watch baselines are best-effort.
		}
	} catch {
		// Background watch retries on the next interval.
	} finally {
		scheduleWatchRunning = false;
	}
}

loadUnseenFailures();

function scheduleStatusText(info) {
	return info
		? `共 ${info.jobs} 个任务，启用 ${info.enabled}，运行中 ${info.running} · 本小时模型调用 ${info.callsLastHour ?? 0}/${info.callCap ?? 20}`
		: "定时任务";
}

function scheduleModeOf(cron) {
	const daily = /^(\d+) (\d+) \* \* \*$/.exec(cron);
	if (daily) return { mode: "daily", time: `${daily[2].padStart(2, "0")}:${daily[1].padStart(2, "0")}` };
	const weekly = /^(\d+) (\d+) \* \* ([\d,]+)$/.exec(cron);
	if (weekly) {
		const names = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
		const days = weekly[3].split(",").map((value) => names[Number(value)] ?? value).join(",");
		return { mode: "weekly", days, time: `${weekly[2].padStart(2, "0")}:${weekly[1].padStart(2, "0")}` };
	}
	return { mode: "cron", cron };
}

function nextRunLabel(value) {
	if (!value) return "—";
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return String(value);
	const now = new Date();
	const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const startTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const dayDiff = Math.round((startTarget - startToday) / 86400000);
	const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
	const dayPart =
		dayDiff === 0 ? `今天 ${clock}` : dayDiff === 1 ? `明天 ${clock}` : dayDiff === -1 ? `昨天 ${clock}` : shortTime(value);
	const minutes = Math.round((date.getTime() - now.getTime()) / 60000);
	if (minutes < 1) return `${dayPart}（即将）`;
	if (minutes < 60) return `${dayPart}（${minutes} 分钟后）`;
	if (minutes < 48 * 60) return `${dayPart}（${Math.round(minutes / 60)} 小时后）`;
	return dayPart;
}

function formatDuration(ms) {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const totalSeconds = Math.round(ms / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
}

function lastRunInfo(job) {
	if (!job.last_status) {
		if (job.kind === "gated" && job.last_checked_at) {
			const checked = shortTime(job.last_checked_at);
			return {
				text: "尚未触发",
				tone: "",
				title: checked ? `脚本检查未要求执行 · 最近检查 ${checked}` : "脚本检查未要求执行",
			};
		}
		return { text: "从未运行", tone: "", title: "" };
	}
	const parts = [job.last_status, shortTime(job.last_run_at)];
	const duration = Number(job.last_duration_ms);
	if (Number.isFinite(duration) && job.last_duration_ms !== null && job.last_duration_ms !== undefined) {
		parts.push(`耗时 ${formatDuration(duration)}`);
	}
	const failed = job.last_status === "failed" || job.last_status === "error";
	const error = job.last_error ? String(job.last_error).trim() : "";
	if (failed && error) parts.push(error.length > 60 ? `${error.slice(0, 59)}…` : error);
	const slow = !failed && Number.isFinite(duration) && duration >= 60_000;
	if (slow) parts.push("偏慢");
	return {
		text: parts.filter(Boolean).join(" · "),
		tone: failed ? " bad" : slow ? " slow" : "",
		title: error,
	};
}

async function renderSchedule(ctx) {
	const [data, info] = await Promise.all([schedule(["list"]), schedule(["status"]).catch(() => null)]);
	const jobs = (data.jobs ?? []).filter((job) => !(job.one_shot && !job.enabled));
	if (jobs.some((job) => unseenRunIdsFor(job.id).size > 0)) scheduleFocusFailure = true;
	let editing = null;

	const name = el("input", { type: "text", placeholder: "例如：每日早报" });
	const mode = el("select", {},
		el("option", { value: "daily", text: "每天" }),
		el("option", { value: "weekly", text: "每周" }),
		el("option", { value: "every", text: "每隔" }),
		el("option", { value: "cron", text: "自定义 cron" }),
	);
	const time = el("input", { type: "time", value: "09:00" });
	const weekTime = el("input", { type: "time", value: "09:00" });
	const days = el("input", { type: "text", placeholder: "mon-fri", value: "mon-fri" });
	const every = el("input", { type: "text", placeholder: "1h / 2h / 1m", value: "2h" });
	const cron = el("input", { type: "text", placeholder: "0 9 * * 1-5" });
	const prompt = el("textarea", { rows: "4", placeholder: "到点让 ton 做什么…" });
	const cwd = el("input", { type: "text", placeholder: "~ 或绝对路径", value: "~" });
	const script = el("input", { type: "text", placeholder: "/path/to/check.sh" });
	const scriptArgs = el("textarea", { rows: "2", placeholder: "每行一个参数（可选）" });
	const status = el("span.card-hint", { text: "" });
	const submit = el("button.primary.icon-button", { type: "submit", title: "保存", "aria-label": "保存" }, icon("save", 14));

	const nameField = field("名称", null, name);
	const modeField = field("频率", null, mode);
	const dailyField = field("时间", null, time);
	const weeklyField = field("星期与时间", "例如 mon-fri 09:00", el("div.schedule-row", {}, days, weekTime));
	const everyField = field("间隔", "分钟需整除 60，小时需整除 24", every);
	const cronField = field("cron", "分 时 日 月 周；本地时区", cron);
	const promptField = field("prompt", "有前置脚本时可留空", prompt);
	const cwdField = field("工作目录", "~ 会展开", cwd);
	const scriptField = field("前置脚本（可选）", "填了就按脚本前置运行；stdin JSON → stdout {send, prompt|reason}", script);
	const scriptArgsField = field("脚本参数（可选）", "每行一个参数，不经过 shell", scriptArgs);
	scriptArgsField.classList.add("wide");
	scriptField.classList.add("wide");
	nameField.classList.add("wide");
	cwdField.classList.add("wide");
	cronField.classList.add("wide");
	const advanced = el(
		"details.card-more.schedule-advanced",
		{},
		el("summary", { text: "高级选项" }),
		el("div.settings-grid", {}, cwdField, scriptField, scriptArgsField),
	);
	const syncScriptInterval = () => {
		if (mode.value !== "every") return;
		if (script.value.trim() && every.value === "2h") every.value = "1m";
		else if (!script.value.trim() && every.value === "1m") every.value = "2h";
	};
	script.addEventListener("input", syncScriptInterval);
	const syncMode = () => {
		for (const node of [dailyField, weeklyField, everyField, cronField]) node.hidden = true;
		const selected = mode.value;
		if (selected === "daily") dailyField.hidden = false;
		if (selected === "weekly") weeklyField.hidden = false;
		if (selected === "every") everyField.hidden = false;
		if (selected === "cron") cronField.hidden = false;
	};
	mode.addEventListener("change", syncMode);
	syncMode();
	for (const input of [name, mode, time, weekTime, days, every, cron, prompt, cwd, script, scriptArgs]) {
		input.addEventListener("input", () => {
			scheduleDirty = true;
		});
	}

	const form = el(
		"form.card.schedule-form",
		{ hidden: true },
		cardHead("clock", "新建 / 编辑定时任务"),
		el(
			"div.settings-grid",
			{},
			nameField,
			modeField,
			dailyField,
			weeklyField,
			everyField,
			cronField,
		),
		promptField,
		advanced,
		el(
			"div.card-foot",
			{},
			status,
			iconButton("x", "取消", () => {
				editing = null;
				scheduleDirty = false;
				advanced.open = false;
				form.reset();
				form.hidden = true;
			}),
			submit,
		),
	);
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const who = editing ?? name.value.trim();
		if (!who) {
			status.textContent = "名称不能为空";
			return;
		}
		const scriptPath = script.value.trim();
		const gated = Boolean(scriptPath);
		if (!gated && !prompt.value.trim()) {
			status.textContent = "直发任务的 prompt 不能为空";
			return;
		}
		const args = [editing ? "update" : "add", who];
		if (editing && name.value.trim() && name.value.trim() !== editing) args.push("--name", name.value.trim());
		if (mode.value === "daily") args.push("--daily", time.value);
		else if (mode.value === "weekly") args.push("--weekly", `${days.value.trim()} ${weekTime.value}`);
		else if (mode.value === "every") args.push("--every", every.value.trim());
		else args.push("--cron", cron.value.trim());
		args.push("--kind", gated ? "gated" : "prompt", "--executor", "auto", "--script", scriptPath);
		if (gated) {
			for (const arg of scriptArgs.value.split("\n").map((line) => line.trim()).filter(Boolean)) {
				args.push("--script-arg", arg);
			}
		}
		args.push("--prompt-file", "-", "--cwd", cwd.value.trim() || "~");
		submit.disabled = true;
		status.textContent = "保存中…";
		try {
			await schedule(args, prompt.value);
			scheduleDirty = false;
			editing = null;
			ctx.toast("定时任务已保存");
			await ctx.navigate("schedule");
		} catch (error) {
			status.textContent = `失败：${errorText(error)}`;
			submit.disabled = false;
		}
	});

	const edit = (job) => {
		editing = job.id;
		scheduleDirty = true;
		form.hidden = false;
		name.value = job.name;
		prompt.value = job.prompt ?? "";
		cwd.value = job.cwd ?? "~";
		script.value = job.script ?? "";
		scriptArgs.value = (job.script_args ?? []).join("\n");
		const parsed = scheduleModeOf(job.cron ?? "* * * * *");
		mode.value = parsed.mode;
		time.value = parsed.time ?? "09:00";
		weekTime.value = parsed.time ?? "09:00";
		days.value = parsed.days ?? "mon-fri";
		every.value = parsed.cron ?? "30m";
		cron.value = parsed.cron ?? job.cron ?? "";
		advanced.open = Boolean(job.script || (job.cwd && job.cwd !== "~"));
		syncMode();
		form.scrollIntoView({ behavior: "smooth", block: "start" });
	};

	const view = { cards: new Map(), statusLineText: null };
	scheduleView = view;
	const cards = jobs.map((job) => {
		const lastRun = lastRunInfo(job);
		const checked = job.last_checked_at
			? `上次检查 ${shortTime(job.last_checked_at)}${job.last_gate ? ` · ${job.last_gate}` : ""}`
			: "";
		const checkedTone = /error|fail|失败/i.test(job.last_gate ?? "") ? ".bad" : "";
		const frequencyVal = el("span.schedule-val", { text: job.summary ?? job.cron });
		const nextVal = el("span.schedule-val", {
			text: nextRunLabel(job.next_run_at),
			title: shortTime(job.next_run_at),
		});
		if (unseenRunIdsFor(job.id).size > 0) openRunDetails.add(job.id);
		const output = el("div.schedule-output", { hidden: !openRunDetails.has(job.id) });
		const runStatusById = new Map();
		let lastRunsSignature = "";
		let refreshingRuns = false;
		let runsLoaded = false;
		const runJobNow = async (button) => {
			if (button?.disabled) return;
			if (button) button.disabled = true;
			try {
				await schedule(["run", job.id]);
				clearUnseenFailures(job.id);
				ctx.toast("已启动");
				setTimeout(() => {
					if (ctx.current === "schedule") void ctx.navigate("schedule");
				}, 800);
			} catch (error) {
				ctx.toast(`启动失败：${errorText(error)}`);
				if (button) button.disabled = false;
			}
		};
		const runErrorSummary = (run) => {
			const error = String(run.error || "").trim();
			if (error) return error;
			const tail = String(run.error_tail || "").trim();
			if (tail) return tail.split(/\r?\n/).filter(Boolean).slice(-1)[0] || tail;
			if (run.status === "failed" || run.status === "error") {
				const out = String(run.output_tail || "").trim();
				return out.split(/\r?\n/).filter(Boolean).slice(-1)[0] || "运行失败";
			}
			return "";
		};
		const renderRunNodes = (runs) => {
			if (runs.length === 0) return [el("div.card-hint", { text: "没有运行记录" })];
			return runs.map((run) => {
				const duration = Number(run.duration_ms);
				const meta = [
					`#${run.id}`,
					run.status,
					shortTime(run.started_at ?? run.claimed_at),
					Number.isFinite(duration) ? `耗时 ${formatDuration(duration)}` : "",
				]
					.filter(Boolean)
					.join(" · ");
				const tail = String(run.output_tail || run.error_tail || run.error || "").trim();
				const summary = runErrorSummary(run);
				const actions = el("div.schedule-run-actions");
				if (summary) {
					actions.append(
						el("button.small", {
							type: "button",
							text: "复制错误",
							title: summary,
							onclick: async () => {
								const ok = await copyText(summary);
								ctx.toast(ok ? "已复制错误摘要" : "复制失败");
							},
						}),
					);
				}
				actions.append(
					el("button.small", {
						type: "button",
						text: "重跑",
						onclick: (event) => void runJobNow(event.currentTarget),
					}),
				);
				const marked = unseenRunIdsFor(job.id).has(run.id);
				return el(
					`div.schedule-run${marked ? ".is-new" : ""}`,
					{},
					el(
						"div.schedule-run-head",
						{},
						el("span", { text: meta }),
						marked
							? el("button.schedule-run-new", {
									type: "button",
									text: "新失败",
									title: "点击重跑这次运行",
									"aria-label": "重跑这次失败的运行",
									onclick: (event) => void runJobNow(event.currentTarget),
								})
							: null,
					),
					tail ? el("pre", { text: tail }) : null,
					actions,
				);
			});
		};
		const applyRuns = (runs, { force = false, announce = false } = {}) => {
			if (announce) {
				for (const run of runs) {
					const failed = isFailedRunStatus(run.status);
					const previous = runStatusById.get(run.id);
					if (failed && !isFailedRunStatus(previous)) addUnseenFailure(job.id, run.id);
				}
			}
			for (const run of runs) runStatusById.set(run.id, run.status);
			const signature = JSON.stringify(
				runs.map((run) => [run.id, run.status, run.duration_ms, run.output_tail, run.error_tail, run.error]),
			);
			if (!force && signature === lastRunsSignature) return;
			lastRunsSignature = signature;
			const scrollTop = output.scrollTop;
			output.replaceChildren(...renderRunNodes(runs));
			output.scrollTop = scrollTop;
			if (scheduleFocusFailure) {
				scheduleFocusFailure = false;
				const target = output.querySelector(".schedule-run.is-new");
				if (target) {
					requestAnimationFrame(() => {
						target.scrollIntoView?.({ behavior: "smooth", block: "center" });
						target.classList.add("focus-flash");
						setTimeout(() => target.classList.remove("focus-flash"), 1800);
					});
				}
			}
		};
		const refreshRuns = async () => {
			if (output.hidden || refreshingRuns) return;
			refreshingRuns = true;
			try {
				const result = await schedule(["show", job.id, "--runs", "5"]);
				applyRuns(result.runs ?? [], { announce: runsLoaded });
				runsLoaded = true;
			} catch {
				// Keep the current records; the next poll retries.
			} finally {
				refreshingRuns = false;
			}
		};
		const toggleRunDetails = async (button) => {
			if (button?.disabled) return;
			if (button) button.disabled = true;
			const willOpen = output.hidden;
			try {
				const result = await schedule(["show", job.id, "--runs", "5"]);
				applyRuns(result.runs ?? [], { force: true });
				runsLoaded = true;
				output.hidden = !willOpen;
				if (willOpen) openRunDetails.add(job.id);
				else openRunDetails.delete(job.id);
			} catch (error) {
				ctx.toast(`读取失败：${errorText(error)}`);
			} finally {
				if (button) button.disabled = false;
			}
		};
		const lastVal = el(
			`button.link.schedule-val${lastRun.tone}`,
			{
				type: "button",
				text: lastRun.text,
				title: [lastRun.title, "点击查看运行记录"].filter(Boolean).join(" · "),
				onclick: () => void toggleRunDetails(lastVal),
			},
		);
		const checkedVal = el(`span.schedule-val${checkedTone}`, { text: checked.replace(/^上次检查\s*/, "") });
		const enabledBadge = el(
			`span.badge.${job.enabled ? "ok" : "muted"}`,
			{},
			el("span.badge-dot"),
			job.enabled ? "启用" : "停用",
		);
		const checkedRow = el(
			"div.schedule-field.wide",
			{ hidden: !checked },
			el("span.schedule-key", { text: "上次检查" }),
			checkedVal,
		);
		view.cards.set(job.id, {
			frequencyVal,
			nextVal,
			lastVal,
			checkedVal,
			checkedRow,
			enabledBadge,
			refreshRuns,
		});
		const detail = iconButton("list", "运行记录", (event) => void toggleRunDetails(event.currentTarget));
		const run = iconButton("play", "立即运行", (event) => void runJobNow(event.currentTarget), "small.primary");
		const toggle = iconButton("power", job.enabled ? "停用" : "启用", async (event) => {
				event.currentTarget.disabled = true;
				try {
					await schedule([job.enabled ? "disable" : "enable", job.id]);
					if (job.enabled) clearUnseenFailures(job.id);
					await ctx.navigate("schedule");
				} catch (error) {
					ctx.toast(`失败：${errorText(error)}`);
					event.currentTarget.disabled = false;
				}
		});
		const remove = confirmIconButton("trash", "删除", async () => {
			try {
				await schedule(["remove", job.id]);
				clearUnseenFailures(job.id);
				await ctx.navigate("schedule");
			} catch (error) {
				ctx.toast(`删除失败：${errorText(error)}`);
			}
		});
		const head = cardHead("clock", job.name);
		head.append(
			el("span.spacer"),
			el("span.schedule-kind", { text: job.kind === "gated" ? "脚本前置" : "直发" }),
			enabledBadge,
		);
		const fields = el(
			"div.schedule-fields",
			{},
			el("div.schedule-field", {}, el("span.schedule-key", { text: "频率" }), frequencyVal),
			el("div.schedule-field", {}, el("span.schedule-key", { text: "下次运行" }), nextVal),
			el("div.schedule-field", {}, el("span.schedule-key", { text: "上次运行" }), lastVal),
			checkedRow,
		);
		return el(
			"section.card.schedule-card",
			{},
			head,
			fields,
			el("div.item-actions", {}, run, detail, iconButton("pencil", "编辑", () => edit(job)), toggle, remove),
			output,
		);
	});

	const statusLineText = el("span", { text: scheduleStatusText(info) });
	view.statusLineText = statusLineText;
	const openForm = () => {
		if (!editing) advanced.open = false;
		form.hidden = false;
		scheduleDirty = true;
		form.scrollIntoView({ behavior: "smooth", block: "start" });
	};
	const newButton = el(
		"button.small.icon-button",
		{ type: "button", title: "新建任务", "aria-label": "新建任务", onclick: openForm },
		icon("plus", 14),
	);
	for (const id of openRunDetails) void view.cards.get(id)?.refreshRuns?.();
	return [
		el("div.act-section.schedule-toolbar", {}, statusLineText, newButton),
		...(cards.length > 0 ? cards : [emptyState("clock", "还没有定时任务", "点 + 新建，或让 agent 用 ton schedule 创建。")]),
		form,
	];
}

async function refreshScheduleData(ctx) {
	if (ctx.current !== "schedule" || !scheduleView) return;
	const view = scheduleView;
	try {
		const [data, info] = await Promise.all([schedule(["list"]), schedule(["status"]).catch(() => null)]);
		if (ctx.current !== "schedule" || scheduleView !== view) return;
		const jobs = (data.jobs ?? []).filter((job) => !(job.one_shot && !job.enabled));
		if (jobs.length !== view.cards.size || jobs.some((job) => !view.cards.has(job.id))) {
			if (scheduleDirty || openRunDetails.size > 0) return;
			await ctx.navigate("schedule");
			return;
		}
		if (view.statusLineText) view.statusLineText.textContent = scheduleStatusText(info);
		for (const job of jobs) {
			const refs = view.cards.get(job.id);
			if (!refs) continue;
			refs.frequencyVal.textContent = job.summary ?? job.cron;
			refs.nextVal.textContent = nextRunLabel(job.next_run_at);
			refs.nextVal.title = shortTime(job.next_run_at);
			const lastRun = lastRunInfo(job);
			refs.lastVal.textContent = lastRun.text;
			refs.lastVal.className = `schedule-val${lastRun.tone}`;
			refs.lastVal.title = [lastRun.title, "点击查看运行记录"].filter(Boolean).join(" · ");
			const checked = job.last_checked_at
				? `上次检查 ${shortTime(job.last_checked_at)}${job.last_gate ? ` · ${job.last_gate}` : ""}`
				: "";
			const checkedTone = /error|fail|失败/i.test(job.last_gate ?? "") ? ".bad" : "";
			refs.checkedRow.hidden = !checked;
			refs.checkedVal.textContent = checked.replace(/^上次检查\s*/, "");
			refs.checkedVal.className = `schedule-val${checkedTone}`;
			refs.enabledBadge.className = `badge${job.enabled ? " ok" : " muted"}`;
			refs.enabledBadge.replaceChildren(el("span.badge-dot"), job.enabled ? "启用" : "停用");
			if (openRunDetails.has(job.id)) void refs.refreshRuns?.();
		}
	} catch {
		// Keep the current view; the next poll retries.
	}
}

export const scheduleTab = {
	label: "定时",
	title: "定时运行 ton 提示词",
	icon: "clock",
	render: renderSchedule,
	pollEvery: 15000,
	unseenCount: scheduleUnseenCount,
	watch() {
		return pollScheduleFailures();
	},
	poll(ctx) {
		void refreshScheduleData(ctx);
	},
};
