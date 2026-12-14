import { APP_NAME } from "../../../config.ts";
import { getProfileJsonPath, getProfileMarkdownPath } from "../paths.ts";
import {
	profileStatus,
	rollbackProfile,
	runProfileAnalysis,
	spawnDetachedProfileAnalysis,
} from "../profile/analyze.ts";
import { listHistory, loadProfile, renderProfileMarkdown } from "../profile/store.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { updateSettings } from "../settings.ts";
import { parse, parsePositiveInt } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

export async function runProfileCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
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
						.map((entry) => `${entry.id}  ${entry.at}  v${entry.revision}  ${entry.mode}  ${entry.items} 条`)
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
