import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadApprovalRules, removeApprovalRule } from "../approval-rules.ts";
import { archiveOverview, restoreAllArchiveEntries, restoreArchiveEntry } from "../archives.ts";
import {
	autoBackupFileName,
	createShuiBackup,
	loadShuiBackupConfig,
	readPasswordFile,
	restoreShuiBackup,
	withBackupLock,
} from "../backup.ts";
import { assistantDaemonAlive, stopAssistantDaemon } from "../daemon.ts";
import {
	EVOLUTION_SNAPSHOT_CATEGORIES,
	isEvolutionSnapshotCategory,
	listEvolutionSnapshotsDetailed,
	restoreEvolutionSnapshot,
	snapshotEvolutionCurrent,
} from "../evolution-snapshots.ts";
import { evolutionOverview, weeklyEvolutionDigest } from "../evolution-summary.ts";
import { listExperience, removeExperience } from "../experience.ts";
import { runMemoryConsolidation } from "../memory-consolidation.ts";
import {
	buildPortraitPrompt,
	loadPortraitState,
	portraitImagePath,
	portraitOverviewImagePath,
	portraitStatePath,
	refreshPortrait,
} from "../portrait.ts";
import { getSelfPath, loadSelf, renderSelfForPrompt } from "../self.ts";
import { loadSelfChangeChecks } from "../self-change-checks.ts";
import { markSelfReviewDone, runMicroReview, runSelfReview } from "../self-review.ts";
import { restoreSelfChange, restoreSelfField, type SelfRestorableField } from "../self-store.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { readAgentCallLog } from "../shui-agent-log.ts";
import { drainFeedbackQueue, enqueueFeedbackReview } from "../shui-feedback.ts";
import { readShuiMaintenanceLog } from "../shui-maintenance.ts";
import { appendShuiMemory, loadShuiMemory, removeShuiMemory, shuiMemoryPath } from "../shui-memory.ts";
import { describeSuppression, listSuppressions, removeSuppression } from "../suppress.ts";
import { runDaemonCommand } from "./daemon.ts";
import { parse, parsePositiveInt, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

const TASK_LABEL: Record<string, string> = {
	mood: "心情更新",
	"self-review": "每日复盘",
	"feedback-review": "反馈复盘",
	"conversation-review": "对话复盘",
	explore: "自处探索",
	"memory-consolidation": "记忆整理",
	moment: "此刻自述",
	"moment-reply": "自述留言回复",
	"portrait-direction": "形象方向",
};

const MEMORY_KIND_LABEL: Record<string, string> = {
	summary: "摘要",
	preference: "偏好",
	followup: "跟进",
	fact: "事实",
	note: "备注",
};

function formatMemoryEntry(entry: ReturnType<typeof loadShuiMemory>[number]): string {
	const when = entry.at.slice(0, 10);
	const kind = MEMORY_KIND_LABEL[entry.kind] ?? entry.kind;
	return `${entry.id} · ${when} · ${kind} · ${entry.text}`;
}

function formatMaintenanceEntry(entry: ReturnType<typeof readShuiMaintenanceLog>[number]): string {
	const when = new Date(entry.at);
	const stamp = Number.isFinite(when.getTime()) ? when.toLocaleString("zh-CN", { hour12: false }) : entry.at;
	const task = TASK_LABEL[entry.task] ?? entry.task;
	const tools = entry.tools.map((call) => `${call.name}${call.ok ? "" : "(失败)"}`).join("、");
	const result = entry.ok ? entry.reply || tools || "完成" : entry.error || "失败";
	const detail = tools && entry.ok ? ` · ${tools}` : "";
	return `${stamp} · ${task}${entry.ok ? "" : " · 失败"} · ${result.slice(0, 160)}${detail}`;
}

const CALL_KIND_LABEL: Record<string, string> = {
	chat: "对话",
	maintenance: "维护",
	task: "任务",
	support: "Support",
	agent: "Agent",
};

function formatAgentCall(entry: ReturnType<typeof readAgentCallLog>[number]): string {
	const when = new Date(entry.at);
	const stamp = Number.isFinite(when.getTime()) ? when.toLocaleString("zh-CN", { hour12: false }) : entry.at;
	const kind = CALL_KIND_LABEL[entry.kind] ?? entry.kind;
	const ms = entry.duration_ms >= 1000 ? `${(entry.duration_ms / 1000).toFixed(1)}s` : `${entry.duration_ms}ms`;
	const usage = entry.usage
		? ` · ${entry.usage.total} tok${entry.usage.cost > 0 ? ` $${entry.usage.cost.toFixed(4)}` : ""}`
		: "";
	const tools = entry.tools && entry.tools.length > 0 ? ` · 工具 ${entry.tools.join("、")}` : "";
	const result = entry.ok ? "成功" : `失败：${entry.error ?? "未知错误"}`;
	return `${stamp} · ${kind}/${entry.task} · ${ms}${usage}${entry.model ? ` · ${entry.model}` : ""} · ${result}${tools}`;
}

function backupPassword(parsed: ReturnType<typeof parse>, agentDir: string): string {
	const direct = text(parsed, "password");
	if (direct) return direct;
	const file = text(parsed, "password-file")?.trim();
	if (file) {
		const password = readPasswordFile(file);
		if (password) return password;
		throw new AssistantError(`无法读取密码文件：${file}`);
	}
	const env = process.env.TON_BACKUP_PASSWORD;
	if (env) return env;
	const configured = loadShuiBackupConfig(agentDir).config?.password_file;
	if (configured) {
		const password = readPasswordFile(configured);
		if (password) return password;
	}
	throw new AssistantError("需要 --password、--password-file、TON_BACKUP_PASSWORD，或在备份配置里设置 password_file");
}

async function withDaemonPaused<T>(service: AssistantService, run: () => Promise<T>): Promise<T> {
	const wasRunning = assistantDaemonAlive(service.agentDir);
	if (wasRunning) await stopAssistantDaemon(service.agentDir);
	try {
		return await run();
	} finally {
		if (wasRunning) {
			try {
				await runDaemonCommand(["start"], service, () => {});
			} catch {
				// Restart is best effort; the desktop also starts the daemon when needed.
			}
		}
	}
}

export async function runSelfCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		limit: "value",
		text: "value",
		kind: "value",
		id: "value",
		reply: "value",
		category: "value",
		name: "value",
		snapshot: "value",
		label: "value",
		field: "value",
		at: "value",
		out: "value",
		file: "value",
		password: "value",
		"password-file": "value",
		all: "flag",
		apply: "flag",
		drain: "flag",
		"debounce-ms": "value",
	});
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
	if (action === "restore-field") {
		const field = (parsed.positionals[1] ?? text(parsed, "field") ?? "").trim();
		const fields = [
			"intro",
			"narrative",
			"embodiment",
			"current_focus",
			"traits",
			"values",
			"boundaries",
			"voice",
			"hobbies",
			"limits",
			"open_questions",
			"tensions",
			"goals",
		];
		if (!fields.includes(field)) {
			throw new AssistantError(`Usage: ton assistant self restore-field ${fields.join("|")} [--at <iso>]`);
		}
		const at = text(parsed, "at")?.trim() || undefined;
		const result = await restoreSelfField(service.agentDir, field as SelfRestorableField, at);
		if (!result.ok) throw new AssistantError(result.error ?? "恢复失败");
		out({ schema: 1, ok: true, field, restored_from: result.restored_from, self: result.model }, () => {
			const labels: Record<string, string> = {
				intro: "自我介绍",
				narrative: "自述",
				embodiment: "形象",
				current_focus: "最近琢磨",
				traits: "性格",
				values: "价值观",
				boundaries: "边界",
				voice: "说话方式",
				hobbies: "爱好",
				limits: "限制",
				open_questions: "开放问题",
				tensions: "矛盾",
				goals: "目标",
			};
			return `已恢复${labels[field] ?? field}（${result.restored_from ?? ""}）`;
		});
		return 0;
	}
	if (action === "restore-change") {
		const id = (parsed.positionals[1] ?? text(parsed, "id") ?? "").trim();
		if (!id) throw new AssistantError("Usage: ton assistant self restore-change <change-id>");
		const check = loadSelfChangeChecks(service.agentDir).find((entry) => entry.id === id);
		if (!check) throw new AssistantError("没有找到这条自我改动记录");
		const result = await restoreSelfChange(service.agentDir, check);
		if (!result.ok) throw new AssistantError(result.error ?? "回滚失败");
		out(
			{ schema: 1, ok: true, id, revision_before: check.revision_before, restored_from: result.restored_from },
			() => `已回滚这次自我改动（revision ${check.revision_before}）`,
		);
		return 0;
	}
	if (action === "backup") {
		const outPath = (parsed.positionals[1] ?? text(parsed, "out") ?? "").trim();
		const configuredDir = loadShuiBackupConfig(service.agentDir).config?.dir;
		const target = outPath || (configuredDir ? join(configuredDir, autoBackupFileName(new Date())) : "");
		if (!target) throw new AssistantError("需要 --out，或在备份配置里设置 dir");
		const password = backupPassword(parsed, service.agentDir);
		const result = await withDaemonPaused(service, () =>
			withBackupLock(service.agentDir, () => createShuiBackup(service.agentDir, target, password)),
		);
		out(result, () => `已备份：${result.path}（${result.files} 个文件，${Math.round(result.bytes / 1024)} KB）`);
		return 0;
	}
	if (action === "restore-backup") {
		const file = (parsed.positionals[1] ?? text(parsed, "file") ?? "").trim();
		if (!file) throw new AssistantError("Usage: ton assistant self restore-backup <zip> [--apply]");
		const password = backupPassword(parsed, service.agentDir);
		const apply = parsed.flag("apply");
		const run = () =>
			withBackupLock(service.agentDir, () => restoreShuiBackup(service.agentDir, file, password, { apply }));
		const result = apply ? await withDaemonPaused(service, run) : await run();
		out(result, () =>
			result.dry_run
				? `可恢复 ${result.files.length} 个文件（加 --apply 执行）`
				: `已恢复 ${result.restored} 个文件${result.safety_snapshot ? `；原状态备份在 ${result.safety_snapshot}` : ""}${result.check && !result.check.ok ? `；自检问题：${result.check.issues.join("；")}` : ""}`,
		);
		return result.ok ? 0 : 1;
	}
	if (action === "archive") {
		const kind = (parsed.positionals[1] ?? text(parsed, "kind") ?? "").trim();
		const limit = parsePositiveInt(parsed, "limit", 50);
		const overview = archiveOverview(service.agentDir, {
			...(kind ? { kind } : {}),
			limit,
		});
		out(
			{ ...overview },
			() =>
				overview.categories
					.filter((category) => category.total > 0)
					.map(
						(category) =>
							`${category.label}（${category.total}）：\n${category.items
								.map(
									(item) =>
										`- ${item.at.slice(0, 16).replace("T", " ")} [${item.id}] ${item.text.slice(0, 160)}${
											item.reason ? ` · ${item.reason}` : ""
										}`,
								)
								.join("\n")}`,
					)
					.join("\n\n") || "暂无归档",
		);
		return 0;
	}
	if (action === "archive-restore") {
		const kind = (parsed.positionals[1] ?? text(parsed, "kind") ?? "").trim();
		if (!kind) {
			throw new AssistantError(
				"Usage: ton assistant self archive-restore <memory|experience|notes|episodes> [id|--all]",
			);
		}
		const result = parsed.flag("all")
			? restoreAllArchiveEntries(service.agentDir, kind)
			: restoreArchiveEntry(service.agentDir, kind, (parsed.positionals[2] ?? text(parsed, "id") ?? "").trim());
		if (!result.ok) throw new AssistantError(result.error ?? "恢复失败");
		out({ ...result }, () =>
			"restored" in result ? `已恢复归档：${result.restored} 条` : `已恢复归档：${result.kind}/${result.id}`,
		);
		return 0;
	}
	if (action === "digest") {
		const digest = weeklyEvolutionDigest(service.agentDir);
		out(digest, () => digest.summary);
		return 0;
	}
	if (action === "rules") {
		const sub = (parsed.positionals[1] ?? "list").trim();
		if (sub === "remove" || sub === "rm") {
			const kind = (parsed.positionals[2] ?? text(parsed, "kind") ?? "").trim();
			const id = (parsed.positionals[3] ?? text(parsed, "id") ?? "").trim();
			if (!["approval", "ignore", "experience"].includes(kind) || !id) {
				throw new AssistantError("Usage: ton assistant self rules remove <approval|ignore|experience> <id>");
			}
			const removed =
				kind === "approval"
					? removeApprovalRule(service.agentDir, id)
					: kind === "ignore"
						? Boolean(removeSuppression(service.agentDir, id))
						: removeExperience(service.agentDir, id);
			out({ schema: 1, ok: removed, kind, id }, () => (removed ? `已撤销规则：${id}` : `找不到规则：${id}`));
			return removed ? 0 : 1;
		}
		const usage = service.store.experienceUsage();
		const stale = (at: string | undefined, used: number): boolean => {
			const ms = Date.parse(at ?? "");
			return used === 0 && Number.isFinite(ms) && Date.now() - ms > 30 * 24 * 60 * 60_000;
		};
		const itemTitle = (id: string | undefined): string | null => {
			if (!id) return null;
			return service.store.getItem(id)?.title ?? null;
		};
		const approval = loadApprovalRules(service.agentDir).map((rule) => {
			const used = rule.hits ?? 0;
			return {
				id: rule.id,
				label: rule.description || rule.title,
				createdAt: rule.createdAt,
				hits: used,
				lastUsedAt: rule.lastUsedAt ?? null,
				sourceItemTitle: itemTitle(rule.itemId),
				stale: stale(rule.createdAt, used),
			};
		});
		const ignore = listSuppressions(service.agentDir).map((rule) => {
			const used = rule.hits ?? 0;
			return {
				id: rule.id,
				label: describeSuppression(rule),
				createdAt: rule.createdAt,
				hits: used,
				lastUsedAt: rule.lastUsedAt ?? null,
				sourceItemTitle: itemTitle(rule.itemId),
				stale: stale(rule.createdAt, used),
			};
		});
		const experience = listExperience(service.agentDir).map((entry) => {
			const use = usage.get(entry.id);
			const used = use?.hits ?? 0;
			return {
				id: entry.id,
				label: entry.text,
				createdAt: entry.created_at,
				hits: entry.hits,
				usedCount: used,
				lastUsedAt: use?.lastUsedAt ?? null,
				confidence: entry.confidence,
				evidence: entry.evidence.at(-1) ?? null,
				stale: stale(entry.updated_at ?? entry.created_at, used),
			};
		});
		out({ schema: 1, approval, ignore, experience }, () =>
			[
				`自动放行（${approval.length}）`,
				...approval.map(
					(rule) =>
						`- ${rule.label}${rule.hits ? ` · 命中 ${rule.hits} 次` : " · 尚未命中"}${rule.sourceItemTitle ? ` · 来自「${rule.sourceItemTitle}」` : ""}`,
				),
				`默认忽略（${ignore.length}）`,
				...ignore.map(
					(rule) =>
						`- ${rule.label}${rule.hits ? ` · 命中 ${rule.hits} 次` : " · 尚未命中"}${rule.sourceItemTitle ? ` · 来自「${rule.sourceItemTitle}」` : ""}`,
				),
				`经验（${experience.length}）`,
				...experience.map(
					(entry) => `- ${entry.label}${entry.usedCount ? ` · 命中 ${entry.usedCount} 次` : " · 尚未命中"}`,
				),
			].join("\n"),
		);
		return 0;
	}
	if (action === "evolution") {
		const overview = evolutionOverview(service.agentDir);
		out({ ...overview }, () =>
			[
				overview.weekly_summary,
				"",
				overview.goals.length
					? `自我目标：\n${overview.goals.map((goal) => `- ${goal}`).join("\n")}`
					: "自我目标：暂无",
				overview.reflections.length
					? `最近反思：\n${overview.reflections
							.slice(-5)
							.map((entry) => `- ${entry.at.slice(0, 10)} ${entry.text}`)
							.join("\n")}`
					: "最近反思：暂无",
				...overview.mirror_lines,
				overview.consistency.lines.length ? `自我模型提醒：\n${overview.consistency.lines.join("\n")}` : "",
				overview.change_effects?.length
					? `自我改动效果：\n${overview.change_effects
							.map(
								(effect) =>
									`- ${effect.check.at.slice(0, 16).replace("T", " ")} ${effect.fields
										.map((field) => field.label)
										.join(
											"、",
										)}：${effect.summary}${effect.worse ? "（变差）" : effect.better ? "（变好）" : ""}${
										effect.history?.length > 1
											? `\n  评估：${effect.history
													.slice(-4)
													.map(
														(item) =>
															`${item.at.slice(5, 16).replace("T", " ")} ${
																item.verdict === "worse"
																	? "变差"
																	: item.verdict === "better"
																		? "变好"
																		: "持平"
															}`,
													)
													.join(" · ")}`
											: ""
									}`,
							)
							.join("\n")}`
					: "",
				overview.history.identity?.length
					? `最近身份设定变化：\n${overview.history.identity
							.slice(0, 3)
							.map((entry) => `- ${entry.at.slice(0, 16).replace("T", " ")} ${entry.text.slice(0, 120)}`)
							.join("\n")}`
					: "最近身份设定变化：暂无",
				overview.history.intro.length
					? `最近自我介绍变化：\n${overview.history.intro
							.slice(-3)
							.map((entry) => `- ${entry.at.slice(0, 16)} ${entry.text}`)
							.join("\n")}`
					: "最近自我介绍变化：暂无",
				`快照：${Object.entries(overview.snapshots.counts)
					.map(([category, count]) => `${category} ${count}`)
					.join(" · ")}`,
			].join("\n"),
		);
		return 0;
	}
	if (action === "snapshots") {
		const category = parsed.positionals[1] ?? text(parsed, "category");
		const entries = listEvolutionSnapshotsDetailed(service.agentDir, category);
		const counts: Record<string, number> = {};
		for (const entry of entries) counts[entry.category] = (counts[entry.category] ?? 0) + 1;
		out({ schema: 1, categories: EVOLUTION_SNAPSHOT_CATEGORIES, counts, entries }, () =>
			entries.length === 0
				? "还没有进化快照。"
				: entries
						.map(
							(entry) =>
								`${entry.category}/${entry.name} · ${entry.size} B · ${entry.modifiedAt.slice(0, 19).replace("T", " ")}`,
						)
						.join("\n"),
		);
		return 0;
	}
	if (action === "snapshot") {
		const categoryRaw = parsed.positionals[1] ?? text(parsed, "category") ?? "";
		const categories = categoryRaw ? [categoryRaw] : [...EVOLUTION_SNAPSHOT_CATEGORIES];
		const saved: { category: string; path: string | null }[] = [];
		for (const category of categories) {
			if (!isEvolutionSnapshotCategory(category)) {
				throw new AssistantError(
					`unknown snapshot category "${category}" (${EVOLUTION_SNAPSHOT_CATEGORIES.join("|")})`,
				);
			}
			saved.push({
				category,
				path: snapshotEvolutionCurrent(service.agentDir, category, text(parsed, "label") ?? "manual") ?? null,
			});
		}
		out({ schema: 1, ok: true, saved }, () =>
			saved.map((entry) => `${entry.category}: ${entry.path ?? "（文件不存在，跳过）"}`).join("\n"),
		);
		return 0;
	}
	if (action === "restore") {
		const category = (parsed.positionals[1] ?? text(parsed, "category") ?? "").trim();
		const snapshot = (parsed.positionals[2] ?? text(parsed, "name") ?? text(parsed, "snapshot") ?? "latest").trim();
		if (!category)
			throw new AssistantError("snapshot category is required (self|identity|memory|lessons|experience|goals)");
		if (!isEvolutionSnapshotCategory(category)) {
			throw new AssistantError(`unknown snapshot category "${category}"`);
		}
		const result = restoreEvolutionSnapshot(service.agentDir, category, snapshot);
		out({ schema: 1, ok: true, ...result }, () => `已恢复 ${category}：${result.restored_from} → ${result.path}`);
		return 0;
	}
	if (action === "log") {
		const limit = parsePositiveInt(parsed, "limit", 20);
		const entries = readShuiMaintenanceLog(service.agentDir, limit);
		out({ schema: 1, entries }, () =>
			entries.length === 0 ? "还没有后台维护记录。" : entries.map(formatMaintenanceEntry).join("\n"),
		);
		return 0;
	}
	if (action === "calls") {
		const limit = parsePositiveInt(parsed, "limit", 30);
		const entries = readAgentCallLog(service.agentDir, limit);
		out({ schema: 1, entries }, () =>
			entries.length === 0 ? "还没有 Agent 调用记录。" : entries.map(formatAgentCall).join("\n"),
		);
		return 0;
	}
	if (action === "memory") {
		const entries = loadShuiMemory(service.agentDir).reverse();
		out({ schema: 1, path: shuiMemoryPath(service.agentDir), entries }, () =>
			entries.length === 0 ? "她还没有记下长期事项。" : entries.map(formatMemoryEntry).join("\n"),
		);
		return 0;
	}
	if (action === "remember") {
		const content = text(parsed, "text")?.trim() ?? "";
		if (!content) throw new AssistantError("memory text is required (--text <text>)");
		const stored = appendShuiMemory(service.agentDir, {
			text: content,
			kind: text(parsed, "kind"),
			source: "手动",
		});
		out({ schema: 1, ok: true, added: stored.added, entry: stored.entry }, () =>
			stored.added ? `已记下：${stored.entry.text}` : "这条长期记忆已经存在。",
		);
		return 0;
	}
	if (action === "forget") {
		const id = (parsed.positionals[1] ?? text(parsed, "id") ?? "").trim();
		if (!id) throw new AssistantError("memory id is required (--id <id>)");
		const removed = removeShuiMemory(service.agentDir, id);
		if (!removed) throw new AssistantError(`未找到长期记忆：${id}`);
		out({ schema: 1, ok: true, removed }, () => `已删除长期记忆：${removed.text}`);
		return 0;
	}
	if (action === "consolidate") {
		const now = new Date();
		const result = await runMemoryConsolidation({
			agentDir: service.agentDir,
			store: service.store,
			now,
			timeoutMs: service.settings.maxTriageMs,
		});
		out({ schema: 1, ...result }, () =>
			result.ok
				? `记忆整理完成（lessons ${result.lessons?.before ?? 0}→${result.lessons?.after ?? 0}，记忆 ${result.memory?.total ?? "未改"}${result.memory?.merged ? `/${result.memory.merged} 合并` : ""}${result.memory?.archived ? `/${result.memory.archived} 归档` : ""}，经验 ${result.experience?.removed ?? 0} 删/${result.experience?.added ?? 0} 增${result.experience?.merged ? `/${result.experience.merged} 合并` : ""}${result.experience?.archived ? `/${result.experience.archived} 归档` : ""}${result.notes?.merged || result.notes?.archived || result.episodes?.merged ? `，笔记 ${result.notes?.merged ?? 0} 合并/${result.notes?.archived ?? 0} 归档，经历 ${result.episodes?.merged ?? 0} 合并` : ""}）`
				: `记忆整理失败：${result.error}`,
		);
		return result.ok ? 0 : 1;
	}
	if (action === "feedback") {
		const feedback = text(parsed, "text")?.trim() ?? "";
		if (!feedback) throw new AssistantError("feedback text is required (--text <text>)");
		const entry = await enqueueFeedbackReview(service.agentDir, feedback, text(parsed, "reply") ?? "", new Date());
		out({ schema: 1, ok: Boolean(entry), entry }, () =>
			entry ? "已记入反馈队列，Shui 会在后台复盘" : "未能写入反馈队列",
		);
		return entry ? 0 : 1;
	}
	if (action === "micro-review") {
		if (parsed.flag("drain")) {
			const rawDebounce = text(parsed, "debounce-ms");
			const debounceMs = rawDebounce === undefined ? undefined : Number(rawDebounce);
			if (debounceMs !== undefined && (!Number.isFinite(debounceMs) || debounceMs < 0)) {
				throw new AssistantError("--debounce-ms must be a non-negative integer");
			}
			const result = await drainFeedbackQueue({
				agentDir: service.agentDir,
				store: service.store,
				...(debounceMs !== undefined ? { debounceMs } : {}),
				timeoutMs: service.settings.maxTriageMs,
			});
			out(
				{ schema: 1, ok: result.errors.length === 0, ...result },
				() =>
					`反馈复盘队列：完成 ${result.processed} 条，执行 ${result.runs} 次${result.requeued ? `，待重试 ${result.requeued} 条` : ""}${result.abandoned ? `，失败 ${result.abandoned} 条` : ""}${result.errors.length && !result.abandoned ? `，失败 ${result.errors.length} 次` : ""}`,
			);
			return result.errors.length === 0 ? 0 : 1;
		}
		const feedback = text(parsed, "text")?.trim() ?? "";
		if (!feedback) throw new AssistantError("feedback text is required (--text <text>)");
		const now = new Date();
		const result = await runMicroReview({
			agentDir: service.agentDir,
			store: service.store,
			now,
			feedback,
			reply: text(parsed, "reply") ?? "",
			timeoutMs: service.settings.maxTriageMs,
		});
		out(
			{ schema: 1, ok: result.ok, calls: result.calls, error: result.error, self: loadSelf(service.agentDir) },
			() => (result.ok ? `反馈复盘完成（${result.calls} 次调用）` : `反馈复盘失败：${result.error}`),
		);
		return result.ok ? 0 : 1;
	}
	if (action === "review") {
		const now = new Date();
		const result = await runSelfReview({
			agentDir: service.agentDir,
			store: service.store,
			now,
			timeoutMs: service.settings.maxTriageMs,
		});
		let portrait: { ok: boolean; error?: string } | undefined;
		if (result.ok) {
			markSelfReviewDone(service.store, now);
			if ((result.mood && result.mood !== result.previousMood) || result.appearance_changed) {
				const refreshed = await refreshPortrait(service.agentDir, {
					now,
					reason: result.appearance_changed ? "self-change" : "mood",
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

export async function runPortraitCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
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
