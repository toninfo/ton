/** Generic auto-handle: a tool-enabled ton prompt for any inbox item triage marked `agent`. */

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { tonCommand } from "../../utils/ton-command.ts";
import { notifyAutoTask, runAutoTask } from "../auto-task.ts";
import { type AutoContext, appendLesson, formatAutoContext, gatherAutoContext } from "./auto-context.ts";
import { type GhRun, ghRunList } from "./github-runs.ts";
import { acquireWorkspaceLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";
import { resolveWorkspace } from "./repo-match.ts";
import { loadSettings } from "./settings.ts";
import { AssistantStore } from "./store.ts";
import type { AssistantSettings, ItemRow } from "./types.ts";
import { isRecord } from "./util.ts";
import { parsePayload, toView } from "./view.ts";

function payloadText(payload: Record<string, unknown>, key: string): string {
	const value = payload[key];
	return typeof value === "string" ? value : "";
}

export function autoTaskPrompt(
	item: ItemRow,
	settings: AssistantSettings,
	context: AutoContext,
	answers: string[],
): string {
	const view = toView(item);
	const payload = parsePayload(item);
	const ci = payload.origin === "github-actions";
	const repo = payloadText(payload, "repo");
	const workspace = resolveWorkspace(settings, payload, `${item.title}\n${item.context ?? ""}`);
	const roots = settings.repoRoots.filter(Boolean);
	const pushAllowed = settings.autoPush === "all" || (ci && settings.autoPush === "ci");
	const lines = [
		"你是 ton 特助:Aies，是用户本人的特助。替用户处理这条事项，先判断你能否在本地完成或准备好：",
		"",
		`标题：${view.title}`,
		`来源：${view.source_label}`,
		`说明：${view.why}`,
		view.context ? `上下文：${view.context}` : "",
		view.excerpt ? `原文：\n${view.excerpt}` : "",
		"",
	];
	if (ci) {
		lines.push(
			"这是 GitHub Actions 失败自动修复任务。",
			`仓库：${repo}`,
			workspace
				? `本地仓库：${workspace.path}（匹配方式：${workspace.how}）`
				: "本地仓库尚未定位，直接标记 blocked，不要猜目录。",
			roots.length > 0
				? `如果需要在根目录里按 git remote origin 精确匹配 ${repo}：${roots.join("、")}。不要修改不匹配的仓库。`
				: "",
			"先确认这次失败是否仍然有效：在匹配的仓库里运行 `gh run list -R <repo> --workflow <workflow> --branch <branch> --limit 5`。",
			"- 若失败之后已有成功的运行：不要改代码，直接回写 done，evidence 写“已恢复：<run URL>”。",
			"- 若已有更新的运行还在进行：不要改代码，回写 verifying，evidence 写 run URL，等下一轮判断。",
			"- 若最新结果仍是失败：继续修复。",
			pushAllowed
				? "允许在这个仓库修改代码、运行测试、在当前分支 commit 并 push。push 前必须运行相关测试/构建；测试失败不得 push；禁止 force push；禁止修改 CI 配置来绕过检查；禁止修改其他仓库。"
				: "只允许本地修改和验证，不要 commit、不要 push；把改动和验证结果写清楚。",
			"推送后必须跟踪这个 commit 的结果：`gh run list --commit <sha> --limit 1` 或 `gh run watch <run-id> --exit-status`。绿了再 done，evidence 写测试命令、commit sha 和 CI URL；红了继续修；等待超时或运行被取消（通常是有更新的提交）则回写 verifying 并给出 run URL。",
		);
	} else {
		const allowPublish = payload.allow_publish === true;
		lines.push(
			"边界：",
			"- 能在本地做的（代码、脚本、文档、查资料、整理数据）直接做完；只能准备的，把方案/草稿/清单准备好。",
			allowPublish
				? "- 这条任务已获准执行任务说明里写明的对外发布动作（仅限该范围）；不要发送任何消息，不要改其他外部系统，不要做任务范围外的删除。"
				: "- 不要发送任何消息，不要修改外部系统，不要做不可逆或对外的操作（推送、发布、删除远端数据等）；这些只写清楚需要用户做什么。",
			workspace
				? `最可能的工作区：${workspace.path}（匹配方式：${workspace.how}）。动手前先用 git remote origin 核实。`
				: "涉及代码时在配置的本地仓库里找；先用 git remote origin 精确匹配，不确定就 blocked，不要猜。",
			"- 不要修改与任务无关的仓库或文件。",
			"- 如果上下文不足以执行，先读 source_path 指向的任务文件，按里面的步骤做。",
			allowPublish
				? "- 如果任务要等构建/部署完成：每 60–120 秒轮询一次，最多等到本次代理超时前 5 分钟；成功就继续发布，失败或被中止就 blocked 并写明原因，不要只查一次就放弃。"
				: "",
		);
	}
	lines.push(
		"",
		"工作方式：",
		"- 先读下面的记忆/知识/技能线索并核实，再动手；它们可能过时。",
		"- 关键节点用大气泡告知，不要每个命令都发：开始处理、定位到根因或形成计划、推送/等待外部结果、需要用户回答。命令：",
		`  ton assistant notify --bubble --source auto --ref ${item.id} --title '<短标题>' --body '<一句话进展>' --urgency P3`,
		"- 通知文案用「顽皮又暴躁的女强人」口吻：短、拽、带点不耐烦，可以吐槽事情，但不要辱骂用户；任务名、结果、链接等信息必须准确。不要每条都用同一个开头。",
		"- 需要用户决策或提供信息时，不要猜：",
		`  ton assistant note ${item.id} --status waiting_user --message '<具体问题>'`,
		`  并同时发一条气泡，body 里写明怎么回答：ton assistant answer ${item.id} --text '<回答>'。用户回答后会自动继续这个事项。`,
		"- 结束时必须回写：",
		`  ton assistant note ${item.id} --status done|blocked|failed|progress|verifying --message '<一句话：做了什么/还缺什么>' --evidence '<跑了什么测试/构建、commit sha、CI 或结果 URL>'`,
		"只有确实完成且有证据才用 done；需要用户或外部配合用 blocked/waiting_user；等待 CI/部署用 verifying；失败但可重试用 failed。",
	);
	if (item.server === "ton-memory" || (isRecord(payload.refs) && typeof payload.refs.memory_id === "string")) {
		lines.push(
			"这是 ton 的任务（memory）：成功完成后还要用 `ton assistant ack <item> --state done` 关闭并回写任务，确认 memory 里的任务变成 done。",
		);
	}
	if (answers.length > 0) {
		lines.push("", "用户已经回答过的问题（继续处理，不要重复问）：");
		for (const answer of answers) lines.push(`- ${answer}`);
	}
	const contextText = formatAutoContext(context);
	if (contextText) lines.push("", contextText);
	return lines.filter(Boolean).join("\n");
}

export function getAutoLogPath(agentDir: string, itemId: string): string {
	const dir = join(getAssistantDir(agentDir), "auto");
	return join(dir, `${itemId}.log`);
}

/** Detached entry: `ton assistant auto <item-id>` claims the item and runs the prompt. */
export function spawnDetachedAuto(agentDir: string, itemId: string): void {
	const [command, ...prefix] = tonCommand();
	const child = spawn(command, [...prefix, "assistant", "auto", itemId], {
		cwd: agentDir,
		stdio: "ignore",
		detached: process.platform !== "win32",
		windowsHide: true,
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.on("error", () => {});
	child.unref();
}

/** Write a note as the wrapper (never closes the item; fills gaps only). */
function wrapperNote(
	store: AssistantStore,
	item: ItemRow,
	status: "progress" | "blocked" | "failed" | "verifying" | "waiting_user",
	message: string,
	now: Date,
	extra: Record<string, unknown> = {},
): void {
	if (item.state === "done" || item.state === "deleted") return;
	const launch = store.db
		.prepare(
			`SELECT * FROM events WHERE item_id = ?
			   AND action IN ('auto_handle', 'act_open_zentao')
			   AND json_extract(detail, '$.result') = 'launched'
			 ORDER BY id DESC LIMIT 1`,
		)
		.get(item.id) as { id: number; run_id: number | null; ts: string } | undefined;
	const previous = launch ? store.notesForItem(item.id, launch.id).at(-1) : undefined;
	if (previous) {
		try {
			const detail = JSON.parse(previous.detail ?? "{}") as { status?: string };
			if (detail.status && detail.status !== "progress") return;
		} catch {
			// Old rows: treat as non-terminal.
		}
	}
	store.event({
		now,
		actor: "agent",
		action: "agent_note",
		itemId: item.id,
		runId: launch?.run_id ?? undefined,
		detail: { status, message, wrapper: true, ...extra },
	});
	if (status !== "verifying" && item.state === "working") {
		store.setState(item.id, { to: "reported", now, actor: "system", reason: `agent_wrapper_${status}` });
	}
}

function bubbleNotify(
	agentDir: string,
	settings: AssistantSettings,
	item: ItemRow,
	phase: string,
	title: string,
	body: string,
	urgency: "P2" | "P3",
): void {
	notifyAutoTask({
		title,
		body,
		urgency,
		key: `auto-item-${item.id}-${phase}`,
		source: "auto",
		ref: item.id,
		agentDir,
		bubble: settings.autoBubble,
	});
}

interface FailureAssessment {
	state: "recovered" | "waiting" | "repair" | "unknown";
	run?: GhRun;
}

/** Is the failure still current? A newer green run means the item is already resolved. */
function assessFailure(payload: Record<string, unknown>): FailureAssessment {
	const repo = payloadText(payload, "repo");
	const workflow = payloadText(payload, "workflow");
	const branch = payloadText(payload, "branch");
	const observed = Date.parse(payloadText(payload, "observedAt"));
	if (!repo || !workflow || !branch || !Number.isFinite(observed)) return { state: "unknown" };
	const runs = ghRunList(repo, workflow, branch);
	if (!runs || runs.length === 0) return { state: "unknown" };
	const latest = runs[0];
	const createdAt = latest.createdAt ? Date.parse(latest.createdAt) : Number.NaN;
	if (!Number.isFinite(createdAt) || createdAt <= observed) return { state: "repair" };
	if (latest.status !== "completed") return { state: "waiting", run: latest };
	if (latest.conclusion === "success") return { state: "recovered", run: latest };
	return { state: "repair", run: latest };
}

/** Run one auto task synchronously in the caller (the detached wrapper does this). */
export async function executeAutoItem(
	agentDir: string,
	itemId: string,
): Promise<{ ok: boolean; status: string; error?: string }> {
	const store = AssistantStore.open(agentDir);
	const settings = loadSettings(agentDir).settings;
	let interval: NodeJS.Timeout | undefined;
	try {
		const item = store.getItem(itemId);
		if (!item) throw new Error(`unknown item ${itemId}`);
		if (item.state === "deleted") throw new Error(`item ${itemId} was deleted`);
		if (item.state !== "working") {
			store.setState(item.id, { to: "working", now: new Date(), actor: "system", reason: "auto_item" });
		}
		const payload = parsePayload(item);
		const now = new Date();

		// 1. A failure that a newer commit already fixed needs no repair.
		if (payload.origin === "github-actions") {
			const assessment = assessFailure(payload);
			if (assessment.state === "recovered") {
				const evidence = assessment.run?.url ?? "";
				store.event({
					now,
					actor: "system",
					action: "agent_note",
					itemId: item.id,
					detail: { status: "done", message: "失败之后已有成功的运行，无需修复。", evidence },
				});
				store.setState(item.id, { to: "done", now, actor: "system", reason: "already_recovered" });
				bubbleNotify(
					agentDir,
					settings,
					item,
					"recovered",
					`行啊，早没事了：${item.title}`,
					"这破失败已经被后面的提交盖过去了，白紧张。",
					"P3",
				);
				appendLesson(agentDir, `跳过 ${item.title}：更新的运行已成功 ${evidence}`);
				return { ok: true, status: "already-recovered" };
			}
			if (assessment.state === "waiting") {
				const evidence = assessment.run?.url ?? "";
				store.event({
					now,
					actor: "system",
					action: "agent_note",
					itemId: item.id,
					detail: { status: "verifying", message: "已有更新的运行在进行，等结果再决定是否修复。", evidence },
				});
				store.setState(item.id, { to: "reported", now, actor: "system", reason: "ci_waiting" });
				bubbleNotify(
					agentDir,
					settings,
					item,
					"waiting-ci",
					`催什么，等 CI：${item.title}`,
					"新提交还在跑，急也没用，出来我再说。",
					"P3",
				);
				return { ok: true, status: "waiting-ci" };
			}
		}

		// 2. Context, workspace and the per-workspace lock.
		const context = await gatherAutoContext(agentDir, settings, item);
		const workspace = resolveWorkspace(settings, payload, `${item.title}\n${item.context ?? ""}`);
		const target = workspace?.path ?? homedir();
		const lock = await acquireWorkspaceLock(agentDir, target, item.id);
		if (!lock) {
			wrapperNote(store, item, "progress", "另一个自动任务正在使用同一个工作区，已排队，下一轮再试。", new Date(), {
				queued: true,
			});
			return { ok: false, status: "workspace-busy" };
		}
		try {
			bubbleNotify(
				agentDir,
				settings,
				item,
				"started",
				`啧，又来活了：${item.title}`,
				"行吧，我看看是谁又在给我找事。别催，等我消息。",
				"P3",
			);
			const answers = store
				.eventsForItem(item.id)
				.filter((event) => event.action === "answer")
				.slice(-3)
				.map((event) => {
					try {
						return String((JSON.parse(event.detail ?? "{}") as { text?: string }).text ?? "");
					} catch {
						return "";
					}
				})
				.filter(Boolean);
			// Heartbeat: liveness for the tick's stale-run reclaim, independent of model output.
			interval = setInterval(() => {
				try {
					store.event({ now: new Date(), actor: "agent", action: "agent_beat", itemId: item.id });
				} catch {
					// The store may be closing; the wrapper note will still run.
				}
			}, 60_000);
			const result = await runAutoTask({
				name: `auto:${item.title}`.slice(0, 60),
				agentDir,
				cwd: target,
				prompt: autoTaskPrompt(item, settings, context, answers),
				timeoutSeconds: 1800,
				logPath: getAutoLogPath(agentDir, item.id),
				env: { TON_AUTO_ITEM: item.id },
			});
			clearInterval(interval);
			interval = undefined;
			if (result.ok) {
				wrapperNote(
					store,
					item,
					"blocked",
					"编码代理已退出（退出码 0），但没有回写结果。需要查看日志确认它做了什么。",
					new Date(),
				);
				bubbleNotify(
					agentDir,
					settings,
					item,
					"finished",
					`收工：${item.title}`,
					"本地能干的我都干完了，剩下的自己看动态。",
					"P3",
				);
				appendLesson(agentDir, `ended ${item.title}${workspace ? ` @ ${workspace.path}` : ""}`);
			} else {
				wrapperNote(
					store,
					item,
					"failed",
					`自动处理失败：${result.status}${result.error ? ` · ${result.error.slice(-300)}` : ""}`,
					new Date(),
				);
				bubbleNotify(
					agentDir,
					settings,
					item,
					"failed",
					`翻车了，自己看：${item.title}`,
					`啧，搞砸了：${result.status}${result.error ? ` · ${result.error.slice(-160)}` : ""}`,
					"P2",
				);
				appendLesson(agentDir, `failed ${item.title}：${result.status}`);
			}
			return result;
		} finally {
			lock.release();
		}
	} finally {
		if (interval) clearInterval(interval);
		store.close();
	}
}
