/**
 * "马上做" actions. This module generates reply drafts on explicit click; proactive handling is
 * decided by triage's generic agent flow (internal mail may be sent autonomously there),
 * never sent (proactive low-risk internal mail uses the separate assistant mail tool); Zentao items are handed to a coding agent (Claude Code by default, cursor-agent
 * optional), which decides what it can do or prepare, fixes code in a GitLab checkout, commits, and
 * writes the result back to Zentao. A bug is marked resolved, never closed.
 */

import { spawn } from "node:child_process";
import { basename } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { openBrowser } from "../../utils/open-browser.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { agentInvocation, type CodingAgentInfo, resolveCodingAgent } from "./agents.ts";
import { autoRunPath } from "./auto-run.ts";
import {
	assessDraftContext,
	buildDraftPrompt,
	DRAFT_SYSTEM,
	type DraftSkipReason,
	isDraftCandidate,
	resolveDraftContext,
} from "./draft.ts";
import { duplicateInFlight } from "./duplicates.ts";
import { DEFAULT_WORK_AGENT_NAME } from "./profile/names.ts";
import { readShuiContext } from "./profile/prompt.ts";
import { runShuiTaskAgent, type ShuiTaskAgentRunner } from "./shui-task-agent.ts";
import { MEMORY_SERVER } from "./sources/memory.ts";
import { latestLaunchedEvent } from "./store/launch.ts";
import type { AssistantStore } from "./store.ts";
import { type ActionKind, type AssistantSettings, CLOSED_STATES, type ItemRow } from "./types.ts";
import { clip, isRecord, str } from "./util.ts";
import { parsePayload } from "./view.ts";

/** GitLab base and working root for auto-fix prompts; override with TON_GITLAB_URL / TON_AGENT_CWD. */
const GITLAB_BASE = process.env.TON_GITLAB_URL ?? "https://gitlab.example.com";
const AGENT_CWD = process.env.TON_AGENT_CWD ?? process.env.HOME ?? process.env.USERPROFILE ?? ".";

export type DraftFailureKind = "empty_response" | "timeout" | "model_error" | "unavailable";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface ActionResult {
	ok: boolean;
	action: ActionKind | "none";
	/** `skipped`: no draft was attempted because the context is insufficient. */
	result: "draft" | "launched" | "manual" | "failed" | "skipped";
	message: string;
	text?: string;
	skip_reason?: DraftSkipReason;
	context?: { messages: number; chars: number; sources: string[] };
	failure_kind?: DraftFailureKind;
}

export interface ActionContext {
	store: AssistantStore;
	settings: AssistantSettings;
	now: Date;
	/** Tests inject a fake task-agent turn; production runs a one-shot pi AgentSession. */
	agentRunner?: ShuiTaskAgentRunner;
	/** Zentao UI base derived from the zentao MCP server config, when one is enabled. */
	zentaoBase?: string;
	/** Replaces process spawning in tests. */
	launch?: (command: string, args: string[], env?: Record<string, string>) => void;
	/** Replaces coding-agent detection in tests so the result does not depend on the host PATH. */
	agents?: CodingAgentInfo[];
	/** Starts the detached generic auto runner; service.act wires the real one. */
	spawnAuto?: (itemId: string) => void;
	openUrl?: (url: string) => void;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	/** Called from autoHandle: the tick writes its own `auto_handle` event, so no `act_*` row. */
	auto?: boolean;
	/** Used to load identity/profile for drafts and Zentao prompts. */
	agentDir?: string;
}

function createDraftSubmitTool(capture: { text?: string }): ToolDefinition {
	return defineTool({
		name: "shui_draft_submit",
		label: "提交回复草稿",
		description: "提交替用户起草的回复正文；只调用一次。",
		parameters: Type.Object({
			text: Type.String({ description: "回复正文，不要解释、引号或邮件头" }),
		}),
		execute: async (_toolCallId, params) => {
			if (capture.text !== undefined) {
				return { content: [{ type: "text" as const, text: "本轮已经提交过草稿，不要重复调用。" }], details: {} };
			}
			capture.text = typeof params.text === "string" ? params.text : "";
			return { content: [{ type: "text" as const, text: "已提交草稿。" }], details: {} };
		},
	});
}

