/** Generic auto-handle: a tool-enabled ton prompt for any inbox item triage marked `agent`. */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tonCommand } from "../../utils/ton-command.ts";
import { notifyAutoTask, runAutoTask } from "../auto-task.ts";
import { getAssistantDir } from "./paths.ts";
import { AssistantStore } from "./store.ts";
import type { ItemRow } from "./types.ts";
import { parsePayload, toView } from "./view.ts";

export function autoTaskPrompt(item: ItemRow): string {
	const view = toView(item);
	const payload = parsePayload(item);
	const ci = payload.origin === "github-actions";
	const repo = typeof payload.repo === "string" ? payload.repo : "";
	const repoRoot = typeof payload.repoRoot === "string" ? payload.repoRoot : "";
	const roots = Array.isArray(payload.repoRoots)
		? payload.repoRoots.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
		: [];
	const lines = [
		"你是 ton 的自动执行代理。替用户处理这条事项，先判断你能否在本地完成或准备好：",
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
			repoRoot ? `本地仓库：${repoRoot}` : "本地仓库尚未定位。",
			roots.length > 0
				? `只能在以下根目录中按 git remote origin 精确匹配 ${repo}：${roots.join("、")}。不要修改不匹配的仓库。`
				: "如果没有明确的本地仓库，直接标记 blocked，不要猜仓库。",
			"允许在确认匹配的仓库中修改代码、运行测试、在当前分支 commit 并 push。",
			"push 前必须运行相关测试/构建；测试失败不得 push；禁止 force push；禁止修改其他仓库或无关文件。",
			"如果不能准确定位仓库或无法安全修复，标记 blocked 并说明缺少什么。",
		);
	} else {
		lines.push(
			"边界：",
			"- 能在本地做的（代码、脚本、文档、查资料、整理数据）直接做完；只能准备的，把方案/草稿/清单准备好。",
			"- 不要发送任何消息，不要修改外部系统，不要做不可逆或对外的操作（推送、发布、删除远端数据等）；这些只写清楚需要用户做什么。",
			"- 涉及代码时在配置的本地仓库根目录中找仓库，可改本地文件；不要推到远端。",
		);
	}
	lines.push(
		"",
		`结束时必须回写：ton assistant note ${item.id} --status done|blocked|failed|progress --message '<一句话：做了什么/准备了什么/还缺什么>'`,
		"只有确实完成本地工作才用 done；需要用户或外部配合用 blocked。",
	);
	return lines.filter(Boolean).join("\n");
}

export function getAutoLogPath(agentDir: string, itemId: string): string {
	const dir = join(getAssistantDir(agentDir), "auto");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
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

/** Run one auto task synchronously in the caller (the detached wrapper does this). */
export async function executeAutoItem(
	agentDir: string,
	itemId: string,
): Promise<{ ok: boolean; status: string; error?: string }> {
	const store = AssistantStore.open(agentDir);
	try {
		const item = store.getItem(itemId);
		if (!item) throw new Error(`unknown item ${itemId}`);
		if (item.state === "deleted") throw new Error(`item ${itemId} was deleted`);
		if (item.state !== "working") {
			store.setState(item.id, { to: "working", now: new Date(), actor: "system", reason: "auto_item" });
		}
		const payload = parsePayload(item);
		const repoRoot = typeof payload.repoRoot === "string" ? payload.repoRoot : "";
		const result = await runAutoTask({
			name: `auto:${item.title}`.slice(0, 60),
			agentDir,
			cwd: repoRoot && existsSync(repoRoot) ? repoRoot : (process.env.HOME ?? agentDir),
			prompt: autoTaskPrompt(item),
			timeoutSeconds: 1800,
			logPath: getAutoLogPath(agentDir, item.id),
		});
		if (result.ok) {
			notifyAutoTask({
				title: `已自动处理：${item.title}`,
				body: "本地能做的已完成或已准备好，详情见动态。",
				urgency: "P3",
				key: `auto-item-${item.id}-done`,
				source: "auto",
				ref: item.id,
				agentDir,
			});
		} else {
			notifyAutoTask({
				title: `自动处理失败：${item.title}`,
				body: `${result.status}${result.error ? ` · ${result.error.slice(-300)}` : ""}`,
				urgency: "P2",
				key: `auto-item-${item.id}-failed`,
				source: "auto",
				ref: item.id,
				agentDir,
			});
		}
		return result;
	} finally {
		store.close();
	}
}
