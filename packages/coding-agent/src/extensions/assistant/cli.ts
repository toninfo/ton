/**
 * `ton assistant`: the proactive assistant's command line. The desktop shell and the TUI only use
 * these commands; this process is the only writer of state.db. Contract: docs/assistant/DESIGN.md §8.
 *
 * With `--json`, stdout carries one JSON line and nothing else; logs go to stderr.
 */

import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME, getPackageDir, VERSION } from "../../config.ts";
import {
	addLocalDays,
	collectSessionUsage,
	type ModelUsage,
	parseLocalDay,
	type SessionUsageReport,
	startOfLocalDay,
} from "../../core/session-usage.ts";
import { type EffectiveUsageLimit, resolveModelUsageLimits } from "../../core/usage-limits.ts";
import { CliArgs, makeOutput } from "../cli.ts";
import { formatLocalIso, parseTime, relativeZh, toStored, ulid } from "../time.ts";
import { CODING_AGENT_ORDER, detectCodingAgents, resolveCodingAgent } from "./agents.ts";
import { executeAutoItem, spawnDetachedAuto } from "./auto.ts";
import { enqueueBubble } from "./bubble-queue.ts";
import { loadMockFixture } from "./mock.ts";
import { createAssistantCompleter } from "./model.ts";
import { type AssistantModels, agnesKeyConfigured, loadModels, modelsPath, saveModels } from "./models.ts";
import {
	getIdentityPath,
	getPrefsPath,
	getProfileJsonPath,
	getProfileMarkdownPath,
	getSettingsPath,
	getStateDbPath,
} from "./paths.ts";
import {
	buildPortraitPrompt,
	loadPortraitState,
	portraitImagePath,
	portraitOverviewImagePath,
	portraitStatePath,
	refreshPortrait,
} from "./portrait.ts";
import { profileStatus, rollbackProfile, runProfileAnalysis, spawnDetachedProfileAnalysis } from "./profile/analyze.ts";
import { readIdentity, resetIdentity, writeIdentity } from "./profile/identity.ts";
import { listHistory, loadProfile, renderProfileMarkdown } from "./profile/store.ts";
import { runReview } from "./review.ts";
import { getSelfPath, loadSelf, renderSelfForPrompt } from "./self.ts";
import { runSelfReview, SELF_REVIEW_KEY } from "./self-review.ts";
import { AssistantError, AssistantService } from "./service.ts";
import { appendPref, defaultSettings, loadSettings, updateSettings, writePrefs, writeUsageLimits } from "./settings.ts";
import { checkSources, type SourceCheck } from "./sources/discover.ts";
import { KB_SERVER, probeKb } from "./sources/kb.ts";
import type { Actor } from "./store.ts";
import { listSuppressions, removeSuppression } from "./suppress.ts";
import { EXIT_FATAL, runTick } from "./tick.ts";
import {
	ACK_STATES,
	type AckState,
	type ActionKind,
	AGENT_NOTE_STATUSES,
	type AgentNoteStatus,
	type Candidate,
	type ItemView,
	type TickOutput,
	URGENCIES,
	type Urgency,
} from "./types.ts";
import { clip, isRecord } from "./util.ts";
import { verifyAgentItem } from "./verify.ts";
import { toView } from "./view.ts";

const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} assistant tick [--json] [--mock <file>] [--now <iso>] [--force] [--trigger <name>]
  ${APP_NAME} assistant inbox [--json] [--history [--limit <n>] [--offset <n>]]
  ${APP_NAME} assistant activity [--limit <n>] [--before <event_id>] [--json]
  ${APP_NAME} assistant flow <id> [--limit <n>] [--json]   同一任务的通知时间线
  ${APP_NAME} assistant ack <id...> [--state later|muted|done|working|reported] [--for <duration>] [--reason <text>]   (批量；一次最多 200 个)
  ${APP_NAME} assistant act <id> [--action reply_draft|open_zentao|open] [--hint <text>]
  ${APP_NAME} assistant approve <id> [--json]   (确认一次高风险操作并继续)
  ${APP_NAME} assistant reject <id> [--reason <text>] [--json]
  ${APP_NAME} assistant retry <id> [--json]     (重新运行编码代理任务)
  ${APP_NAME} assistant note <id> --status progress|done|blocked|failed|verifying|waiting_user --message <text> [--evidence <text>] [--approval] [--json]
  ${APP_NAME} assistant verify <id> [--json]   (验收工作 Agent 的 done 回报)
  ${APP_NAME} assistant answer <id> --text <回答>     (回答代理的提问并继续处理)
  ${APP_NAME} assistant logs <id> [--lines <n>] [--json]   (看自动任务的代理日志)
  ${APP_NAME} assistant auto <id> [--detach] [--json]   本地自动完成/准备一条事项
  ${APP_NAME} assistant notify --title <text> --body <text> [--context <text>] [--urgency P0|P1|P2|P3]
      [--key <id>] [--ref <text>] [--source <text>] [--untrusted] [--bubble] [--json]
  ${APP_NAME} assistant skip <id...>             (跳过本次气泡，下一轮轮询再提醒)
  ${APP_NAME} assistant suppress list|rm <id>    (查看/删除「不是我的事」抑制规则)
  ${APP_NAME} assistant beat <id>               (终端包装脚本每 5 分钟一次：编码代理还活着)
  ${APP_NAME} assistant dismiss <id>            (不是我的事：通知来源取消这条并归档卡片)
  ${APP_NAME} assistant delete <item|activity|run> <id...>   (批量删除；一次最多 200 个)
  ${APP_NAME} assistant status [--json]
  ${APP_NAME} assistant doctor [--json]        (also: ${APP_NAME} doctor)
  ${APP_NAME} assistant contract check [<server>] [--json]   (立即探测每个数据源)
  ${APP_NAME} assistant contract --schema [items|resolve]    (打印契约 JSON Schema)
  ${APP_NAME} assistant pause --for <30m|1h|today|tomorrow|duration>
  ${APP_NAME} assistant resume
  ${APP_NAME} assistant runs [--limit <n>] [--offset <n>] [--all] [--json]
  ${APP_NAME} assistant trace <id> [--json]
  ${APP_NAME} assistant stats [--days <n>] [--json]
  ${APP_NAME} assistant usage [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--days <n>] [--json]
  ${APP_NAME} assistant usage limits [show|set <json>] [--json]   (分模型 tokens 日上限)
  ${APP_NAME} assistant identity [show] | identity set --text <text>|--file <path> | identity reset
  ${APP_NAME} assistant profile [show] | status | analyze [--full] [--detach] [--json]
  ${APP_NAME} assistant profile history | rollback <id> | pause | resume
  ${APP_NAME} assistant self [show] | review [--json]
  ${APP_NAME} assistant models [show] | set key=value ... [--json]
  ${APP_NAME} assistant portrait [show] | prompt | refresh [--mood <text>] [--fresh] | data [--json]
  ${APP_NAME} assistant review [--auto] [--limit <n>] [--dry-run] [--json]   (逐条复查待办)
  ${APP_NAME} assistant agents [--refresh] [--json]   (检测本机工作 Agent)
  ${APP_NAME} assistant settings [--json]      (读 settings.json)
  ${APP_NAME} assistant settings set key=value ...   (如 zentao.taskDueHours=24)

Proactive assistant: every ~15 minutes the desktop shell runs \`tick\`, which probes every data source,
asks a cheap model whether anything is worth interrupting for, and returns a batch of cards.
Sources are auto-detected from mcp.json, no configuration: any MCP server exposing the
\`ton_assistant_items\` tool (contract: docs/assistant/CONTRACT.md) is a data source, a server with
Zentao's tools is parsed as Zentao, and ton's own archive knowledge base always takes part. Before
the cards are shown, ton already does what it can: Zentao items go to the coding agent (Claude Code
by default, which judges what it can do or prepare), and conversations or urgent mail get a ready
reply draft. Replies are never sent automatically.

Runtime files: ~/${CONFIG_DIR_NAME}/agent/assistant/ (settings.json, identity.md, profile/, state.db)

Exit codes: 0 ok, 1 fatal, 2 degraded (some source failed), 3 skipped (paused / quiet hours)
Durations: 30m, 2h, 3d, today, tonight, tomorrow`;

