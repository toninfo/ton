// Schedule tab: cron jobs backed by the desktop schedule command.

import { el, errorText, schedule, shortTime, workAgentName } from "../../common.js";
import { icon } from "../../icons.js";
import { cardHead, confirmIconButton, emptyState, field, iconButton } from "../../ui-kit.js";

/** Schedule form has unsaved text; background refresh must leave it alone. */
let scheduleDirty = false;
/** Jobs whose run output the reader has expanded; polling must not collapse them. */
const openRunDetails = new Set();
/** Current schedule DOM handles, so polling updates data in place instead of rebuilding the page. */
let scheduleView = null;

function scheduleStatusText(info) {
	return info
		? `共 ${info.jobs} 个任务，启用 ${info.enabled}，运行中 ${info.running} · 本小时模型调用 ${info.callsLastHour ?? 0}/${info.callCap ?? 20}`
		: "定时任务";
}

function executorLabel(executor) {
	return { auto: "自动", ton: "Ton Agent", work: workAgentName() }[executor] ?? "自动";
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

async function renderSchedule(ctx) {
	const [data, info] = await Promise.all([schedule(["list"]), schedule(["status"]).catch(() => null)]);
	const jobs = (data.jobs ?? []).filter((job) => !(job.one_shot && !job.enabled));
	let editing = null;

	const name = el("input", { type: "text", placeholder: "例如：每日早报" });
	const kind = el("select", {},
		el("option", { value: "prompt", text: "直发 prompt（最少 1 小时）" }),
		el("option", { value: "gated", text: "脚本前置（最少 1 分钟）" }),
	);
	const executor = el("select", {},
		el("option", { value: "auto", text: "自动" }),
		el("option", { value: "ton", text: "Ton Agent" }),
		el("option", { value: "work", text: workAgentName() }),
	);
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
	const kindField = field("类型", null, kind);
	const executorField = field("执行者", null, executor);
	const modeField = field("频率", null, mode);
	const dailyField = field("时间", null, time);
	const weeklyField = field("星期与时间", "例如 mon-fri 09:00", el("div.schedule-row", {}, days, weekTime));
	const everyField = field("间隔", "分钟需整除 60，小时需整除 24", every);
	const cronField = field("cron", "分 时 日 月 周；本地时区", cron);
	const promptField = field("prompt", "直发必填；脚本可覆盖", prompt);
	const cwdField = field("工作目录", "~ 会展开", cwd);
	const scriptField = field("前置脚本", "可执行文件；stdin JSON → stdout {send, prompt|reason}", script);
	const scriptArgsField = field("脚本参数（可选）", "每行一个参数，不经过 shell", scriptArgs);
	const scriptBlock = el("div.settings-grid", {}, scriptField, scriptArgsField);
	scriptArgsField.classList.add("wide");
	nameField.classList.add("wide");
	cwdField.classList.add("wide");
	cronField.classList.add("wide");
	const syncKind = () => {
		scriptBlock.hidden = kind.value !== "gated";
		if (kind.value === "gated" && mode.value === "every" && every.value === "2h") every.value = "1m";
		if (kind.value === "prompt" && mode.value === "every" && every.value === "1m") every.value = "2h";
	};
	kind.addEventListener("change", syncKind);
	syncKind();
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
	for (const input of [name, kind, executor, mode, time, weekTime, days, every, cron, prompt, cwd, script, scriptArgs]) {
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
			kindField,
			executorField,
			modeField,
			dailyField,
			weeklyField,
			everyField,
			cronField,
		),
		promptField,
		cwdField,
		scriptBlock,
		el(
			"div.card-foot",
			{},
			status,
			iconButton("x", "取消", () => {
				editing = null;
				scheduleDirty = false;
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
		if (kind.value === "prompt" && !prompt.value.trim()) {
			status.textContent = "直发任务的 prompt 不能为空";
			return;
		}
		if (kind.value === "gated" && !script.value.trim()) {
			status.textContent = "脚本前置任务需要脚本路径";
			return;
		}
		const args = [editing ? "update" : "add", who];
		if (editing && name.value.trim() && name.value.trim() !== editing) args.push("--name", name.value.trim());
		if (mode.value === "daily") args.push("--daily", time.value);
		else if (mode.value === "weekly") args.push("--weekly", `${days.value.trim()} ${weekTime.value}`);
		else if (mode.value === "every") args.push("--every", every.value.trim());
		else args.push("--cron", cron.value.trim());
		args.push("--kind", kind.value);
		args.push("--executor", executor.value);
		if (kind.value === "gated") {
			args.push("--script", script.value.trim());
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
		kind.value = job.kind === "gated" ? "gated" : "prompt";
		executor.value = job.executor ?? (job.work_agent ? "work" : "auto");
		script.value = job.script ?? "";
		scriptArgs.value = (job.script_args ?? []).join("\n");
		const parsed = scheduleModeOf(job.cron ?? "* * * * *");
		mode.value = parsed.mode;
		time.value = parsed.time ?? "09:00";
		weekTime.value = parsed.time ?? "09:00";
		days.value = parsed.days ?? "mon-fri";
		every.value = parsed.cron ?? "30m";
		cron.value = parsed.cron ?? job.cron ?? "";
		syncKind();
		syncMode();
		form.scrollIntoView({ behavior: "smooth", block: "start" });
	};

	const view = { cards: new Map(), statusLineText: null };
	scheduleView = view;
	const cards = jobs.map((job) => {
		const runState = job.last_status ? `${job.last_status} · ${shortTime(job.last_run_at)}` : "从未运行";
		const checked = job.last_checked_at
			? `上次检查 ${shortTime(job.last_checked_at)}${job.last_gate ? ` · ${job.last_gate}` : ""}`
			: "";
		const checkedTone = /error|fail|失败/i.test(job.last_gate ?? "") ? ".bad" : "";
		const frequencyVal = el("span.schedule-val", { text: job.summary ?? job.cron });
		const executorVal = el("span.schedule-val", { text: executorLabel(job.executor) });
		const nextVal = el("span.schedule-val", { text: shortTime(job.next_run_at) || "—" });
		const lastVal = el("span.schedule-val", { text: runState });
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
			executorVal,
			nextVal,
			lastVal,
			checkedVal,
			checkedRow,
			enabledBadge,
		});
		const output = el("pre.schedule-output", { hidden: !openRunDetails.has(job.id) });
		const detail = iconButton("list", "运行记录", async (event) => {
				event.currentTarget.disabled = true;
				const willOpen = output.hidden;
				try {
					const result = await schedule(["show", job.id, "--runs", "5"]);
					const runs = result.runs ?? [];
					output.textContent =
						runs.map((run) => `#${run.id} ${run.status} ${shortTime(run.started_at ?? run.claimed_at)}\n${run.output_tail ?? run.error ?? ""}`).join("\n\n") ||
						"没有运行记录";
					output.hidden = !willOpen;
					if (willOpen) openRunDetails.add(job.id);
					else openRunDetails.delete(job.id);
				} catch (error) {
					ctx.toast(`读取失败：${errorText(error)}`);
				} finally {
					event.currentTarget.disabled = false;
				}
		});
		const run = iconButton("play", "立即运行", async (event) => {
				event.currentTarget.disabled = true;
				try {
					await schedule(["run", job.id]);
					ctx.toast("已启动");
					setTimeout(() => void ctx.navigate("schedule"), 800);
				} catch (error) {
					ctx.toast(`启动失败：${errorText(error)}`);
					event.currentTarget.disabled = false;
				}
		}, "small.primary");
		const toggle = iconButton("power", job.enabled ? "停用" : "启用", async (event) => {
				event.currentTarget.disabled = true;
				try {
					await schedule([job.enabled ? "disable" : "enable", job.id]);
					await ctx.navigate("schedule");
				} catch (error) {
					ctx.toast(`失败：${errorText(error)}`);
					event.currentTarget.disabled = false;
				}
		});
		const remove = confirmIconButton("trash", "删除", async () => {
			try {
				await schedule(["remove", job.id]);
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
			el("div.schedule-field", {}, el("span.schedule-key", { text: "执行者" }), executorVal),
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
		form.hidden = false;
		scheduleDirty = true;
		form.scrollIntoView({ behavior: "smooth", block: "start" });
	};
	const newButton = el(
		"button.small.icon-button",
		{ type: "button", title: "新建任务", "aria-label": "新建任务", onclick: openForm },
		icon("plus", 14),
	);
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
			refs.executorVal.textContent = executorLabel(job.executor);
			refs.nextVal.textContent = shortTime(job.next_run_at) || "—";
			refs.lastVal.textContent = job.last_status
				? `${job.last_status} · ${shortTime(job.last_run_at)}`
				: "从未运行";
			const checked = job.last_checked_at
				? `上次检查 ${shortTime(job.last_checked_at)}${job.last_gate ? ` · ${job.last_gate}` : ""}`
				: "";
			const checkedTone = /error|fail|失败/i.test(job.last_gate ?? "") ? ".bad" : "";
			refs.checkedRow.hidden = !checked;
			refs.checkedVal.textContent = checked.replace(/^上次检查\s*/, "");
			refs.checkedVal.className = `schedule-val${checkedTone}`;
			refs.enabledBadge.className = `badge${job.enabled ? " ok" : " muted"}`;
			refs.enabledBadge.replaceChildren(el("span.badge-dot"), job.enabled ? "启用" : "停用");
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
	poll(ctx) {
		void refreshScheduleData(ctx);
	},
};
