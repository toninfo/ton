import { readFileSync } from "node:fs";
import chalk from "chalk";
import { APP_NAME } from "../../../config.ts";
import { formatLocalIso } from "../../time.ts";
import { CODING_AGENT_ORDER, detectCodingAgents, resolveCodingAgent } from "../agents.ts";
import { maskModels } from "../config-value.ts";
import {
	AGENT_PROFILE_ROLES,
	type AgentThinkingLevel as AgentModelsThinkingLevel,
	type AssistantModels,
	agnesKeyConfigured,
	loadModels,
	modelsPath,
	saveModels,
} from "../models.ts";
import { getIdentityPath, getPrefsPath, getProfileJsonPath, getSettingsPath, getStateDbPath } from "../paths.ts";
import { loadPortraitState, portraitImagePath, portraitStatePath } from "../portrait.ts";
import { readShuiCore } from "../profile/core.ts";
import { readCoreState, syncCoreState } from "../profile/core-sync.ts";
import { readIdentity, resetIdentity, writeIdentity } from "../profile/identity.ts";
import { renameAssistant } from "../profile/rename.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { appendPref, defaultSettings, loadSettings, updateSettings, writePrefs } from "../settings.ts";
import { setSupportMcpServer } from "../support-mcp.ts";
import { stopSupportMcpProcess } from "../support-mcp-process.ts";
import { isRecord } from "../util.ts";
import { parse, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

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

export async function runStatusCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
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
			last ? `上一轮 #${String(last.id)} ${String(last.started_at)}：${String(last.reason ?? "")}` : "还没有运行过",
			...((
				status.maintenance_health as
					| { issues?: { label: string; failures: number; last_success_at?: string }[] }
					| undefined
			)?.issues?.length
				? [
						`维护：${(
							status.maintenance_health as {
								issues: { label: string; failures: number; last_success_at?: string }[];
							}
						).issues
							.map(
								(issue) =>
									`${issue.label}失败 ${issue.failures}${issue.last_success_at ? `（上次成功 ${issue.last_success_at.slice(0, 16).replace("T", " ")}）` : ""}`,
							)
							.join("，")}`,
					]
				: []),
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

export async function runPauseCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", for: "value" });
	const duration = text(parsed, "for") ?? parsed.positionals[0];
	if (!duration) throw new AssistantError(`Usage: ${APP_NAME} assistant pause --for <duration>`);
	const until = service.pause(duration, new Date());
	out({ schema: 1, ok: true, paused_until: formatLocalIso(until) }, () => `已暂停至 ${formatLocalIso(until)}`);
	return 0;
}

export async function runResumeCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	parse(rest, { json: "flag" });
	service.resume(new Date());
	out({ schema: 1, ok: true }, () => "已恢复");
	return 0;
}

export async function runSettingsCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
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
	if (patch.enabled === false) {
		try {
			setSupportMcpServer(service.agentDir, { enabled: false });
			stopSupportMcpProcess(service.agentDir);
		} catch {
			// Auto-disabling colleague access is best-effort; settings.json is already saved.
		}
	}
	const loaded = loadSettings(service.agentDir);
	out(
		{ schema: 1, ok: true, path: loaded.path, errors: loaded.errors, settings: loaded.settings },
		() => "已保存 settings.json",
	);
	return 0;
}

export async function runPrefsCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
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

export async function runIdentityCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, { json: "flag", text: "value", file: "value", from: "value", to: "value" });
	const [action = "show", ...words] = parsed.positionals;
	if (action === "show") {
		const identity = readIdentity(service.agentDir);
		const core = readShuiCore(service.agentDir);
		const synced = syncCoreState(service.agentDir);
		out(
			{
				...identity,
				core,
				core_conflicts: synced.conflicts,
				core_state: readCoreState(service.agentDir) ?? null,
			},
			() =>
				[
					identity.text.trimEnd(),
					...(synced.conflicts.length > 0
						? ["", "固定身份事实与 identity.md 不一致：", ...synced.conflicts.map((item) => `- ${item}`)]
						: []),
				].join("\n"),
		);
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
	if (action === "rename") {
		const previous = text(parsed, "from") ?? "";
		const next = text(parsed, "to") ?? words.join(" ");
		if (!previous.trim() || !next.trim()) {
			throw new AssistantError(`Usage: ${APP_NAME} assistant identity rename --from <old> --to <new>`);
		}
		const result = await renameAssistant(service.agentDir, previous, next);
		out(
			{ schema: 1, ...result },
			() => `已改名为 ${result.assistantName}（更新：${result.updated.join("、") || "无"}）`,
		);
		return 0;
	}
	throw new AssistantError(`unknown identity action "${action}"`);
}

export async function runModelsCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag" });
	const [action = "show", ...words] = parsed.positionals;
	if (action === "show") {
		const models = loadModels(service.agentDir);
		const portrait = loadPortraitState(service.agentDir);
		out(
			{
				schema: 1,
				path: modelsPath(service.agentDir),
				models: maskModels(models),
				agnes_key: agnesKeyConfigured(service.agentDir) ? "*****" : "",
				portrait: portrait ?? null,
				portrait_path: portraitImagePath(service.agentDir),
				portrait_state_path: portraitStatePath(service.agentDir),
			},
			() =>
				[
					`助理模型：${models.triage}`,
					`判官模型：${models.judge}`,
					`角色模型：${AGENT_PROFILE_ROLES.map((role) => {
						const p = models.agentProfiles[role];
						return `${role}=${p.model || "默认"}/${p.thinkingLevel || "默认"}/${p.maxTokens || "默认"}/${p.timeoutMs || "默认"}`;
					}).join(" ")}`,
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
			throw new AssistantError(`模型列表 JSON 无效：${error instanceof Error ? error.message : String(error)}`);
		}
		out({ schema: 1, ok: true, models: maskModels(loadModels(service.agentDir)) }, () => "模型列表已保存");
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
				default: {
					const match = new RegExp(
						`^agent\\.(${AGENT_PROFILE_ROLES.join("|")})\\.(model|thinkingLevel|maxTokens|timeoutMs)$`,
					).exec(key);
					if (!match) throw new AssistantError(`unknown models key "${key}"`);
					const role = match[1] as keyof AssistantModels["agentProfiles"];
					const field = match[2];
					const current = models.agentProfiles[role];
					if (field === "model") {
						models.agentProfiles[role] = { ...current, model: value.trim() };
					} else if (field === "thinkingLevel") {
						const levels = ["", "minimal", "low", "medium", "high", "xhigh", "max"];
						if (!levels.includes(value)) {
							throw new AssistantError(`thinkingLevel 必须是 ${levels.map((v) => v || "默认").join("/")}`);
						}
						models.agentProfiles[role] = {
							...current,
							thinkingLevel: value as AgentModelsThinkingLevel,
						};
					} else if (field === "maxTokens") {
						const n = Math.floor(Number(value));
						if (!Number.isFinite(n) || n < 0) throw new AssistantError("maxTokens 必须是非负整数");
						models.agentProfiles[role] = { ...current, maxTokens: n };
					} else {
						const n = Math.floor(Number(value));
						if (!Number.isFinite(n) || n < 0) throw new AssistantError("timeoutMs 必须是非负整数");
						models.agentProfiles[role] = { ...current, timeoutMs: n };
					}
					break;
				}
			}
		}
		saveModels(service.agentDir, models);
		out({ schema: 1, ok: true, models }, () => "模型设置已保存");
		return 0;
	}
	throw new AssistantError(`unknown models action "${action}"`);
}

export async function runAgentsCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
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