const HELP_HINT = chalk.dim(`Use "${APP_NAME} assistant --help" for usage.`);

export interface AssistantCommandOptions {
	cwd: string;
	agentDir: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
	/** Tests inject these. */
	service?: AssistantService;
}

type Spec = Record<string, "flag" | "value">;

function parse(args: string[], spec: Spec): CliArgs {
	return new CliArgs(args, spec, `\n${HELP_HINT}`);
}

function text(parsed: CliArgs, name: string): string | undefined {
	const value = parsed.values.get(name);
	return typeof value === "string" ? value : undefined;
}

function parseNow(parsed: CliArgs): Date {
	const raw = text(parsed, "now");
	if (raw === undefined) return new Date();
	const date = parseTime(raw);
	if (!date) throw new AssistantError(`invalid --now "${raw}"`);
	return date;
}

function parsePositiveInt(parsed: CliArgs, name: string, fallback: number): number {
	const raw = text(parsed, name);
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value <= 0) throw new AssistantError(`--${name} must be a positive integer`);
	return value;
}

function parseOffset(parsed: CliArgs): number {
	const raw = text(parsed, "offset");
	if (raw === undefined) return 0;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 0) throw new AssistantError("--offset must be a non-negative integer");
	return value;
}

/** `zentao.taskDueHours=24` → `{zentao: {taskDueHours: 24}}`，键必须存在于默认设置。 */
function settingsPatch(pairs: readonly string[], defaults: Record<string, unknown>): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	for (const pair of pairs) {
		const eq = pair.indexOf("=");
		if (eq <= 0) throw new AssistantError(`expected key=value, got "${pair}"`);
		const path = pair.slice(0, eq).split(".");
		const raw = pair.slice(eq + 1);
		let value: unknown;
		try {
			value = JSON.parse(raw);
		} catch {
			value = raw;
		}
		if (path.join(".") === "codingAgent" && !["auto", ...CODING_AGENT_ORDER].includes(String(value))) {
			throw new AssistantError(`codingAgent expects auto, ${CODING_AGENT_ORDER.join(", ")}`);
		}
		let base: Record<string, unknown> = defaults;
		let target = patch;
		for (const [index, key] of path.entries()) {
			const expected = base[key];
			if (expected === undefined)
				throw new AssistantError(`unknown setting "${path.slice(0, index + 1).join(".")}"`);
			if (index === path.length - 1) {
				const ok = Array.isArray(expected) ? Array.isArray(value) : typeof value === typeof expected;
				if (!ok)
					throw new AssistantError(
						`"${path.join(".")}" expects ${Array.isArray(expected) ? "a JSON array" : typeof expected}`,
					);
				target[key] = value;
				break;
			}
			if (!isRecord(expected)) throw new AssistantError(`"${path.slice(0, index + 1).join(".")}" is not a section`);
			base = expected;
			if (!isRecord(target[key])) target[key] = {};
			target = target[key] as Record<string, unknown>;
		}
	}
	return patch;
}

const STATE_LABEL: Record<string, string> = {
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
	nothing_to_undo: "没有可撤销的批复",
	agent_running: "Agent 执行中",
	not_entry: "不是活动条目",
	running: "执行中",
};

function skippedSuffix(skipped: readonly { id: string | number; reason: string }[]): string {
	if (skipped.length === 0) return "";
	const rows = skipped.map((row) => `${row.id}:${SKIP_LABEL[row.reason] ?? row.reason}`).join("，");
	return `，跳过 ${skipped.length} 项（${rows}）`;
}

