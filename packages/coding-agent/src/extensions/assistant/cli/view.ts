import chalk from "chalk";
import type { ModelUsage, SessionUsageReport } from "../../../core/session-usage.ts";
import type { EffectiveUsageLimit } from "../../../core/usage-limits.ts";
import { relativeZh } from "../../time.ts";
import type { SourceCheck } from "../sources/discover.ts";
import type { ItemView, TickOutput } from "../types.ts";

export const STATE_LABEL: Record<string, string> = {
	new: "待判断",
	reported: "待处理",
	working: "处理中",
	later: "稍后",
	muted: "已静默",
	done: "已完成",
	expired: "已过期",
	dropped: "不打扰",
	deleted: "已删除",
};

/** Why a bulk request left an id alone; used in the one-line human summary. */
const SKIP_LABEL: Record<string, string> = {
	unknown: "不存在",
	deleted: "已删除",
	duplicate: "重复",
	unchanged: "没有变化",
	closed: "已结束",
	waiting: "等待确认或回复",
	nothing_to_undo: "没有可撤销的批复",
	agent_running: "Agent 执行中",
	not_entry: "不是活动条目",
	running: "执行中",
};

export function skippedSuffix(skipped: readonly { id: string | number; reason: string }[]): string {
	if (skipped.length === 0) return "";
	const rows = skipped.map((row) => `${row.id}:${SKIP_LABEL[row.reason] ?? row.reason}`).join("，");
	return `，跳过 ${skipped.length} 项（${rows}）`;
}

export const NOTE_LABEL: Record<string, string> = {
	progress: "进行中",
	done: "已完成",
	blocked: "被卡住",
	failed: "失败",
	verifying: "等待验证",
	waiting_user: "等你回答",
};

const AGENT_STATUS_LABEL: Record<string, string> = {
	launched: "已启动",
	running: "运行中",
	progress: "进行中",
	done: "已完成",
	failed: "失败",
	blocked: "被卡住",
	closed: "已关闭",
	timeout: "超时未回报",
};

interface ActivityEntry {
	ts: string;
	trigger: "auto" | "manual";
	kind: "agent" | "draft";
	result: string;
	status: string | null;
	message: string;
	item: ItemView | null;
	notes: { ts: string; status: string; message: string }[];
}

export function formatActivity(output: Record<string, unknown>): string {
	const settings = output.settings as Record<string, unknown>;
	const summary = output.summary_24h as Record<
		string,
		{ total: number; ok: number; failed: number; attempts?: number; skipped?: number }
	>;
	const last = output.last_run as Record<string, unknown> | null;
	const entries = output.entries as ActivityEntry[];
	const lines = [
		`自动处理${settings.auto_handle ? "已开启" : "已关闭"} · 工作 Agent ${String(settings.coding_agent_label ?? settings.coding_agent)}${settings.paused_until ? ` · 暂停至 ${String(settings.paused_until).slice(5, 16).replace("T", " ")}` : ""}`,
		`近 24 小时：派发编码代理 ${summary.agent.total} 项（${summary.agent.attempts ?? summary.agent.total} 次，失败 ${summary.agent.failed}）· 预起草 ${summary.draft.total} 项（${summary.draft.attempts ?? summary.draft.total} 次，失败 ${summary.draft.failed}，跳过 ${summary.draft.skipped ?? 0}）`,
		last
			? `上一轮 #${String(last.id)} ${String(last.started_at).slice(5, 16).replace("T", " ")}：${String(last.reason ?? "")}`
			: "还没有运行记录",
	];
	if (entries.length === 0) return [...lines, "最近没有自动处理记录"].join("\n");
	for (const entry of entries) {
		const where = entry.item
			? `[${entry.item.urgency}] ${entry.item.source_label} · ${entry.item.title}`
			: "（事项已清理）";
		const status =
			entry.kind === "agent" && entry.status && entry.status !== "launched"
				? ` · ${AGENT_STATUS_LABEL[entry.status] ?? entry.status}`
				: "";
		lines.push(
			"",
			`${entry.ts.slice(11, 16)} ${entry.trigger === "manual" ? "手动" : "自动"} ${where} → ${entry.message}${status}`,
		);
		for (const note of entry.notes) {
			lines.push(`  回写 ${note.ts.slice(11, 16)} ${NOTE_LABEL[note.status] ?? note.status}：${note.message}`);
		}
	}
	return lines.join("\n");
}

