import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { APP_NAME, getPackageDir, VERSION } from "../../../config.ts";
import { addLocalDays, collectSessionUsage, parseLocalDay, startOfLocalDay } from "../../../core/session-usage.ts";
import { resolveModelUsageLimits } from "../../../core/usage-limits.ts";
import { resolveCodingAgent } from "../agents.ts";
import { getSettingsPath, getStateDbPath } from "../paths.ts";
import { runReview } from "../review.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { writeUsageLimits } from "../settings.ts";
import { checkSources } from "../sources/discover.ts";
import { KB_SERVER, probeKb } from "../sources/kb.ts";
import { adaptiveTickMinutesForStore } from "../tick-cadence.ts";
import type { ItemView } from "../types.ts";
import { isRecord } from "../util.ts";
import { parse, parseOffset, parsePositiveInt, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";
import {
	type DoctorSource,
	formatContractCheck,
	formatDoctor,
	formatItem,
	formatTokens,
	formatUsage,
	type UsagePayload,
} from "./view.ts";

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
			tick_minutes: adaptiveTickMinutesForStore(service.store),
			coding_agent: settings.codingAgent,
			coding_agent_label: resolveCodingAgent(settings.codingAgent).label,
			paused_until: pausedUntil ?? null,
		},
		contract: { schema: 1, ok: contractOk },
		sources: { checks: allChecks, failed },
	};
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

export async function runDoctorReportCommand(
	_rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const report = await doctorReport(service);
	out(report, () => formatDoctor(report));
	return 0;
}

export async function runContractCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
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

export async function runStatsCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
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

export async function runUsageCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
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

export async function runRunsCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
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

export async function runTraceCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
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
		const work = trace.work as { attempts?: { ts: string; status: string | null; message: string }[] } | undefined;
		const lines = [
			formatItem(trace.item as ItemView, new Date()),
			chalk.dim(`server=${String(trace.server)} stream=${String(trace.stream)} item_key=${String(trace.item_key)}`),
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

export async function runReviewCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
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