const NOTE_LABEL: Record<string, string> = {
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

function formatActivity(output: Record<string, unknown>): string {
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

function formatItem(item: ItemView, now: Date, index?: number): string {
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

function formatTick(output: TickOutput, now: Date): string {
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

// doctor ---------------------------------------------------------------------

function realOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * PATH 上的 `ton` 可能是启动器脚本（例如指向本进程入口的 `ton-assistant-dev`），
 * 而不是同一个文件。只读前 64 KB 并有 `#!` 前缀才算脚本，避免把几亿字节的独立二进制读进内存。
 */
function launchesSameEntry(path: string, target: string): boolean {
	if (!target) return false;
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buffer = Buffer.alloc(65536);
		const read = readSync(fd, buffer, 0, buffer.length, 0);
		const head = buffer.subarray(0, read);
		if (head[0] !== 0x23 || head[1] !== 0x21) return false;
		const text = head.toString("utf8");
		return text.includes(target) || text.includes(realOrSelf(target));
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function gitCommit(): string | undefined {
	try {
		const out = spawnSync("git", ["-C", getPackageDir(), "rev-parse", "--short", "HEAD"], {
			encoding: "utf8",
			timeout: 3000,
		});
		if (out.status !== 0) return undefined;
		return out.stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** What `ton` resolves to on PATH, so a stale binary is visible instead of silently used. */
function pathTon(): string | undefined {
	try {
		const out = spawnSync("sh", ["-lc", "command -v ton"], { encoding: "utf8", timeout: 3000 });
		const line = (out.stdout ?? "").trim().split("\n")[0];
		return line || undefined;
	} catch {
		return undefined;
	}
}

/** One data source as `doctor` and `contract check` print it. */
interface DoctorSource {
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

function kbSourceCheck(agentDir: string, now: Date): DoctorSource {
	const kb = probeKb(agentDir, now);
	return {
		server: KB_SERVER,
		kind: "kb",
		ok: kb.ok && kb.skipped !== true,
		skipped: kb.skipped === true,
		ms: kb.ms,
		streams: kb.scope.map((entry) => entry.stream),
		items: kb.candidates.length,
		warnings: kb.warnings ?? [],
		...(kb.error ? { error: kb.error } : {}),
	};
}

async function doctorReport(service: AssistantService): Promise<Record<string, unknown>> {
	const settings = service.settings;
	const dbPath = getStateDbPath(service.agentDir);
	let dbBytes = 0;
	try {
		dbBytes = statSync(dbPath).size;
	} catch {
		dbBytes = 0;
	}
	const now = new Date();
	const pausedUntil = service.store.getCursor("paused_until");
	const onPath = pathTon();
	// Sources probe in parallel: each waits up to maxProbeMs, and the desktop gives `doctor` 20 s.
	const [{ checks, failed }, kb] = await Promise.all([
		checkSources(service.agentDir, service.mcp(), settings, now, settings.maxProbeMs),
		Promise.resolve(kbSourceCheck(service.agentDir, now)),
	]);
	const allChecks = [...checks.map((check) => ({ ...check, skipped: false })), kb];
	const contractOk = failed.length === 0 && allChecks.every((entry) => entry.ok || entry.skipped);
	return {
		schema: 1,
		version: VERSION,
		machine: hostname(),
		commit: gitCommit() ?? null,
		source: import.meta.url.includes("/src/") ? "source" : "compiled",
		binary: process.argv[1] ?? null,
		path_ton: onPath ?? null,
		path_ton_matches: onPath
			? realOrSelf(onPath) === realOrSelf(process.argv[1] ?? "") || launchesSameEntry(onPath, process.argv[1] ?? "")
			: false,
		runtime: {
			state_db: dbPath,
			size_bytes: dbBytes,
			counts: service.store.visibleCounts(),
		},
		settings: {
			enabled: settings.enabled,
			auto_handle: settings.autoHandle,
			tick_minutes: settings.tickMinutes,
			coding_agent: settings.codingAgent,
			coding_agent_label: resolveCodingAgent(settings.codingAgent).label,
			paused_until: pausedUntil ?? null,
		},
		contract: { schema: 1, ok: contractOk },
		sources: { checks: allChecks, failed },
	};
}

function formatDoctor(report: Record<string, unknown>): string {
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
type UsagePayload = SessionUsageReport & {
	schema: 1;
	limits: EffectiveUsageLimit[];
	/** Global daily cost cap in USD; 0 means the token caps apply instead. */
	dailyCostLimit: number;
	assistant: { runs: number; model_calls: number };
};

function formatTokens(value: number): string {
	return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatCost(value: number): string {
	if (value === 0) return "$0";
	if (value < 0.01) return `$${value.toFixed(4)}`;
	if (value < 1) return `$${value.toFixed(3)}`;
	return `$${value.toFixed(2)}`;
}

function formatUsage(report: UsagePayload): string {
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

/** Runs recorded in state.db; session files do not contain assistant triage calls. */
function assistantRunUsage(service: AssistantService, from: Date, to: Date): { runs: number; model_calls: number } {
	const end = addLocalDays(startOfLocalDay(to), 1).toISOString();
	const rows = service.store.runsSince(from).filter((run) => run.started_at < end);
	return {
		runs: rows.length,
		model_calls: rows.reduce((total, run) => total + run.model_calls, 0),
	};
}

/** The schema files of both contract tools, by `--schema` argument. */
const SCHEMA_FILES: Record<string, readonly string[]> = {
	items: ["ton-assistant-items.v1.request.schema.json", "ton-assistant-items.v1.response.schema.json"],
	resolve: ["ton-assistant-resolve.v1.request.schema.json", "ton-assistant-resolve.v1.response.schema.json"],
};

/**
 * The repo layout first (source checkouts), then the copy `copy-assets` puts in `dist/` so an
 * installed bundle can print the contract without the repo.
 */
function schemaDirs(): string[] {
	const base = getPackageDir();
	return [
		join(base, "../../docs/assistant/schemas"),
		join(base, "dist/assistant/schemas"),
		join(base, "docs/assistant/schemas"),
	];
}

function readSchema(name: string): unknown {
	const tried = schemaDirs().map((dir) => join(dir, name));
	for (const path of tried) {
		try {
			return JSON.parse(readFileSync(path, "utf8")) as unknown;
		} catch {
			// Try the next location.
		}
	}
	throw new AssistantError(`找不到 ${name}（查找过 ${tried.join("、")}）`);
}

function formatContractCheck(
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

/** `ton doctor`: the same report as `ton assistant doctor`. */
export async function runDoctorCommand(args: string[], options: AssistantCommandOptions): Promise<number> {
	return runAssistantCommand(["doctor", ...args], options);
}

export async function runAssistantCommand(args: string[], options: AssistantCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [command, ...rest] = args;
	if (command === undefined || command === "help" || command === "--help" || command === "-h") {
		log(HELP);
		return 0;
	}
	const json = rest.includes("--json");
	let service: AssistantService | undefined;
	try {
		service = options.service ?? new AssistantService({ agentDir: options.agentDir, cwd: options.cwd });
		for (const message of service.settingsErrors) error(`settings.json: ${message}`);
		return await dispatch(command, rest, service, log, json);
	} catch (caught) {
		const message = caught instanceof Error ? caught.message : String(caught);
		if (json) log(JSON.stringify({ schema: 1, error: message }));
		error(chalk.red(`Error: ${message}`));
		return caught instanceof AssistantError ? caught.exitCode : EXIT_FATAL;
	} finally {
		if (!options.service) await service?.close();
	}
}

async function dispatch(
	command: string,
	rest: string[],
	service: AssistantService,
	log: (line: string) => void,
	json: boolean,
): Promise<number> {
	const out = makeOutput(log, json);

	switch (command) {
		case "tick": {
			const parsed = parse(rest, {
				json: "flag",
				mock: "value",
				now: "value",
				force: "flag",
				trigger: "value",
			});
			const now = parseNow(parsed);
			const mockPath = text(parsed, "mock");
			const force = parsed.values.has("force");
			const trigger = text(parsed, "trigger") ?? (mockPath ? "mock" : "manual");
			if (mockPath === undefined) {
				const output = await service.tick(trigger, now, { force });
				out(output, () => formatTick(output, now));
				return output.exit_code;
			}
			// `--mock` replaces sources and triage: desktops and tests run without MCP or a model.
			const fixture = loadMockFixture(mockPath, now);
			const output = await runTick({
				agentDir: service.agentDir,
				store: service.store,
				settings: service.settings,
				now,
				trigger,
				force,
				probe: async () => [],
				snapshots: fixture.snapshots,
				completer: () => service.getCompleter(),
				mockTriage: fixture.triage,
			});
			out(output, () => formatTick(output, now));
			return output.exit_code;
		}
		case "inbox": {
			const parsed = parse(rest, { json: "flag", history: "flag", limit: "value", offset: "value", query: "value" });
			const now = new Date();
			if (parsed.values.has("history")) {
				const items = service.history(
					parsePositiveInt(parsed, "limit", 50),
					parseOffset(parsed),
					text(parsed, "query"),
				);
				out({ schema: 1, items }, () =>
					items.length === 0 ? "没有历史事项" : items.map((item) => formatItem(item, now)).join("\n"),
				);
				return 0;
			}
			const inbox = service.inbox(text(parsed, "query"));
			out(inbox, () => {
				const { counts } = inbox;
				const quiet = [counts.later ? `稍后 ${counts.later}` : "", counts.muted ? `静默 ${counts.muted}` : ""]
					.filter(Boolean)
					.join(" · ");
				const header = `待办 ${counts.open}${quiet ? `（${quiet}）` : ""}${counts.new ? ` · 待判断 ${counts.new}` : ""}`;
				if (inbox.items.length === 0) return `${header}\n没有待办`;
				return [header, ...inbox.items.map((item, index) => formatItem(item, now, index))].join("\n");
			});
			return 0;
		}
		case "flow": {
			const parsed = parse(rest, { json: "flag", limit: "value" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant flow <id> [--limit <n>] [--json]`);
			const flow = service.flow(ref, parsePositiveInt(parsed, "limit", 20));
			out(flow, () => {
				const entries = flow.entries as { ts: string; title: string }[];
				return [
					`流程 ${String(flow.flow_title)}`,
					...entries.map((entry) => `${entry.ts.slice(11, 19)} ${entry.title}`),
				].join("\n");
			});
			return 0;
		}
		case "activity": {
			const parsed = parse(rest, {
				json: "flag",
				limit: "value",
				before: "value",
				query: "value",
				kind: "value",
				trigger: "value",
				hours: "value",
			});
			const before = text(parsed, "before") === undefined ? undefined : parsePositiveInt(parsed, "before", 1);
			const kindText = text(parsed, "kind");
			if (kindText !== undefined && kindText !== "agent" && kindText !== "draft") {
				throw new AssistantError("--kind must be agent or draft");
			}
			const triggerText = text(parsed, "trigger");
			if (triggerText !== undefined && triggerText !== "auto" && triggerText !== "manual") {
				throw new AssistantError("--trigger must be auto or manual");
			}
			const activity = service.activity(
				new Date(),
				parsePositiveInt(parsed, "limit", 30),
				before,
				text(parsed, "query"),
				{
					kind: kindText as "agent" | "draft" | undefined,
					trigger: triggerText as "auto" | "manual" | undefined,
					hours: text(parsed, "hours") === undefined ? undefined : parsePositiveInt(parsed, "hours", 1),
				},
			);
			out(activity, () => formatActivity(activity));
			return 0;
		}
		case "ack": {
			const parsed = parse(rest, {
				json: "flag",
				state: "value",
				for: "value",
				reason: "value",
				actor: "value",
				now: "value",
			});
			const refs = [...new Set(parsed.positionals)];
			const now = parseNow(parsed);
			const actorText = text(parsed, "actor") ?? "user";
			if (!["user", "desktop", "tui"].includes(actorText))
				throw new AssistantError("--actor must be user, desktop or tui");
			const actor = actorText as Actor;
			if (refs.length === 0) throw new AssistantError(`Usage: ${APP_NAME} assistant ack <id...> [--state ...]`);
			const stateText = text(parsed, "state") ?? "done";
			if (!ACK_STATES.includes(stateText as AckState)) {
				throw new AssistantError(`--state must be one of ${ACK_STATES.join(", ")}`);
			}
			const result = await service.ackMany(refs, {
				state: stateText as AckState,
				for: text(parsed, "for"),
				reason: text(parsed, "reason"),
				actor,
				now,
			});
			out({ schema: 1, ok: true, ...result }, () => {
				const item = result.acked.length === 1 && result.skipped.length === 0 ? result.acked[0] : undefined;
				const head = item
					? `${STATE_LABEL[item.state] ?? item.state}：${item.title}`
					: `已处理 ${result.acked.length} 项${skippedSuffix(result.skipped)}`;
				return [head, ...result.notes].join("\n");
			});
			return 0;
		}
		case "skip": {
			const parsed = parse(rest, { json: "flag", actor: "value", now: "value" });
			const refs = [...new Set(parsed.positionals)];
			if (refs.length === 0) throw new AssistantError(`Usage: ${APP_NAME} assistant skip <id...>`);
			const now = parseNow(parsed);
			const actorText = text(parsed, "actor") ?? "user";
			if (!["user", "desktop", "tui"].includes(actorText)) {
				throw new AssistantError("--actor must be user, desktop or tui");
			}
			const actor = actorText as Actor;
			const skipped: string[] = [];
			for (const ref of refs) {
				const item = service.store.getItem(ref);
				if (!item) continue;
				// Forget the notification mark so the next tick batches it again instead of waiting
				// out the 24h cooldown. The inbox state is unchanged.
				service.store.updateItem(item.id, { notified_at: null });
				service.store.event({ now, actor, action: "bubble_skip", itemId: item.id });
				skipped.push(item.id);
			}
			out({ schema: 1, ok: true, skipped }, () => `已跳过 ${skipped.length} 项的本次提醒，下一轮重新判断`);
			return 0;
		}
		case "act": {
			const parsed = parse(rest, { json: "flag", action: "value", hint: "value" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant act <id> [--action ...]`);
			const action = text(parsed, "action");
			if (action !== undefined && !["reply_draft", "open_zentao", "open"].includes(action)) {
				throw new AssistantError("--action must be reply_draft, open_zentao or open");
			}
			const result = await service.act(ref, action as ActionKind | undefined, new Date(), text(parsed, "hint"));
			out({ schema: 1, ...result }, () => [result.message, result.text ?? ""].filter(Boolean).join("\n\n"));
			return result.ok ? 0 : 1;
		}
		case "approve": {
			const parsed = parse(rest, { json: "flag", actor: "value" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant approve <id> [--json]`);
			const actorText = text(parsed, "actor") ?? "user";
			if (!["user", "desktop", "tui"].includes(actorText)) {
				throw new AssistantError("--actor must be user, desktop or tui");
			}
			const result = await service.approve(ref, new Date(), actorText as Actor);
			out(result, () => String(result.message ?? "已确认并继续执行"));
			return result.ok ? 0 : 1;
		}
		case "reject": {
			const parsed = parse(rest, { json: "flag", reason: "value", actor: "value" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant reject <id> [--reason <text>]`);
			const actorText = text(parsed, "actor") ?? "user";
			if (!["user", "desktop", "tui"].includes(actorText)) {
				throw new AssistantError("--actor must be user, desktop or tui");
			}
			const result = service.reject(ref, text(parsed, "reason") ?? "", new Date(), actorText as Actor);
			out(result, () => `已拒绝：${String(result.message ?? "")}`);
			return 0;
		}
		case "retry": {
			const parsed = parse(rest, { json: "flag", actor: "value" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant retry <id> [--json]`);
			const actorText = text(parsed, "actor") ?? "user";
			if (!["user", "desktop", "tui"].includes(actorText)) {
				throw new AssistantError("--actor must be user, desktop or tui");
			}
			const result = await service.retry(ref, new Date(), actorText as Actor);
			out(result, () => String(result.message ?? "已重新运行"));
			return result.ok ? 0 : 1;
		}
		case "dismiss": {
			const parsed = parse(rest, { json: "flag" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant dismiss <id>`);
			const result = await service.ack(ref, { state: "done", reason: "not_mine", now: new Date(), actor: "user" });
			out({ schema: 1, ok: true, ...result }, () =>
				[`已标为「不是我的事」：${result.item.title}`, result.note ?? ""].filter(Boolean).join("\n"),
			);
			return 0;
		}
		case "suppress": {
			const parsed = parse(rest, { json: "flag" });
			const [action, ref] = parsed.positionals;
			if (action === "list") {
				const rules = listSuppressions(service.agentDir);
				out({ schema: 1, rules }, () =>
					rules.length === 0
						? "没有抑制规则"
						: rules
								.map(
									(rule) =>
										`${rule.id}  ${rule.source}${rule.repo ? ` ${rule.repo}` : ""}${rule.workflow ? ` ${rule.workflow}` : ""}${rule.peer ? ` ${rule.peer}` : ""}  ${rule.note ?? ""}`,
								)
								.join("\n"),
				);
				return 0;
			}
			if (action === "rm" && ref) {
				const removed = removeSuppression(service.agentDir, ref);
				if (!removed) throw new AssistantError(`no suppression "${ref}"`);
				out({ schema: 1, ok: true, removed }, () => `已删除抑制规则：${removed.id}`);
				return 0;
			}
			throw new AssistantError(`Usage: ${APP_NAME} assistant suppress list | rm <id>`);
		}
		case "delete": {
			const parsed = parse(rest, { json: "flag", actor: "value" });
			const [kind, ...rawIds] = parsed.positionals;
			if (!kind || rawIds.length === 0) {
				throw new AssistantError(
					`Usage: ${APP_NAME} assistant delete <item|activity|run> <id...> [--actor user|desktop|tui]`,
				);
			}
			if (!["item", "activity", "run"].includes(kind)) {
				throw new AssistantError(`unknown delete kind "${kind}" (expected item, activity or run)`);
			}
			const actorText = text(parsed, "actor") ?? "user";
			if (!["user", "desktop", "tui"].includes(actorText)) {
				throw new AssistantError("--actor must be user, desktop or tui");
			}
			const ids = [...new Set(rawIds)];
			const now = new Date();
			let result: { deleted: (string | number)[]; skipped: { id: string | number; reason: string }[] };
			if (kind === "item") {
				result = service.deleteItems(ids, now, actorText as Actor);
			} else {
				const numeric = ids.map((id) => {
					if (!/^\d+$/.test(id)) throw new AssistantError(`${kind} id must be a positive integer, got "${id}"`);
					return Number(id);
				});
				result =
					kind === "activity"
						? service.deleteActivityEvents(numeric, now, actorText as Actor)
						: service.deleteRuns(numeric, now);
			}
			out(
				{ schema: 1, ok: true, ...result },
				() => `已删除 ${result.deleted.length} 项${skippedSuffix(result.skipped)}`,
			);
			return 0;
		}
		case "auto": {
			const parsed = parse(rest, { json: "flag", detach: "flag" });
			const ref = parsed.positionals[0];
			if (!ref) throw new AssistantError("Usage: ton assistant auto <item-id> [--detach]");
			if (parsed.flag("detach")) {
				spawnDetachedAuto(service.agentDir, ref);
				out({ started: ref }, () => `已开始自动处理 ${ref}`);
				return 0;
			}
			const result = await executeAutoItem(service.agentDir, ref);
			out({ auto: { item: ref, ...result } }, () => `${ref} ${result.status}`);
			return result.ok ? 0 : 1;
		}
		case "notify": {
			const parsed = parse(rest, {
				json: "flag",
				title: "value",
				body: "value",
				context: "value",
				urgency: "value",
				key: "value",
				ref: "value",
				source: "value",
				kind: "value",
				untrusted: "flag",
				bubble: "flag",
			});
			const title = text(parsed, "title")?.trim();
			const body = text(parsed, "body")?.trim();
			if (!title || !body) throw new AssistantError("--title and --body are required");
			let urgency = (text(parsed, "urgency") ?? "P2") as Urgency;
			if (!URGENCIES.includes(urgency)) throw new AssistantError(`--urgency must be one of ${URGENCIES.join(", ")}`);
			// Third-party text cannot escalate itself to the P0 bypass path.
			if (parsed.values.has("untrusted") && (urgency === "P0" || urgency === "P1")) urgency = "P2";
			const now = new Date();
			const suppliedKey = text(parsed, "key")?.trim();
			const itemKey = suppliedKey ? `user:${clip(suppliedKey, 80)}` : `notify:${ulid(now)}`;
			const existing = service.store.findByKey("ton", "notify", itemKey);
			if (existing) {
				if (
					existing.state === "new" ||
					existing.state === "reported" ||
					existing.state === "working" ||
					existing.state === "later" ||
					existing.state === "muted"
				) {
					const held = service.settings.enabled === false ? "assistant disabled" : undefined;
					out(
						{ id: existing.id, title: existing.title, why: existing.why, state: existing.state, held },
						() => `已在收件箱：${existing.title}`,
					);
					return 0;
				}
				throw new AssistantError(`notify key already used: ${suppliedKey}`);
			}
			const ref = text(parsed, "ref") ?? "";
			const referenced = ref ? service.store.resolveItemId(ref) : undefined;
			const candidate: Candidate = {
				id: itemKey,
				server: "ton",
				stream: "notify",
				itemKey,
				title: clip(title, 60),
				context: clip(text(parsed, "context") ?? "通知", 80),
				urgencyHint: urgency,
				observedAt: toStored(now),
				suggested: "none",
				payload: {
					why: clip(body, 300),
					type: "notify",
					body: clip(body, 2000),
					source: text(parsed, "source") ?? "notify",
					ref: ref || null,
					kind: text(parsed, "kind") ?? "notice",
					flow_title: referenced?.title ?? "",
					ref_needs_approval: referenced?.needs_approval === 1,
					ref_needs_answer: referenced?.needs_answer === 1,
					untrusted: parsed.values.has("untrusted"),
				},
			};
			const item = service.store.insertItem(candidate, now);
			service.store.updateItem(item.id, { why: clip(body, 300), reported_at: toStored(now) });
			service.store.setState(item.id, { to: "reported", now, actor: "system", reason: "notify" });
			const view = toView(service.store.getItem(item.id) ?? item);
			// `--bubble` writes a queue file the desktop presents; the item stays clickable.
			if (parsed.values.has("bubble") && service.settings.enabled) {
				enqueueBubble(service.agentDir, view);
			}
			const held = service.settings.enabled === false ? "assistant disabled" : undefined;
			const result = { id: item.id, title: item.title, why: clip(body, 300), state: "reported", held };
			out(result, () => `已加入收件箱：${item.title}`);
			return 0;
		}
		case "note": {
			const parsed = parse(rest, {
				json: "flag",
				status: "value",
				message: "value",
				evidence: "value",
				wrapper: "flag",
				approval: "flag",
			});
			const [ref] = parsed.positionals;
			if (!ref) {
				throw new AssistantError(
					`Usage: ${APP_NAME} assistant note <id> --status ${AGENT_NOTE_STATUSES.join("|")} --message <text> [--evidence <text>] [--approval]`,
				);
			}
			const status = text(parsed, "status");
			if (!status || !(AGENT_NOTE_STATUSES as readonly string[]).includes(status)) {
				throw new AssistantError(`--status must be one of ${AGENT_NOTE_STATUSES.join(", ")}`);
			}
			const message = text(parsed, "message");
			if (!message?.trim()) throw new AssistantError("--message is required");
			const result = service.note(
				ref,
				{
					status: status as AgentNoteStatus,
					message,
					evidence: text(parsed, "evidence"),
					wrapper: parsed.values.get("wrapper") === true,
					approval: parsed.values.get("approval") === true,
				},
				new Date(),
			);
			out(result, () =>
				[`已回写（${NOTE_LABEL[result.status] ?? result.status}）：${result.item.title}`, result.message].join(
					"\n",
				),
			);
			return 0;
		}
		case "verify": {
			const parsed = parse(rest, { json: "flag" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant verify <id>`);
			const result = await verifyAgentItem(service.agentDir, ref);
			out({ schema: 1, item: ref, ...result }, () =>
				result.checked
					? `验收：${result.verdict}${result.reason ? ` · ${result.reason}` : ""}`
					: "没有需要验收的 done 回报",
			);
			return 0;
		}
		case "logs": {
			const parsed = parse(rest, { json: "flag", lines: "value" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant logs <id> [--lines <n>]`);
			const item = service.requireItem(ref);
			const path = join(service.agentDir, "assistant", "auto", `${item.id}.log`);
			const count = parsePositiveInt(parsed, "lines", 100);
			let tailText = "";
			try {
				tailText = readFileSync(path, "utf8").split("\n").slice(-count).join("\n");
			} catch {
				throw new AssistantError(`还没有日志：${path}`);
			}
			out({ schema: 1, item: item.id, path, text: tailText }, () => tailText);
			return 0;
		}
		case "answer": {
			const parsed = parse(rest, { json: "flag", text: "value" });
			const [ref] = parsed.positionals;
			const answer = text(parsed, "text");
			if (!ref || !answer?.trim())
				throw new AssistantError(`Usage: ${APP_NAME} assistant answer <id> --text <回答>`);
			const result = service.answer(ref, answer, new Date());
			out({ schema: 1, ok: true, ...result }, () => `已记录回答，继续处理：${result.item.title}`);
			return 0;
		}
		case "beat": {
			const parsed = parse(rest, { json: "flag" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant beat <id>`);
			const result = service.beat(ref, new Date());
			out(result, () => `已记录心跳：${result.item.title}`);
			return 0;
		}
		case "status": {
			parse(rest, { json: "flag" });
			const now = new Date();
			const status = await service.status(now);
			out(status, () => {
				const counts = status.counts as Record<string, number>;
				const last = status.last_run as Record<string, unknown> | null;
				const health = status.health as Record<string, { enabled: boolean; failing: number }>;
				return [
					`${status.enabled ? "已启用" : "已停用"}`,
					status.paused_until ? `暂停至 ${String(status.paused_until)}` : "",
					status.quiet_now ? "当前在静默时段" : "",
					`待处理 ${counts.pending} · 稍后 ${counts.later} · 已静默 ${counts.muted} · 今日已提醒 ${String(status.notified_today)}${Number(status.daily_cap) > 0 ? `/${String(status.daily_cap)}` : ""}`,
					`数据源：${Object.entries(health)
						.map(
							([source, entry]) =>
								`${source}${entry.enabled ? (entry.failing ? ` 失败${entry.failing}轮` : " 正常") : " 关闭"}`,
						)
						.join("，")}`,
					last
						? `上一轮 #${String(last.id)} ${String(last.started_at)}：${String(last.reason ?? "")}`
						: "还没有运行过",
					chalk.dim(`settings: ${getSettingsPath(service.agentDir)}`),
					chalk.dim(`identity: ${getIdentityPath(service.agentDir)}`),
					chalk.dim(`profile:  ${getProfileJsonPath(service.agentDir)}`),
					chalk.dim(`state:    ${getStateDbPath(service.agentDir)}`),
				]
					.filter(Boolean)
					.join("\n");
			});
			return 0;
		}
		case "pause": {
			const parsed = parse(rest, { json: "flag", for: "value" });
			const duration = text(parsed, "for") ?? parsed.positionals[0];
			if (!duration) throw new AssistantError(`Usage: ${APP_NAME} assistant pause --for <duration>`);
			const until = service.pause(duration, new Date());
			out({ schema: 1, ok: true, paused_until: formatLocalIso(until) }, () => `已暂停至 ${formatLocalIso(until)}`);
			return 0;
		}
		case "resume": {
			parse(rest, { json: "flag" });
			service.resume(new Date());
			out({ schema: 1, ok: true }, () => "已恢复");
			return 0;
		}
		case "runs": {
			const parsed = parse(rest, { json: "flag", limit: "value", offset: "value", all: "flag" });
			const includeEmpty = parsed.values.has("all");
			const { runs, empty } = service.runs(parsePositiveInt(parsed, "limit", 20), parseOffset(parsed), includeEmpty);
			out({ schema: 1, runs, empty }, () =>
				[
					...runs.map(
						(run) =>
							`#${String(run.id)} ${String(run.started_at)} ${run.decision === "report" ? "上报" : "静默"} · ${String(run.reason ?? "")}${run.error ? chalk.red(` · ${String(run.error)}`) : ""}`,
					),
					...(runs.length === 0 ? ["还没有运行记录"] : []),
					...(!includeEmpty && empty.total > 0
						? [chalk.dim(`（另有 ${empty.total} 次没有新内容的探测，--all 查看）`)]
						: []),
				].join("\n"),
			);
			return 0;
		}
		case "trace": {
			const parsed = parse(rest, { json: "flag", tail: "value" });
			const [ref] = parsed.positionals;
			if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant trace <id> [--tail <n>]`);
			const rawTail = text(parsed, "tail");
			const tail = rawTail === undefined ? 0 : Number(rawTail);
			if (!Number.isInteger(tail) || tail < 0 || tail > 500) {
				throw new AssistantError("--tail must be an integer 0-500");
			}
			const trace = service.trace(ref, { tail });
			out(trace, () => {
				const events = trace.events as Record<string, unknown>[];
				const work = trace.work as
					| { attempts?: { ts: string; status: string | null; message: string }[] }
					| undefined;
				const lines = [
					formatItem(trace.item as ItemView, new Date()),
					chalk.dim(
						`server=${String(trace.server)} stream=${String(trace.stream)} item_key=${String(trace.item_key)}`,
					),
				];
				for (const attempt of work?.attempts ?? []) {
					lines.push(`  ${attempt.ts} [${attempt.status ?? "-"}] ${attempt.message}`);
				}
				lines.push(
					...events.map(
						(event) =>
							`  ${String(event.ts)} #${String(event.run_id ?? "-")} ${String(event.actor)} ${String(event.action)} ${event.detail ? JSON.stringify(event.detail) : ""}`,
					),
				);
				return lines.join("\n");
			});
			return 0;
		}
		case "contract": {
			const parsed = parse(rest, { json: "flag", schema: "flag" });
			if (parsed.values.has("schema")) {
				const kind = parsed.positionals[0] ?? "items";
				const files = SCHEMA_FILES[kind];
				if (!files) throw new AssistantError("--schema 只支持 items 或 resolve");
				const schemas: Record<string, unknown> = {};
				for (const name of files) schemas[name] = readSchema(name);
				out({ schema: 1, ...schemas }, () =>
					Object.entries(schemas)
						.map(([name, value]) => `${chalk.bold(name)}\n${JSON.stringify(value, null, 2)}`)
						.join("\n\n"),
				);
				return 0;
			}
			const [action = "check", only] = parsed.positionals;
			if (action !== "check") throw new AssistantError(`unknown contract action "${action}"`);
			// One probe path: doctor already checks every source (and the KB); contract check is a
			// projection of that report with an optional server filter.
			const report = await doctorReport(service);
			const sources = report.sources as {
				checks: DoctorSource[];
				failed: { server: string; error: string }[];
			};
			const servers = only ? sources.checks.filter((entry) => entry.server === only) : sources.checks;
			if (only && servers.length === 0 && sources.failed.length === 0) {
				throw new AssistantError(`mcp.json 里的 "${only}" 不是数据源：既没有 ton_assistant_items，也不是禅道 MCP`);
			}
			const ok = sources.failed.length === 0 && servers.every((entry) => entry.ok || entry.skipped);
			out({ schema: 1, ok, servers, failed: sources.failed }, () => formatContractCheck(servers, sources.failed));
			return ok ? 0 : 2;
		}
		case "doctor": {
			const report = await doctorReport(service);
			out(report, () => formatDoctor(report));
			return 0;
		}
		case "stats": {
			const parsed = parse(rest, { json: "flag", days: "value" });
			const stats = service.stats(new Date(), parsePositiveInt(parsed, "days", 7));
			out(stats, () =>
				[
					`近 ${String(stats.days)} 天提醒 ${String(stats.notified)} 次，静音率 ${Math.round(Number(stats.mute_rate) * 100)}%`,
					...((stats.downranked as { server: string; stream: string; negative: number }[]) ?? []).map(
						(entry) => `- 已降级 ${entry.server}/${entry.stream}（近 7 天静默/删除 ${entry.negative} 次）`,
					),
					...(stats.suggestions as string[]).map((line) => `- ${line}`),
				].join("\n"),
			);
			return 0;
		}
		case "usage": {
			const parsed = parse(rest, { json: "flag", from: "value", to: "value", days: "value" });
			const [action, verb, payloadText] = parsed.positionals;
			if (action === "limits") {
				if (verb === undefined || verb === "show") {
					const limits = resolveModelUsageLimits(service.settings.usageLimits);
					out({ schema: 1, path: getSettingsPath(service.agentDir), limits }, () =>
						limits.length === 0
							? "没有分模型日上限"
							: limits
									.map((entry) => {
										const origin = entry.source === "default" ? "（默认：近期日均 ×2）" : "（设置）";
										return `${entry.key}  ${formatTokens(entry.limit)} tokens/天${origin}`;
									})
									.join("\n"),
					);
					return 0;
				}
				if (verb !== "set") throw new AssistantError(`unknown usage limits action "${verb}"`);
				if (!payloadText) {
					throw new AssistantError(`Usage: ${APP_NAME} assistant usage limits set '{"provider/model":1000000}'`);
				}
				let raw: unknown;
				try {
					raw = JSON.parse(payloadText);
				} catch {
					throw new AssistantError("usage limits set expects a JSON object");
				}
				if (!isRecord(raw)) throw new AssistantError("usage limits set expects a JSON object");
				const limits: Record<string, number> = {};
				for (const [rawKey, value] of Object.entries(raw)) {
					const key = rawKey.trim();
					if (!key) throw new AssistantError("usage limit model key must not be empty");
					if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
						throw new AssistantError(`usageLimits.${key}: expected a non-negative integer`);
					}
					limits[key] = value;
				}
				const settings = writeUsageLimits(service.agentDir, limits);
				out({ schema: 1, ok: true, path: getSettingsPath(service.agentDir), limits: settings.usageLimits }, () =>
					Object.keys(settings.usageLimits).length === 0
						? "已清空分模型日上限"
						: `已保存 ${Object.keys(settings.usageLimits).length} 个模型上限`,
				);
				return 0;
			}

			const now = new Date();
			const days = parsePositiveInt(parsed, "days", 7);
			const toText = text(parsed, "to");
			const fromText = text(parsed, "from");
			const to = toText === undefined ? startOfLocalDay(now) : parseLocalDay(toText);
			if (!to) throw new AssistantError(`invalid --to "${toText}"`);
			const from = fromText === undefined ? addLocalDays(to, -(days - 1)) : parseLocalDay(fromText);
			if (!from) throw new AssistantError(`invalid --from "${fromText}"`);
			if (from.getTime() > to.getTime()) throw new AssistantError("--from must not be after --to");

			const report: UsagePayload = {
				schema: 1,
				...collectSessionUsage({ agentDir: service.agentDir, from, to, now }),
				limits: resolveModelUsageLimits(service.settings.usageLimits),
				dailyCostLimit: service.settings.dailyCostLimit,
				assistant: assistantRunUsage(service, from, to),
			};
			out(report, () => formatUsage(report));
			return 0;
		}
		case "review": {
			const parsed = parse(rest, { json: "flag", auto: "flag", "dry-run": "flag", limit: "value" });
			const result = await runReview(service.agentDir, {
				auto: parsed.flag("auto"),
				dryRun: parsed.flag("dry-run"),
				limit: parsed.has("limit") ? parsePositiveInt(parsed, "limit", 20) : undefined,
			});
			const items = result.items.map((entry) => ({
				id: entry.item.id,
				title: entry.item.title,
				state: entry.item.state,
				verdict: entry.verdict,
				confidence: entry.confidence,
				reason: entry.reason,
				...(entry.evidence ? { evidence: entry.evidence } : {}),
				...(entry.error ? { error: entry.error } : {}),
			}));
			out(
				{
					schema: 1,
					...result,
					items,
				},
				() =>
					[
						`复查 ${result.checked} 条：完成 ${result.done} · 过期 ${result.obsolete} · 保留 ${result.keep} · 待确认 ${result.needs_user}${result.failed > 0 ? ` · 失败 ${result.failed}` : ""}${result.locked ? " · 已有复查在跑" : ""}`,
						...items.map((entry) => `- [${entry.verdict}] ${entry.title}：${entry.reason}`),
					].join("\n"),
			);
			return 0;
		}
		case "agents": {
			const parsed = parse(rest, { json: "flag", refresh: "flag" });
			const agents = detectCodingAgents({ refresh: parsed.flag("refresh") });
			const selected = service.settings.codingAgent;
			const resolved = resolveCodingAgent(selected);
			out(
				{
					schema: 1,
					selected,
					resolved: { id: resolved.id, label: resolved.label, available: resolved.info.available },
					agents,
				},
				() =>
					[
						`工作 Agent：${selected} → ${resolved.label}${resolved.info.available ? "" : "（不可用）"}`,
						...agents.map(
							(agent) =>
								`  ${agent.available ? "✓" : "✗"} ${agent.label.padEnd(12)} ${agent.version ?? "未安装"}${agent.path ? `  ${agent.path}` : ""}`,
						),
					].join("\n"),
			);
			return 0;
		}
		case "settings": {
			const parsed = parse(rest, { json: "flag" });
			const [action = "show", ...pairs] = parsed.positionals;
			if (action === "show") {
				out(
					{
						schema: 1,
						path: getSettingsPath(service.agentDir),
						errors: service.settingsErrors,
						settings: service.settings,
					},
					() => JSON.stringify(service.settings, null, 2),
				);
				return 0;
			}
			if (action !== "set") throw new AssistantError(`unknown settings action "${action}"`);
			if (pairs.length === 0) throw new AssistantError(`Usage: ${APP_NAME} assistant settings set key=value ...`);
			const patch = settingsPatch(pairs, defaultSettings() as unknown as Record<string, unknown>);
			updateSettings(service.agentDir, patch);
			const loaded = loadSettings(service.agentDir);
			out(
				{ schema: 1, ok: true, path: loaded.path, errors: loaded.errors, settings: loaded.settings },
				() => "已保存 settings.json",
			);
			return 0;
		}
		case "prefs": {
			const parsed = parse(rest, { json: "flag" });
			const [action = "show", ...words] = parsed.positionals;
			const value = words.join(" ");
			if (action === "show") {
				const prefs = service.prefs();
				out({ schema: 1, path: getPrefsPath(service.agentDir), text: prefs }, () => prefs || "（prefs.md 为空）");
				return 0;
			}
			if (action === "add") {
				if (!value) throw new AssistantError(`Usage: ${APP_NAME} assistant prefs add <text>`);
				const added = appendPref(service.agentDir, value);
				out({ schema: 1, ok: true, added }, () => (added ? "已追加到 prefs.md" : "prefs.md 里已有这条"));
				return 0;
			}
			if (action === "set") {
				writePrefs(service.agentDir, value);
				out({ schema: 1, ok: true }, () => "已写入 prefs.md");
				return 0;
			}
			throw new AssistantError(`unknown prefs action "${action}"`);
		}
		case "identity": {
			const parsed = parse(rest, { json: "flag", text: "value", file: "value" });
			const [action = "show", ...words] = parsed.positionals;
			if (action === "show") {
				const identity = readIdentity(service.agentDir);
				out(identity, () => identity.text);
				return 0;
			}
			if (action === "set") {
				const file = text(parsed, "file");
				const value = text(parsed, "text") ?? (file ? readFileSync(file, "utf8") : words.join(" "));
				if (!value.trim())
					throw new AssistantError(`Usage: ${APP_NAME} assistant identity set --text <text>|--file <path>`);
				const result = writeIdentity(service.agentDir, value);
				out({ schema: 1, ok: true, ...result }, () => `已保存身份设定（${result.bytes} 字节）`);
				return 0;
			}
			if (action === "reset") {
				const result = resetIdentity(service.agentDir);
				out({ schema: 1, ok: true, ...result }, () => "已恢复默认身份设定");
				return 0;
			}
			throw new AssistantError(`unknown identity action "${action}"`);
		}
		case "models": {
			const parsed = parse(rest, { json: "flag" });
			const [action = "show", ...words] = parsed.positionals;
			if (action === "show") {
				const models = loadModels(service.agentDir);
				const portrait = loadPortraitState(service.agentDir);
				out(
					{
						schema: 1,
						path: modelsPath(service.agentDir),
						models,
						agnes_key: agnesKeyConfigured(service.agentDir) ? "*****" : "",
						portrait: portrait ?? null,
						portrait_path: portraitImagePath(service.agentDir),
						portrait_state_path: portraitStatePath(service.agentDir),
					},
					() =>
						[
							`助理模型：${models.triage}`,
							`判官模型：${models.judge}`,
							`生图模型：${models.imageGen}`,
							`编图模型：${models.imageEdit}`,
							`Agnes Key：${agnesKeyConfigured(service.agentDir) ? "*****" : "未配置"}`,
							`肖像：${portrait?.updated_at ? `更新于 ${portrait.updated_at}` : "还没有生成"}${portrait?.mood ? ` · 心情 ${portrait.mood}` : ""}`,
						].join("\n"),
				);
				return 0;
			}
			if (action === "set-json") {
				const raw = words.join(" ");
				try {
					const parsed = JSON.parse(raw) as Partial<AssistantModels>;
					const models = loadModels(service.agentDir);
					Object.assign(models, parsed);
					saveModels(service.agentDir, models);
				} catch (error) {
					throw new AssistantError(
						`模型列表 JSON 无效：${error instanceof Error ? error.message : String(error)}`,
					);
				}
				out({ schema: 1, ok: true, models: loadModels(service.agentDir) }, () => "模型列表已保存");
				return 0;
			}
			if (action === "set") {
				const models = loadModels(service.agentDir);
				for (const word of words) {
					const [key, ...restValue] = word.split("=");
					const value = restValue.join("=");
					if (!key || !value) throw new AssistantError(`Usage: ${APP_NAME} assistant models set key=value`);
					switch (key) {
						case "triage":
							if (!(value in models.textModels)) throw new AssistantError(`未知文本模型 "${value}"`);
							models.triage = value;
							break;
						case "judge":
							if (!(value in models.textModels)) throw new AssistantError(`未知文本模型 "${value}"`);
							models.judge = value;
							break;
						case "imageGen":
							if (!(value in models.imageModels)) throw new AssistantError(`未知图片模型 "${value}"`);
							models.imageGen = value;
							break;
						case "imageEdit":
							if (!(value in models.imageModels)) throw new AssistantError(`未知图片模型 "${value}"`);
							models.imageEdit = value;
							break;
						case "portrait.auto":
							models.portrait.auto = value === "true";
							break;
						case "portrait.maxDays":
							models.portrait.maxDays = Math.max(0, Math.floor(Number(value) || 0));
							break;
						default:
							throw new AssistantError(`unknown models key "${key}"`);
					}
				}
				saveModels(service.agentDir, models);
				out({ schema: 1, ok: true, models }, () => "模型设置已保存");
				return 0;
			}
			throw new AssistantError(`unknown models action "${action}"`);
		}
		case "portrait": {
			const parsed = parse(rest, { json: "flag", fresh: "flag", reason: "value", mood: "value" });
			const [action = "show"] = parsed.positionals;
			if (action === "show") {
				const state = loadPortraitState(service.agentDir);
				out(
					{
						schema: 1,
						state,
						path: portraitImagePath(service.agentDir),
						state_path: portraitStatePath(service.agentDir),
					},
					() =>
						state
							? `肖像更新于 ${state.updated_at}\n心情：${state.mood || "-"}\n最新 URL：${state.latest_url || "-"}`
							: "还没有生成肖像",
				);
				return 0;
			}
			if (action === "prompt") {
				const prompt = buildPortraitPrompt(service.agentDir);
				out({ schema: 1, prompt }, () => prompt);
				return 0;
			}
			if (action === "data") {
				const path = portraitImagePath(service.agentDir);
				if (!existsSync(path)) {
					out({ schema: 1, data: null }, () => "还没有生成肖像");
					return 0;
				}
				const state = loadPortraitState(service.agentDir);
				const data = `data:image/png;base64,${readFileSync(path).toString("base64")}`;
				const overviewPath = portraitOverviewImagePath(service.agentDir);
				const overviewData = existsSync(overviewPath)
					? `data:image/png;base64,${readFileSync(overviewPath).toString("base64")}`
					: null;
				out({ schema: 1, data, overview_data: overviewData, updated_at: state?.updated_at ?? null }, () => path);
				return 0;
			}
			if (action === "refresh") {
				const result = await refreshPortrait(service.agentDir, {
					reason: parsed.values.get("reason")?.toString() || "manual",
					mood: parsed.values.get("mood")?.toString(),
					fresh: parsed.flag("fresh"),
					timeoutMs: 180_000,
				});
				out({ schema: 1, ...result }, () =>
					result.ok ? `肖像已更新：${result.path}\n心情：${result.mood || "-"}` : `肖像更新失败：${result.error}`,
				);
				return result.ok ? 0 : 1;
			}
			throw new AssistantError(`unknown portrait action "${action}"`);
		}
		case "self": {
			const parsed = parse(rest, { json: "flag" });
			const [action = "show"] = parsed.positionals;
			if (action === "show") {
				const self = loadSelf(service.agentDir);
				const markdown = renderSelfForPrompt(service.agentDir);
				out(
					{ schema: 1, path: getSelfPath(service.agentDir), self, markdown },
					() => markdown || "还没有自我模型；运行 `ton assistant self review` 生成。",
				);
				return 0;
			}
			if (action === "review") {
				const { complete } = await createAssistantCompleter({
					agentDir: service.agentDir,
					cwd: service.cwd,
					modelRef: service.settings.triageModel,
				});
				const now = new Date();
				const result = await runSelfReview({
					agentDir: service.agentDir,
					store: service.store,
					complete,
					now,
					timeoutMs: service.settings.maxTriageMs,
				});
				let portrait: { ok: boolean; error?: string } | undefined;
				if (result.ok) {
					service.store.setCursor(SELF_REVIEW_KEY, now.toISOString(), now);
					if (result.mood && result.mood !== result.previousMood) {
						const refreshed = await refreshPortrait(service.agentDir, {
							now,
							reason: "mood",
							mood: result.mood,
						});
						portrait = { ok: refreshed.ok, ...(refreshed.error ? { error: refreshed.error } : {}) };
						service.store.event({
							now,
							actor: "system",
							action: refreshed.ok ? "portrait_refresh" : "portrait_error",
							detail: { mood: result.mood, url: refreshed.url ?? "", error: refreshed.error ?? "" },
						});
					}
				}
				const markdown = renderSelfForPrompt(service.agentDir);
				out(
					{
						schema: 1,
						ok: result.ok,
						calls: result.calls,
						error: result.error,
						self: loadSelf(service.agentDir),
						markdown,
						portrait,
					},
					() => (result.ok ? `自省完成（${result.calls} 次调用）\n\n${markdown}` : `自省失败：${result.error}`),
				);
				return result.ok ? 0 : 1;
			}
			throw new AssistantError(`unknown self action "${action}"`);
		}
		case "profile": {
			const parsed = parse(rest, {
				json: "flag",
				full: "flag",
				detach: "flag",
				auto: "flag",
				limit: "value",
			});
			const [action = "show", ...words] = parsed.positionals;
			const now = new Date();
			if (action === "show") {
				const loaded = loadProfile(service.agentDir);
				const profile = loaded.profile;
				if (!profile) {
					out(
						{
							schema: 1,
							path: getProfileJsonPath(service.agentDir),
							markdown_path: getProfileMarkdownPath(service.agentDir),
							profile: null,
							markdown: "还没有画像；运行 `ton assistant profile analyze --full` 生成。",
						},
						() => "还没有画像；运行 `ton assistant profile analyze --full` 生成。",
					);
					return 0;
				}
				const markdown = renderProfileMarkdown(profile);
				out(
					{
						schema: 1,
						path: getProfileJsonPath(service.agentDir),
						markdown_path: getProfileMarkdownPath(service.agentDir),
						profile,
						markdown,
					},
					() => markdown,
				);
				return 0;
			}
			if (action === "status") {
				const status = profileStatus({
					agentDir: service.agentDir,
					settings: service.settings,
					store: service.store,
					now,
					historyLimit: parsed.values.has("limit") ? parsePositiveInt(parsed, "limit", 10) : 0,
				});
				out({ schema: 1, ...status }, () =>
					[
						status.enabled ? "每日分析已开启" : "每日分析已关闭",
						status.running ? `分析中（pid ${status.running.pid}）` : "空闲",
						status.last_success_at
							? `上次成功 ${status.last_success_at}（${status.last_mode ?? "-"}）`
							: "还没有成功分析",
						status.last_error ? `上次错误：${status.last_error}` : "",
						`画像 v${status.revision} · ${status.items} 条 · 基线${status.baseline.done ? "完成" : `进行到 ${status.baseline.cursor}`}`,
					]
						.filter(Boolean)
						.join("\n"),
				);
				return 0;
			}
			if (action === "analyze") {
				const mode = parsed.values.has("full") ? ("full" as const) : ("incremental" as const);
				if (parsed.values.has("detach")) {
					spawnDetachedProfileAnalysis(service.agentDir, mode);
					out({ schema: 1, started: true, mode }, () => `已开始${mode === "full" ? "全量" : "增量"}分析`);
					return 0;
				}
				const result = await runProfileAnalysis({
					agentDir: service.agentDir,
					cwd: service.cwd,
					settings: service.settings,
					store: service.store,
					now,
					mode,
				});
				out(result, () =>
					[
						result.ok ? "分析完成" : `分析失败：${result.error ?? "未知错误"}`,
						`模式 ${result.mode} · 版本 ${result.revision} · ${result.items} 条`,
						`新增 ${result.ops.add} / 更新 ${result.ops.update} / 删除 ${result.ops.remove} · ${result.model_calls} 次调用 · ${result.evidence_chars} 字符`,
					].join("\n"),
				);
				return result.ok ? 0 : 1;
			}
			if (action === "history") {
				const entries = listHistory(service.agentDir, parsePositiveInt(parsed, "limit", 20));
				out({ schema: 1, entries }, () =>
					entries.length === 0
						? "还没有历史版本"
						: entries
								.map(
									(entry) => `${entry.id}  ${entry.at}  v${entry.revision}  ${entry.mode}  ${entry.items} 条`,
								)
								.join("\n"),
				);
				return 0;
			}
			if (action === "rollback") {
				const id = words[0];
				if (!id) throw new AssistantError(`Usage: ${APP_NAME} assistant profile rollback <id>`);
				const result = rollbackProfile({ agentDir: service.agentDir, settings: service.settings, id, now });
				if (!result.ok) throw new AssistantError(result.error);
				out({ schema: 1, ...result }, () => `已回滚到 ${result.from}（v${result.revision}）`);
				return 0;
			}
			if (action === "pause" || action === "resume") {
				updateSettings(service.agentDir, { profile: { enabled: action === "resume" } });
				out({ schema: 1, ok: true, enabled: action === "resume" }, () =>
					action === "resume" ? "已开启每日分析" : "已暂停每日分析",
				);
				return 0;
			}
			throw new AssistantError(`unknown profile action "${action}"`);
		}
		default:
			throw new AssistantError(`unknown assistant command "${command}"\n${HELP_HINT}`);
	}
}
