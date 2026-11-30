/** Detached repair for one log-watch excerpt. Runs a generic ton prompt; the agent decides what
 * to fix. The runner owns the user-facing notification. */

import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { notifyAutoTask, runAutoTask } from "../auto-task.ts";
import { loadWatchState, noteRun, saveWatchState, watchLogPath } from "./state.ts";

interface Outcome {
	kind: "fixed" | "nofix" | "need_user";
	summary: string;
}

function parseOutcome(log: string): Outcome {
	const result = [...log.matchAll(/WATCH_RESULT:\s*(nofix|need_user|fixed)/gi)].at(-1)?.[1]?.toLowerCase();
	const summary = [...log.matchAll(/WATCH_SUMMARY:\s*(.+)/gi)].at(-1)?.[1]?.trim() ?? "";
	if (result === "nofix") return { kind: "nofix", summary };
	if (result === "need_user") return { kind: "need_user", summary };
	return { kind: "fixed", summary };
}

function promptFor(signature: string, excerpt: string): string {
	return [
		"你是 ton 的日志自愈代理。下面是 ton/采集器/MCP/本地脚本日志里**新增**的错误片段",
		"（格式 `文件:行号: 内容`，已去掉历史，不含密钥）：",
		"",
		excerpt,
		"",
		"要求：",
		"1. 先读相关文件、配置和进程状态定位根因；不要全量读大日志。",
		"2. 能自己修的（依赖缺失、解释器/PATH、脚本或配置写错、权限、重连或重启 ton 自己的进程）直接修并验证；只改相关文件。",
		"3. 不要改系统级服务、账号凭据；不要发消息，不要做不可逆或对外操作。",
		"4. 判断不需要修复时，最后单独输出一行 `WATCH_RESULT: nofix`。",
		"5. 需要用户本人处理时，输出 `WATCH_RESULT: need_user` 和一行 `WATCH_SUMMARY: <原因>`；",
		"   runner 会负责通知，不要自己调用 notify。",
		"6. 修好并验证通过时，输出 `WATCH_RESULT: fixed` 和一行 `WATCH_SUMMARY: <改了什么>`。",
		`签名：${signature}`,
	].join("\n");
}

export async function fixWatch(
	agentDir: string,
	signature: string,
	excerptPath: string,
): Promise<{ status: string; summary?: string }> {
	const excerpt = readFileSync(excerptPath, "utf8");
	const logPath = watchLogPath(agentDir, signature, new Date());
	const result = await runAutoTask({
		name: `watch:${signature}`,
		agentDir,
		cwd: homedir(),
		prompt: promptFor(signature, excerpt),
		timeoutSeconds: 1800,
		logPath,
		env: { TON_WATCH_SIGNATURE: signature },
	});
	const log = (() => {
		try {
			return readFileSync(logPath, "utf8").slice(-8192);
		} catch {
			return "";
		}
	})();
	const outcome = parseOutcome(log);
	const state = loadWatchState(agentDir);
	const first = excerpt.split("\n")[0]?.slice(0, 120) ?? signature;
	if (!result.ok) {
		state.signatures[signature] = { lastAttempt: new Date().toISOString(), lastResult: "failed" };
		noteRun(state, { at: new Date().toISOString(), action: "failed", signature, detail: result.status });
		saveWatchState(agentDir, state);
		notifyAutoTask({
			title: `日志自愈失败：${signature}`,
			body: `${result.status}${result.error ? ` · ${result.error.slice(-300)}` : ""}\n${first}`,
			urgency: "P2",
			key: `watch-${signature}-failed`,
			source: "watch",
			agentDir,
		});
		try {
			rmSync(excerptPath, { force: true });
		} catch {
			// best effort
		}
		return { status: "failed" };
	}
	if (outcome.kind === "nofix") {
		state.signatures[signature] = { lastAttempt: new Date().toISOString(), lastResult: "nofix" };
		noteRun(state, { at: new Date().toISOString(), action: "nofix", signature, detail: outcome.summary });
		saveWatchState(agentDir, state);
	} else if (outcome.kind === "need_user") {
		state.signatures[signature] = { lastAttempt: new Date().toISOString(), lastResult: "need_user" };
		noteRun(state, {
			at: new Date().toISOString(),
			action: "need_user",
			signature,
			detail: outcome.summary,
		});
		saveWatchState(agentDir, state);
		notifyAutoTask({
			title: `日志自愈需要你：${signature}`,
			body: `${outcome.summary || first}\n日志：${logPath}`,
			urgency: "P2",
			key: `watch-${signature}-need-user`,
			source: "watch",
			agentDir,
		});
	} else {
		state.signatures[signature] = { lastAttempt: new Date().toISOString(), lastResult: "ok" };
		noteRun(state, { at: new Date().toISOString(), action: "ok", signature, detail: outcome.summary });
		saveWatchState(agentDir, state);
		notifyAutoTask({
			title: "已自愈：日志错误",
			body: `${outcome.summary || first}\n日志：${logPath}`,
			urgency: "P3",
			key: `watch-${signature}-ok`,
			source: "watch",
			agentDir,
		});
	}
	try {
		rmSync(excerptPath, { force: true });
	} catch {
		// best effort
	}
	return { status: outcome.kind, summary: outcome.summary };
}
