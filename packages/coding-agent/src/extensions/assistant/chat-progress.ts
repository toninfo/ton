/** Cross-process progress file for Chat sends (desktop CLI + mobile web server). */

import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import { workAgentName } from "./profile/core.ts";
import { DEFAULT_WORK_AGENT_NAME } from "./profile/names.ts";
import { isRecord, str } from "./util.ts";

export type ChatProgressPhase = "thinking" | "tool" | "streaming" | "done" | "error";

export interface ChatProgress {
	schema: 1;
	phase: ChatProgressPhase;
	activity: string;
	partialText: string;
	tools: string[];
	startedAt: string;
	updatedAt: string;
	error?: string;
}

const TOOL_LABELS: Record<string, string> = {
	shui_knowledge_search: "正在查 ton 知识库…",
	shui_knowledge_read: "正在读取知识库资料…",
	shui_resolve_colleague: "正在查同事称呼…",
	shui_read_state: "正在查看自身状态…",
	shui_update_mood: "正在更新心情…",
	shui_schedule_moment: "正在安排自述…",
	shui_remember: "正在记住事项…",
	shui_look: "正在更新形象…",
	read: "正在读取文件…",
	grep: "正在搜索内容…",
	find: "正在查找文件…",
	ls: "正在查看目录…",
	bash: "正在执行命令…",
	write: "正在写入文件…",
	edit: "正在修改文件…",
	shui_task_add: "正在登记任务…",
	shui_task_list: "正在查询任务…",
};

export function chatProgressPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-progress.json");
}

export function toolActivityLabel(toolName: string, agentDir?: string): string {
	if (toolName === "shui_delegate_task") {
		return `正在交给${agentDir ? workAgentName(agentDir) : DEFAULT_WORK_AGENT_NAME}处理…`;
	}
	return TOOL_LABELS[toolName] ?? `正在调用工具：${toolName}…`;
}

export function readChatProgress(agentDir: string): ChatProgress | undefined {
	const path = chatProgressPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw)) return undefined;
		const updatedAt = str(raw.updatedAt);
		const stamp = Date.parse(updatedAt);
		if (!Number.isFinite(stamp) || Date.now() - stamp > 120_000) return undefined;
		const phase = raw.phase;
		if (phase !== "thinking" && phase !== "tool" && phase !== "streaming" && phase !== "done" && phase !== "error") {
			return undefined;
		}
		return {
			schema: 1,
			phase,
			activity: str(raw.activity).slice(0, 120),
			partialText: str(raw.partialText).slice(-2000),
			tools: Array.isArray(raw.tools) ? raw.tools.filter((t): t is string => typeof t === "string") : [],
			startedAt: str(raw.startedAt),
			updatedAt,
			...(str(raw.error) ? { error: str(raw.error).slice(0, 300) } : {}),
		};
	} catch {
		return undefined;
	}
}

export function clearChatProgress(agentDir: string): void {
	try {
		unlinkSync(chatProgressPath(agentDir));
	} catch {
		// Already cleared.
	}
}

export interface ChatProgressReporter {
	start(activity?: string): void;
	status(activity: string): void;
	toolStart(toolName: string): void;
	toolEnd(toolName: string, ok?: boolean): void;
	text(partial: string): void;
	finish(): void;
	error(message: string): void;
}

const activeAborts = new Map<string, Set<AbortController>>();

export function chatCancelPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-cancel.json");
}

/** Register the in-process turn abort controller so same-process (mobile web) cancels are immediate. */
export function registerChatAbort(agentDir: string, controller: AbortController): () => void {
	let set = activeAborts.get(agentDir);
	if (!set) {
		set = new Set();
		activeAborts.set(agentDir, set);
	}
	set.add(controller);
	return () => {
		set?.delete(controller);
		if (set && set.size === 0) activeAborts.delete(agentDir);
	};
}

/**
 * Cancel the running chat turn: abort in-process directly, or leave a cancel request file for a
 * desktop CLI process running in another process.
 */
export function requestChatCancel(agentDir: string): boolean {
	const controllers = activeAborts.get(agentDir);
	if (controllers && controllers.size > 0) {
		for (const controller of controllers) controller.abort();
		return true;
	}
	const progress = readChatProgress(agentDir);
	if (!progress || progress.phase === "done" || progress.phase === "error") return false;
	try {
		atomicWriteFile(
			chatCancelPath(agentDir),
			`${JSON.stringify({ schema: 1, requestedAt: new Date().toISOString(), startedAt: progress.startedAt }, null, 2)}\n`,
		);
	} catch {
		return false;
	}
	return true;
}

export function clearChatCancel(agentDir: string): void {
	try {
		unlinkSync(chatCancelPath(agentDir));
	} catch {
		// Nothing to clear.
	}
}

/** True once a cancel request for this turn has been left by another process. */
export function consumeChatCancel(agentDir: string, turnStartedAt: string): boolean {
	const path = chatCancelPath(agentDir);
	if (!existsSync(path)) return false;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw)) return false;
		const requested = Date.parse(str(raw.requestedAt));
		const started = Date.parse(turnStartedAt);
		if (!Number.isFinite(requested) || !Number.isFinite(started) || requested < started) return false;
		try {
			unlinkSync(path);
		} catch {
			// Best effort; the turn is already aborting.
		}
		return true;
	} catch {
		return false;
	}
}

export function createChatProgressReporter(agentDir: string): ChatProgressReporter {
	const startedAt = new Date().toISOString();
	const state: ChatProgress = {
		schema: 1,
		phase: "thinking",
		activity: "正在思考…",
		partialText: "",
		tools: [],
		startedAt,
		updatedAt: startedAt,
	};
	let lastWrite = 0;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	const stopHeartbeat = (): void => {
		if (heartbeat) clearInterval(heartbeat);
		heartbeat = undefined;
	};
	const flush = (force = false): void => {
		const now = Date.now();
		if (!force && now - lastWrite < 120) return;
		lastWrite = now;
		state.updatedAt = new Date(now).toISOString();
		try {
			atomicWriteFile(chatProgressPath(agentDir), `${JSON.stringify(state, null, 2)}\n`);
		} catch {
			// UI progress must never break a chat turn.
		}
	};
	return {
		start(activity = "正在思考…") {
			state.phase = "thinking";
			state.activity = activity;
			state.partialText = "";
			state.tools = [];
			state.error = undefined;
			flush(true);
			stopHeartbeat();
			heartbeat = setInterval(() => flush(true), 15_000);
			heartbeat.unref?.();
		},
		status(activity) {
			state.activity = activity.slice(0, 120);
			flush(true);
		},
		toolStart(toolName) {
			state.phase = "tool";
			state.activity = toolActivityLabel(toolName, agentDir);
			if (!state.tools.includes(toolName)) state.tools.push(toolName);
			state.partialText = "";
			flush(true);
		},
		toolEnd(toolName, ok = true) {
			if (ok) state.activity = "正在整理结果…";
			else state.activity = `${toolActivityLabel(toolName, agentDir).replace(/…$/, "")}失败`;
			flush(true);
		},
		text(partial) {
			const phaseChanged = state.phase !== "streaming";
			state.phase = "streaming";
			state.activity = "正在回复…";
			state.partialText = partial.slice(-2000);
			flush(phaseChanged);
		},
		finish() {
			stopHeartbeat();
			state.phase = "done";
			state.activity = "";
			state.partialText = "";
			flush(true);
		},
		error(message) {
			stopHeartbeat();
			state.phase = "error";
			state.activity = "";
			state.error = message.slice(0, 300);
			flush(true);
		},
	};
}