export function formatItem(item: ItemView, now: Date, index?: number): string {
	const head = `${index === undefined ? "" : `${index + 1}. `}[${item.urgency}] ${item.source_label} · ${item.title}`;
	const meta = [
		STATE_LABEL[item.state] ?? item.state,
		item.context,
		relativeZh(new Date(item.observed_at), now),
		item.snooze_until ? `稍后至 ${item.snooze_until.slice(5, 16).replace("T", " ")}` : "",
		item.muted_until ? `静默至 ${item.muted_until.slice(5, 16).replace("T", " ")}` : "",
		item.close_reason ? `(${item.close_reason})` : "",
	]
		.filter(Boolean)
		.join(" · ");
	return [chalk.bold(head), item.why ? `   ${item.why}` : "", chalk.dim(`   ${meta}  ${item.id}`)]
		.filter(Boolean)
		.join("\n");
}

export function formatTick(output: TickOutput, now: Date): string {
	const probeLine = Object.entries(output.probes)
		.map(([source, probe]) =>
			probe.skipped
				? `${source}=跳过`
				: probe.ok
					? `${source}=${probe.candidates ?? 0}`
					: `${source}=失败(${probe.error ?? ""})`,
		)
		.join("  ");
	const lines = [
		`#${output.run_id} ${output.decision === "report" ? "上报" : "静默"}：${output.reason}`,
		chalk.dim(`探测 ${probeLine || "无"} · 模型调用 ${output.model_calls} 次 · 待处理 ${output.pending}`),
	];
	for (const [index, item] of (output.batch?.items ?? []).entries()) lines.push(formatItem(item, now, index));
	return lines.join("\n");
}

/** One data source as `doctor` and `contract check` print it. */
export interface DoctorSource {
	server: string;
	kind: "contract" | "zentao" | "kb";
	ok: boolean;
	skipped: boolean;
	ms: number;
	streams: string[];
	items: number;
	warnings: string[];
	error?: string;
	/** Zentao UI base derived from the server's MCP endpoint. */
	url?: string;
}

export function formatDoctor(report: Record<string, unknown>): string {
	const runtime = report.runtime as Record<string, unknown>;
	const counts = runtime.counts as Record<string, number>;
	const settings = report.settings as Record<string, unknown>;
	const sources = report.sources as { checks: DoctorSource[]; failed: { server: string; error: string }[] };
	const lines = [
		`${chalk.bold("ton doctor")} · v${String(report.version)} · ${String(report.source)}${report.commit ? ` · ${String(report.commit)}` : ""}`,
		`  binary      ${String(report.binary)}`,
		`  PATH ton    ${String(report.path_ton ?? "未找到")}${report.path_ton && !report.path_ton_matches ? chalk.yellow("  （与当前运行的二进制不同）") : ""}`,
		`  state       ${String(runtime.state_db)} · ${(Number(runtime.size_bytes) / 1024).toFixed(0)} KB · 待处理 ${counts.pending}（待处理 ${counts.reported} / 处理中 ${counts.working}）· 待判断 ${counts.new}`,
		`  settings    enabled=${settings.enabled ? "on" : "off"} autoHandle=${settings.auto_handle ? "on" : "off"} tick=${String(settings.tick_minutes)}m agent=${String(settings.coding_agent)}${settings.paused_until ? ` 暂停至 ${String(settings.paused_until).slice(5, 16).replace("T", " ")}` : ""}`,
	];
	for (const check of sources.checks) {
		const state = check.skipped
			? chalk.dim("跳过（未配置）")
			: check.ok
				? chalk.green(
						`ok ${check.ms}ms · ${check.items} 条${check.streams.length > 0 ? ` · ${check.streams.join(",")}` : ""}`,
					)
				: chalk.red(`失败 ${check.ms}ms · ${check.error ?? ""}`);
		lines.push(`  ${`${check.server} (${check.kind})`.padEnd(22)}${state}`);
		if (check.url) lines.push(`  ${"".padEnd(22)}${chalk.dim(check.url)}`);
		for (const warning of check.warnings) lines.push(`  ${"".padEnd(22)}${chalk.yellow(`! ${warning}`)}`);
	}
	for (const entry of sources.failed) {
		lines.push(`  ${entry.server.padEnd(22)}${chalk.red(`工具列表读取失败 · ${entry.error}`)}`);
	}
	if (sources.checks.length === 0 && sources.failed.length === 0) {
		lines.push(chalk.dim("  没有发现数据源（mcp.json 里没有启用任何 MCP 服务器）"));
	}
	return lines.join("\n");
}

