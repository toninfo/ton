/** Running background tasks shown beside the direct chat (delegated work Agent jobs). */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "./fs-atomic.ts";
import { acquireNamedLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";
import { isRecord } from "./util.ts";

export interface ChatTaskRecord {
	id: string;
	at: string;
	kind: "task" | "look";
	status: "queued" | "running";
	executor: "ton" | "work";
	started_at?: string;
	user_text: string;
	agent?: string;
	pid?: number;
	timeout_seconds?: number;
	log_path?: string;
}

const TASK_LOCK = "chat-tasks";
const TASK_LOCK_WAIT_MS = 5_000;
/** Fallback staleness for records without timeout_seconds: 60-minute delegate budget + 5-minute margin. */
const TASK_MAX_AGE_MS = 65 * 60_000;

function tasksPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-tasks.json");
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
	}
}

function parseTask(raw: unknown): ChatTaskRecord | undefined {
	if (!isRecord(raw)) return undefined;
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	const at = typeof raw.at === "string" ? raw.at : "";
	const userText = typeof raw.user_text === "string" ? raw.user_text : "";
	if (!id || !at) return undefined;
	return {
		id,
		at,
		kind: raw.kind === "look" ? "look" : "task",
		status: raw.status === "queued" ? "queued" : "running",
		executor: raw.executor === "ton" ? "ton" : "work",
		...(typeof raw.started_at === "string" ? { started_at: raw.started_at } : {}),
		user_text: userText.slice(0, 200),
		...(typeof raw.agent === "string" && raw.agent.trim() ? { agent: raw.agent.trim().slice(0, 80) } : {}),
		...(typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0 ? { pid: raw.pid } : {}),
		...(typeof raw.timeout_seconds === "number" && Number.isFinite(raw.timeout_seconds) && raw.timeout_seconds > 0
			? { timeout_seconds: Math.round(raw.timeout_seconds) }
			: {}),
		...(typeof raw.log_path === "string" && raw.log_path.trim()
			? { log_path: raw.log_path.trim().slice(0, 500) }
			: {}),
	};
}

export function chatTaskState(task: ChatTaskRecord, now = Date.now()): "alive" | "dead" | "expired" {
	const started = Date.parse(task.started_at ?? task.at);
	if (!Number.isFinite(started)) return "expired";
	const maxAge = task.timeout_seconds ? task.timeout_seconds * 1000 + 120_000 : TASK_MAX_AGE_MS;
	if (now - started > maxAge) {
		return task.pid && !alive(task.pid) ? "dead" : "expired";
	}
	if (task.pid) return alive(task.pid) ? "alive" : "dead";
	return now - started > 60_000 ? "dead" : "alive";
}

function taskIsLive(task: ChatTaskRecord, now = Date.now()): boolean {
	return chatTaskState(task, now) === "alive";
}

/** Every stored task, including dead/expired records awaiting reconciliation. */
export function listAllChatTasks(agentDir: string): ChatTaskRecord[] {
	const path = tasksPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const raw = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.tasks) ? parsed.tasks : [];
		return raw.map(parseTask).filter((task): task is ChatTaskRecord => task !== undefined);
	} catch {
		return [];
	}
}

/** Tasks still running; dead worker pids and old records are ignored. */
export function listChatTasks(agentDir: string, now = Date.now()): ChatTaskRecord[] {
	const path = tasksPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const raw = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.tasks) ? parsed.tasks : [];
		return raw.map(parseTask).filter((task): task is ChatTaskRecord => task !== undefined && taskIsLive(task, now));
	} catch {
		return [];
	}
}

async function withTaskLock<T>(agentDir: string, task: () => T): Promise<T> {
	const lock = await acquireNamedLock(agentDir, TASK_LOCK, { kind: "assistant" }, TASK_LOCK_WAIT_MS, TASK_MAX_AGE_MS);
	if (!lock) throw new Error("任务列表正在更新，请稍后再试");
	try {
		return task();
	} finally {
		lock.release();
	}
}

function readAllTasks(agentDir: string): ChatTaskRecord[] {
	const path = tasksPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const raw = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.tasks) ? parsed.tasks : [];
		return raw.map(parseTask).filter((task): task is ChatTaskRecord => task !== undefined && taskIsLive(task));
	} catch {
		return [];
	}
}

function writeTasks(agentDir: string, tasks: ChatTaskRecord[]): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	if (tasks.length === 0) {
		atomicWriteFile(tasksPath(agentDir), "");
		return;
	}
	atomicWriteFile(tasksPath(agentDir), `${JSON.stringify({ schema: 1, tasks }, null, 2)}\n`);
}

export async function registerChatTask(agentDir: string, task: ChatTaskRecord): Promise<void> {
	await withTaskLock(agentDir, () => {
		const tasks = readAllTasks(agentDir).filter((entry) => entry.id !== task.id);
		tasks.push(task);
		writeTasks(agentDir, tasks);
	});
}

export async function updateChatTaskPid(agentDir: string, taskId: string, pid: number): Promise<void> {
	await withTaskLock(agentDir, () => {
		const tasks = readAllTasks(agentDir);
		let changed = false;
		for (const task of tasks) {
			if (task.id !== taskId) continue;
			task.pid = pid;
			changed = true;
		}
		if (changed) writeTasks(agentDir, tasks);
	});
}

export async function removeChatTask(agentDir: string, taskId: string): Promise<void> {
	await withTaskLock(agentDir, () => {
		const tasks = readAllTasks(agentDir).filter((task) => task.id !== taskId);
		writeTasks(agentDir, tasks);
	});
}