export function defaultAction(item: ItemRow): ActionKind | "none" {
	const payload = parsePayload(item);
	if (payload.origin === "zentao") return "open_zentao";
	// A memory task is work to do, not a document to read. Its payload.path is the internal
	// memory file, so "open" would put the note in an editor instead of starting the work.
	if (item.server === MEMORY_SERVER) return "agent";
	// Triage assigned this item to a work agent (e.g. a Prometheus alert). "马上做" must dispatch
	// it; falling through to suggested=open has no URL and just shows a manual message.
	if (item.auto_kind === "agent") return "agent";
	if (item.auto_kind === "draft" && isDraftCandidate(payload)) return "reply_draft";
	switch (item.suggested) {
		case "draft_reply":
			return isDraftCandidate(payload) ? "reply_draft" : "none";
		case "open":
			return "open";
		default:
			if (isRecord(payload.reply)) return "reply_draft";
			if (payload.url || payload.path) return "open";
			return "none";
	}
}

/** ton itself: the compiled binary, or node + the cli script. `TON_BIN` overrides. */
function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function shellJoin(args: readonly string[]): string {
	return args.map(shellQuote).join(" ");
}

/**
 * Ask the coding agent to report back when it is done, so the desktop activity feed can show the
 * closed loop. The prompt is only built when `ton` can actually be invoked (TON_BIN, or node + the
 * cli script); a bare interpreter would produce a command that cannot work.
 */
function noteInstruction(item: ItemRow, env: NodeJS.ProcessEnv): string | undefined {
	const command = tonCommand(env);
	if (command.length === 1 && /^(node|bun)(\.exe)?$/i.test(basename(command[0]))) return undefined;
	return [
		"",
		"结束时把结果回写给 ton，桌面端据此显示完整闭环。命令已按本机环境生成，原样执行，只替换尖括号里的内容；message 里不要出现单引号：",
		`  ${shellJoin(command)} assistant note ${shellJoin([item.id])} --status <progress|done|blocked|failed> --message '<一句话结果：改了什么、commit hash、禅道是否已回写>'`,
		"没做完也可以先用 --status progress 回写一次进展。命令失败可以忽略，不影响任务本身。",
	].join("\n");
}

/** Arguments that make `terminal` run `command`; terminals differ in the flag. */
export function terminalArgs(terminal: string, command: string[]): string[] {
	const name = basename(terminal);
	if (name.includes("gnome-terminal") || name.includes("kgx")) return ["--", ...command];
	if (name.includes("xfce4-terminal") || name.includes("mate-terminal")) {
		return ["-x", ...command];
	}
	return ["-e", ...command];
}