/** `ton assistant usage --json` payload: session aggregation plus effective (settings/default) limits. */
export type UsagePayload = SessionUsageReport & {
	schema: 1;
	limits: EffectiveUsageLimit[];
	/** Global daily cost cap in USD; 0 means the token caps apply instead. */
	dailyCostLimit: number;
	assistant: { runs: number; model_calls: number };
};

export function formatTokens(value: number): string {
	return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatCost(value: number): string {
	if (value === 0) return "$0";
	if (value < 0.01) return `$${value.toFixed(4)}`;
	if (value < 1) return `$${value.toFixed(3)}`;
	return `$${value.toFixed(2)}`;
}

export function formatUsage(report: UsagePayload): string {
	const modelLine = (model: ModelUsage) =>
		[
			model.key.padEnd(30),
			`调用 ${formatTokens(model.calls)}`,
			`输入 ${formatTokens(model.input)}`,
			`输出 ${formatTokens(model.output)}`,
			`缓存读 ${formatTokens(model.cacheRead)}`,
			`合计 ${formatTokens(model.totalTokens)}`,
			formatCost(model.cost),
		].join("  ");
	const lines = [
		`${report.from} – ${report.to} · ${report.days} 天`,
		`总计：调用 ${formatTokens(report.totals.calls)} · tokens ${formatTokens(report.totals.totalTokens)} · 成本 ${formatCost(report.totals.cost)}`,
	];
	if (report.models.length === 0) lines.push("没有用量记录");
	else lines.push("", ...report.models.map(modelLine));
	const costLine =
		report.dailyCostLimit > 0
			? `今日成本上限：$${formatCost(report.today.totals.cost)} / $${report.dailyCostLimit.toFixed(2)}`
			: "今日成本上限：未设置（按分模型 tokens 上限）";
	const limits =
		report.limits.length > 0
			? `今日上限：${report.limits
					.map((entry) => {
						const used = report.today.models.find((model) => model.key === entry.key)?.totalTokens ?? 0;
						const origin = entry.source === "default" ? "（默认）" : "";
						return `${entry.key} ${formatTokens(used)}/${formatTokens(entry.limit)}${origin}`;
					})
					.join(" · ")}`
			: "今日上限：未设置";
	lines.push("", costLine, limits);
	if (report.assistant.model_calls > 0) {
		lines.push(`助理：${report.assistant.runs} 轮 · 模型调用 ${report.assistant.model_calls} 次`);
	}
	return lines.join("\n");
}

export function formatContractCheck(
	checks: readonly (SourceCheck | DoctorSource)[],
	failed: readonly { server: string; error: string }[],
): string {
	const lines: string[] = [];
	for (const check of checks) {
		const state =
			"skipped" in check && check.skipped
				? chalk.dim("跳过（未配置）")
				: check.ok
					? chalk.green(
							`ok ${check.ms}ms · ${check.items} 条${check.streams.length > 0 ? ` · ${check.streams.join(",")}` : ""}`,
						)
					: chalk.red(`失败 ${check.ms}ms · ${check.error ?? "未知错误"}`);
		lines.push(`${chalk.bold(check.server)} (${check.kind})  ${state}`);
		if (check.url) lines.push(chalk.dim(`  ${check.url}`));
		for (const warning of check.warnings) lines.push(chalk.yellow(`  ! ${warning}`));
	}
	for (const entry of failed) {
		lines.push(`${chalk.bold(entry.server)}  ${chalk.red(`工具列表读取失败 · ${entry.error}`)}`);
	}
	if (lines.length === 0) lines.push("没有发现数据源（mcp.json 里没有启用任何 MCP 服务器）");
	return lines.join("\n");
}