function zentaoPrompt(
	item: ItemRow,
	payload: Record<string, unknown>,
	base: string | undefined,
	env: NodeJS.ProcessEnv,
	identity?: string,
): string {
	const type = str(payload.type);
	const id = str(payload.id);
	const lines = [
		identity?.trim() ? `你的设定：\n${identity.trim()}\n` : "",
		type === "bug"
			? `处理禅道 Bug #${id}：${str(payload.title)}`
			: `处理禅道${type === "task" ? "任务" : "待办"} #${id}：${str(payload.name) || item.title}`,
	].filter(Boolean);
	for (const [label, key] of [
		["状态", "status"],
		["优先级", "pri"],
		["严重程度", "severity"],
		["截止", "deadline"],
		["所属", "productName"],
	] as const) {
		if (payload[key] !== undefined) lines.push(`${label}：${str(payload[key])}`);
	}
	const body = str(payload.steps) || str(payload.desc);
	if (body) lines.push("", type === "bug" ? "复现步骤：" : "描述：", body);
	const url = zentaoUrl(base, payload);
	if (url) lines.push("", `链接：${url}`);
	if (type === "bug") {
		// 用户 2026-11-19 定调：主动修、主动提交、主动回写禅道，不要停下来等确认。
		lines.push(
			"",
			"按下面的流程一次做完，不要停在给方案，也不要等我确认：",
			`1. 在 GitLab（${GITLAB_BASE}）找到对应仓库。${AGENT_CWD} 下已有克隆就直接复用（先 git pull），没有就 clone 到 ${AGENT_CWD}/<repo>。`,
			`2. 从最新主干切修复分支 bug/${id}-<简短英文>，只改与这个 bug 相关的代码。`,
			"3. 改完跑该仓库最基本的构建或测试；跑不起来就在汇报里说明原因。",
			`4. 提交代码：第一行写 fix: <bug 标题摘要>（禅道 #${id}），正文写根因和改了哪些文件。`,
			`5. 用 zentao MCP 的 put_bugs_bugID_resolve 把 Bug #${id} 标为已解决：resolution=fixed，comment 写根因、改动要点、commit hash 和分支名，解决版本填 trunk 或对应构建。不要关闭 Bug，关闭留给测试。环境里没有 zentao MCP 工具时，把这段备注全文打印出来，由 ton 代为写入。`,
			"6. 最后用一段话汇报：定位到哪个仓库、改了什么、commit hash、禅道状态更新结果。",
		);
	} else {
		// 用户 2026-11-19 定调：禅道只是其中一种情况；能不能做你自己判断，判断不了也由你（Claude
		// Code）来判断，不要停下来问用户。能做的做掉，只能准备的准备好。
		lines.push(
			"",
			"先判断这件事你能不能替用户做掉或准备好；判断不了也按你的判断先做能做的，不要停下来问用户：",
			`- 能直接做的（改代码、写脚本、整理文档、查资料、跑数据）：直接做完。涉及代码就在 GitLab（${GITLAB_BASE}）定位仓库，${AGENT_CWD} 有克隆就复用（先 git pull），没有就 clone；需要入库就切分支、提交并推送。`,
			"- 只能准备的（需要用户本人出面、需要外部沟通或信息不足）：把能准备的部分都准备好（方案、草稿、清单、数据），最后说明还差什么、需要用户做什么。",
			"- 判断下来不该做或做不了：说明原因和依据，不要猜。",
			`- 禅道回写：任务确实开始动手时用 zentao MCP 的 put_tasks_taskID_start 把进展写进 comment；确实做完了才 put_tasks_taskID_finish。只是准备方案或拿不准时不要改状态。环境里没有对应 MCP 工具就把要写的备注全文打印出来。`,
			"最后用一段话汇报：你的判断、做了什么或准备了什么、涉及的文件或 commit，以及禅道状态是否更新。",
		);
	}
	const note = noteInstruction(item, env);
	if (note) lines.push(note);
	return lines.join("\n");
}

function zentaoUrl(base: string | undefined, payload: Record<string, unknown>): string | undefined {
	const root = base?.replace(/\/+$/, "");
	const type = str(payload.type);
	const id = str(payload.id);
	if (!root || !id || !type) return undefined;
	return `${root}/${type}-view-${id}.html`;
}

function launchDetached(command: string, args: string[], extraEnv?: Record<string, string>): void {
	spawn(command, args, {
		stdio: "ignore",
		detached: true,
		env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
	})
		.on("error", () => {})
		.unref();
}

/** The wrapper beats every 5 minutes; a beat older than this means the launch died without a note. */
export const AGENT_HEARTBEAT_STALE_MS = 15 * 60_000;
/** A launch younger than this counts as running even before its first beat lands. */
const AGENT_LAUNCH_GRACE_MS = 2 * 60_000;

function noteStatus(detail: string | null): string {
	try {
		const parsed = JSON.parse(detail ?? "{}");
		return isRecord(parsed) ? str(parsed.status) : "";
	} catch {
		return "";
	}
}

/**
 * A clicked 马上做 on an item whose auto-dispatched agent is still alive must not start a second
 * agent session for the same task. Liveness is the wrapper heartbeat (`agent_beat`); the first beat
 * lands right before the agent starts, so a young launch counts as running before any beat exists.
 * A final note (done/failed/blocked) ends the flight even if its terminal is still open, so a
 * deliberate redo is not blocked.
 *
 * Exported for the delete guards: an item or feed entry whose agent is still alive must not vanish
 * from under it.
 */
export function runningAgent(
	store: AssistantStore,
	itemId: string,
	now: Date,
): { startedAt: number; minutes: number } | undefined {
	const launch = latestLaunchedEvent(store.db, itemId);
	if (!launch) return undefined;
	const note = store.notesForItem(itemId, launch.id).at(-1);
	if (note && noteStatus(note.detail) !== "progress") return undefined;
	const beat = store.db
		.prepare("SELECT ts FROM events WHERE item_id = ? AND action = 'agent_beat' AND id > ? ORDER BY id DESC LIMIT 1")
		.get(itemId, launch.id) as { ts: string } | undefined;
	const startedAt = Date.parse(launch.ts);
	const beatAt = beat ? Date.parse(beat.ts) : 0;
	const alive =
		beatAt > 0
			? now.getTime() - beatAt <= AGENT_HEARTBEAT_STALE_MS
			: Number.isFinite(startedAt) && now.getTime() - startedAt <= AGENT_LAUNCH_GRACE_MS;
	if (!alive) return undefined;
	const minutes = Number.isFinite(startedAt) ? Math.max(1, Math.round((now.getTime() - startedAt) / 60_000)) : 0;
	return { startedAt, minutes };
}

export async function runAction(
	item: ItemRow,
	requested: ActionKind | undefined,
	context: ActionContext,
	hint?: string,
): Promise<ActionResult> {
	const action = requested ?? defaultAction(item);
	const payload = parsePayload(item);
	const env = context.env ?? process.env;
	const platform = context.platform ?? process.platform;
	const launch = context.launch ?? launchDetached;
	const record = (result: ActionResult): ActionResult => {
		if (!context.auto) {
			context.store.event({
				now: context.now,
				actor: "user",
				action: `act_${action}`,
				itemId: item.id,
				detail: {
					result: result.result,
					message: result.message,
					...(result.text ? { text: result.text } : {}),
					...(result.skip_reason ? { skip_reason: result.skip_reason } : {}),
					...(result.failure_kind ? { failure_kind: result.failure_kind } : {}),
					...(result.context
						? {
								context_messages: result.context.messages,
								context_chars: result.context.chars,
								context_sources: result.context.sources,
							}
						: {}),
				},
			});
		}
		return result;
	};

	switch (action) {
		case "agent": {
			if (CLOSED_STATES.includes(item.state) || item.state === "deleted") {
				return record({
					ok: true,
					action,
					result: "skipped",
					message: "这条事项已经处理过了，没有重复派发。",
				});
			}
			if (item.needs_approval === 1) {
				return record({
					ok: true,
					action,
					result: "manual",
					message: "这条还在等你确认；先确认或拒绝，不会重复派发。",
				});
			}
			if (item.needs_answer === 1) {
				return record({
					ok: true,
					action,
					result: "manual",
					message: "工作代理还在等你回复；先回答它的问题，它会继续。",
				});
			}
			const running = runningAgent(context.store, item.id, context.now);
			if (running) {
				return record({
					ok: true,
					action,
					result: "manual",
					message: `这个任务已经交给工作代理在跑（${running.minutes} 分钟前启动），没有重复派发。`,
				});
			}
			if (duplicateInFlight(context.store, item)) {
				return record({
					ok: true,
					action,
					result: "manual",
					message: "同题任务已经在处理，没有重复派发。",
				});
			}
			if (!context.spawnAuto) {
				return record({ ok: false, action, result: "manual", message: "没有可用的工作代理入口。" });
			}
			try {
				context.spawnAuto(item.id);
			} catch (error) {
				return record({
					ok: false,
					action,
					result: "failed",
					message: `启动工作代理失败：${error instanceof Error ? error.message : String(error)}`,
				});
			}
			const observed = str(payload.observedAt) || item.first_seen_at;
			context.store.transaction(() => {
				context.store.event({
					now: context.now,
					actor: context.auto ? "system" : "user",
					action: "auto_handle",
					itemId: item.id,
					detail: {
						kind: "agent",
						ok: true,
						observed,
						result: "launched",
						message: "你点了马上做，已交给工作代理",
					},
				});
				context.store.setState(item.id, { to: "working", now: context.now, actor: "system", reason: "act_agent" });
			});
			return record({
				ok: true,
				action,
				result: "launched",
				message: "已交给工作代理，进展会出现在动态里。",
			});
		}
		case "reply_draft": {
			const reply = isRecord(payload.reply) ? payload.reply : undefined;
			// The tick may have pre-drafted this exact version already (autoHandle); reuse it so the
			// click is instant. A new incoming message or a user hint forces a fresh draft.
			const observed = str(payload.observedAt) || item.first_seen_at;
			if (!hint) {
				for (const event of context.store.eventsForItem(item.id).reverse()) {
					if (event.action !== "auto_handle" || !event.detail) continue;
					try {
						const detail = JSON.parse(event.detail) as { kind?: string; observed?: string; text?: string };
						if (detail.kind === "draft" && detail.observed === observed && detail.text) {
							return record({
								ok: true,
								action,
								result: "draft",
								message: "草稿已备好（自动生成）",
								text: detail.text,
							});
						}
					} catch {
						// Malformed event detail; fall through to a fresh draft.
					}
				}
			}
			const draftContext = resolveDraftContext(item, payload, context.agentDir);
			const assessment = assessDraftContext(draftContext);
			if (!assessment.eligible) {
				return record({
					ok: true,
					action,
					result: "skipped",
					message: `上下文不足，未生成草稿：${assessment.message ?? "缺少会话内容"}`,
					skip_reason: assessment.reason ?? "no_message_text",
					context: {
						messages: assessment.messageCount,
						chars: assessment.chars,
						sources: draftContext.sources,
					},
				});
			}
			const agentRunner = context.agentRunner ?? runShuiTaskAgent;
			const persona = context.agentDir
				? readShuiContext(context.agentDir, {
						maxProfileBytes: 2048,
						sections: ["communication", "preferences", "people"],
					})
				: undefined;
			const baseSystem = persona?.profile.trim()
				? `${DRAFT_SYSTEM}\n\n用户画像（用于模仿用户本人的语气与用词；不要写成自我介绍，不要照抄）：\n${persona.profile.trim()}`
				: DRAFT_SYSTEM;
			const system = `${baseSystem}\n\n需要提交时调用一次 shui_draft_submit 提交回复正文；只调用一次。`;
			const capture: { text?: string } = {};
			try {
				await agentRunner({
					agentDir: context.agentDir ?? "",
					cwd: context.agentDir ?? process.cwd(),
					systemPrompt: system,
					prompt: buildDraftPrompt(item, hint, draftContext),
					customTools: [createDraftSubmitTool(capture)],
					role: "draft",
					task: "draft",
					modelRef: context.settings.triageModel,
					timeoutMs: context.settings.maxTriageMs,
				});
			} catch (error) {
				const message = errorMessage(error);
				const timeout =
					(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) ||
					/超时|timeout|timed out/i.test(message);
				return record({
					ok: false,
					action,
					result: "failed",
					message: timeout ? "起草超时，未生成草稿" : `起草失败：${clip(message, 200)}`,
					failure_kind: timeout ? "timeout" : "model_error",
				});
			}
			const raw = capture.text ?? "";
			const text = raw.trim().replace(/^["“「]|["”」]$/g, "");
			if (!text) {
				return record({
					ok: false,
					action,
					result: "failed",
					message: "模型没有返回草稿",
					failure_kind: "empty_response",
				});
			}
			const where = reply ? "会话" : "邮件";
			return record({ ok: true, action, result: "draft", message: `草稿已生成，复制后在${where}里发送`, text });
		}
		case "open_zentao": {
			if (CLOSED_STATES.includes(item.state) || item.state === "deleted") {
				return record({
					ok: true,
					action,
					result: "skipped",
					message: "这条事项已经处理过了，没有重复派发。",
				});
			}
			if (payload.origin !== "zentao") {
				return record({ ok: false, action, result: "failed", message: "不是禅道事项" });
			}
			const running = runningAgent(context.store, item.id, context.now);
			if (running) {
				const message = `这个任务已经交给编码代理在跑了（${running.minutes} 分钟前启动），没有重复派发。要重新派发请先关闭那个终端。`;
				context.store.event({
					now: context.now,
					actor: context.auto ? "system" : "user",
					action: "act_refused",
					itemId: item.id,
					detail: { action, reason: "agent_running", message },
				});
				return { ok: true, action, result: "manual", message };
			}
			if (duplicateInFlight(context.store, item)) {
				const message = "同题任务已经在处理，没有重复派发。";
				context.store.event({
					now: context.now,
					actor: context.auto ? "system" : "user",
					action: "act_refused",
					itemId: item.id,
					detail: { action, reason: "duplicate_in_flight", message },
				});
				return { ok: true, action, result: "manual", message };
			}
			const persona = context.agentDir
				? readShuiContext(context.agentDir, {
						maxProfileBytes: 2048,
						sections: ["work", "projects", "communication"],
					})
				: undefined;
			const prompt = zentaoPrompt(item, payload, context.zentaoBase, env, persona?.identity);
			const agent = resolveCodingAgent(context.settings.codingAgent, {
				env,
				...(context.agents ? { agents: context.agents } : {}),
			});
			if (!agent.info.available) {
				const workName = context.settings.workAgentName?.trim() || DEFAULT_WORK_AGENT_NAME;
				return record({
					ok: false,
					action,
					result: "manual",
					message: `配置的${workName}「${agent.label}」不可用（没有找到可执行文件）。请在设置里重新选择，或改回自动。`,
				});
			}
			// This loop is unattended: pre-approve only the Zentao reads and write-backs the prompt
			// asks for. Create/delete tools stay behind the normal gate.
			const allowedTools =
				agent.id === "claude"
					? [
							`mcp__${item.server}__get_my_tasks`,
							`mcp__${item.server}__get_my_bugs`,
							`mcp__${item.server}__get_my_todos`,
							`mcp__${item.server}__get_tasks_taskID`,
							`mcp__${item.server}__get_bugs_bugID`,
							`mcp__${item.server}__get_stories_storyID`,
							`mcp__${item.server}__put_tasks_taskID_start`,
							`mcp__${item.server}__put_tasks_taskID_finish`,
							`mcp__${item.server}__put_bugs_bugID_resolve`,
						]
					: undefined;
			const invocation = agentInvocation(agent.id, prompt, {
				env,
				allowedTools,
				agentDir: context.agentDir,
			});
			const coder = invocation.file;
			const coderArgs = invocation.args;
			const label = agent.label;
			// The agent is told to report its own progress, but a crash or a forgotten note must not
			// leave the item stuck at "launched". The wrapper ignores SIGHUP/SIGINT/SIGTERM so a
			// closed window or Ctrl-C still runs the writeback, beats `ton assistant beat` every 5
			// minutes while the agent process lives (the feed shows 运行中), and turns the exit code
			// into a note either way. The agent runs in a subshell that resets those signals to
			// default first, so it still dies with the terminal instead of lingering on a dead pty.
			// The note is marked `--wrapper` so it only fills a gap: once the agent reported a
			// terminal result, a later exit-129 note must not demote a finished task to failed.
			const noteRun = shellJoin(tonCommand(env));
			const beat = `${noteRun} assistant beat ${shellJoin([item.id])}`;
			const writeback =
				platform === "win32"
					? ""
					: `if [ "$ec" -eq 0 ]; then ${noteRun} assistant note ${shellJoin([item.id])} --wrapper --status done --message '编码代理会话结束（exit 0）' >/dev/null 2>&1; elif [ "$ec" -ge 128 ]; then ${noteRun} assistant note ${shellJoin([item.id])} --wrapper --status failed --message "编码代理被中断（exit $ec：129 为终端关闭，130 为 Ctrl-C）" >/dev/null 2>&1; else ${noteRun} assistant note ${shellJoin([item.id])} --wrapper --status failed --message "编码代理异常退出（exit $ec）" >/dev/null 2>&1; fi; `;
			const verify =
				platform === "win32" ? "" : `nohup ${noteRun} assistant verify ${shellJoin([item.id])} >/dev/null 2>&1 & `;
			// Existing terminal servers do not inherit our spawn env, so export the scoped guard
			// variables inside the shell command itself before starting the coding agent.
			const guardExports = invocation.env
				? Object.entries(invocation.env)
						.map(([key, value]) => `export ${key}=${shellQuote(value)}; `)
						.join("")
				: "";
			const handlePath = context.agentDir ? autoRunPath(context.agentDir, item.id) : "";
			const registerHandle = handlePath
				? `mkdir -p ${shellQuote(handlePath.slice(0, handlePath.lastIndexOf("/")))}; printf '{"item_id":"%s","pid":%d,"started_at":"%s","kind":"terminal"}\n' ${shellQuote(item.id)} $$ ${shellQuote(context.now.toISOString())} > ${shellQuote(handlePath)}; `
				: "";
			const removeHandle = handlePath ? `rm -f ${shellQuote(handlePath)}; ` : "";
			const command =
				platform === "win32"
					? [coder, ...coderArgs]
					: [
							"bash",
							"-lc",
							`${guardExports}trap '' HUP INT TERM; cd ${shellQuote(AGENT_CWD)} || exit 1; ${registerHandle}${beat} >/dev/null 2>&1; ( trap - HUP INT TERM; while sleep 300 && kill -0 $$ 2>/dev/null; do ${beat} >/dev/null 2>&1; done ) >/dev/null 2>&1 & beat_pid=$!; ( trap - HUP INT TERM; exec "$0" "$@" ); ec=$?; kill "$beat_pid" 2>/dev/null; ${writeback}${verify}${removeHandle}exit $ec`,
							coder,
							...coderArgs,
						];
			if (platform === "win32") {
				// A detached console process gets its own window; no cmd.exe, so the prompt is never re-parsed.
				launch(command[0], command.slice(1), invocation.env);
				return record({ ok: true, action, result: "launched", message: `已在新窗口打开 ${label}`, text: prompt });
			}
			if (platform === "darwin") {
				return record({
					ok: true,
					action,
					result: "manual",
					message: `复制下面的内容到 ${label} 里处理`,
					text: prompt,
				});
			}
			const terminal = context.settings.terminal || env.TERMINAL || "xfce4-terminal";
			launch(terminal, terminalArgs(terminal, command), invocation.env);
			return record({
				ok: true,
				action,
				result: "launched",
				message: `已在 ${basename(terminal)} 打开 ${label}`,
				text: prompt,
			});
		}
		case "open": {
			const refs = isRecord(payload.refs) ? payload.refs : undefined;
			const attrs = isRecord(payload.attrs) ? payload.attrs : undefined;
			const url = payload.origin === "zentao" ? zentaoUrl(context.zentaoBase, payload) : str(payload.url);
			const path = str(payload.path) || (refs ? str(refs.path) : "") || (attrs ? str(attrs.path) : "");
			const target = url || path;
			if (!target) {
				// No machine-openable target: tell the user where to look instead of failing quietly.
				const name = refs ? str(refs.name) || str(refs.peer) : "";
				return record({
					ok: true,
					action,
					result: "manual",
					message: name ? `请到来源里打开「${name}」` : item.context || "没有可打开的来源",
				});
			}
			(context.openUrl ?? openBrowser)(target);
			return record({ ok: true, action, result: "launched", message: `已打开 ${clip(target, 60)}` });
		}
		default:
			return record({ ok: true, action: "none", result: "manual", message: item.why || "这条需要你手动处理" });
	}
}
