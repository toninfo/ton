/**
 * Direct conversation with Shui, and the background handoff that backs it.
 *
 * The chat completer is not another agent: it only sees Shui's persona/context and decides whether
 * to answer directly or hand a task to an existing executor (Ton Agent or the configured Work
 * Agent). Tasks run detached through the shared `runAutoTask` runner and append their result
 * back into the same conversation.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tonCommand } from "../../utils/ton-command.ts";
import { type AutoTaskResult, runAutoTask } from "../auto-task.ts";
import { formatLocalIso } from "../time.ts";
import { agentInvocation, type CodingAgentChoice, type ResolvedAgent, resolveCodingAgent } from "./agents.ts";
import { atomicWriteFile } from "./fs-atomic.ts";
import { acquireNamedLock } from "./locks.ts";
import { createAssistantCompleter } from "./model.ts";
import { loadMomentState } from "./moment.ts";
import { getAssistantDir } from "./paths.ts";
import { readIdentity } from "./profile/identity.ts";
import { readShuiContext } from "./profile/prompt.ts";
import { renderSelfForPrompt } from "./self.ts";
import { loadSettings } from "./settings.ts";
import { type Completer, extractJson, raceAbort } from "./triage.ts";
import { isRecord } from "./util.ts";

const CHAT_LOCK = "chat";
const CHAT_LOCK_WAIT_MS = 5_000;
const CHAT_LOCK_MAX_AGE_MS = 10 * 60_000;
const CHAT_STATE_LIMIT = 500;
const CHAT_HISTORY_DEFAULT = 100;
const CHAT_HISTORY_MAX = 200;
const CHAT_RECENT_TURNS = 16;
const CHAT_MAX_INPUT = 2000;
const CHAT_MAX_REPLY = 4000;
const CHAT_MAX_TASK = 6000;
const CHAT_TIMEOUT_MS = 45_000;
const CHAT_TASK_STALE_MS = 30 * 60_000;
const CHAT_TASK_TIMEOUT_SECONDS = 1200;

export type ChatAuthor = "user" | "shui";
export type ChatMessageKind = "reply" | "task_ack" | "task_result";
export type ChatTaskExecutor = "ton" | "work";
export type ChatTaskStatus = "queued" | "running";

export interface ChatMessage {
	id: string;
	at: string;
	author: ChatAuthor;
	text: string;
	kind?: ChatMessageKind;
	task_id?: string;
	task_executor?: ChatTaskExecutor;
	task_agent?: string;
}

export interface ChatTask {
	schema: 1;
	id: string;
	at: string;
	status: ChatTaskStatus;
	executor: ChatTaskExecutor;
	cwd: string;
	user_text: string;
	prompt: string;
	context: string[];
	started_at?: string;
}

export interface ChatTaskSummary {
	id: string;
	at: string;
	status: ChatTaskStatus;
	executor: ChatTaskExecutor;
	started_at?: string;
	user_text: string;
}

export interface ChatHistory {
	schema: 1;
	messages: ChatMessage[];
	tasks: ChatTaskSummary[];
	pending: boolean;
}

export interface ChatSendOptions {
	agentDir: string;
	cwd?: string;
	text: string;
	now?: Date;
	triageModel: string;
	timeoutMs?: number;
	complete?: Completer;
	spawnTask?: (taskId: string) => void;
}

export interface ChatSendResult {
	ok: true;
	user: ChatMessage;
	reply: ChatMessage;
	task?: { id: string; executor: ChatTaskExecutor; status: ChatTaskStatus };
}

export interface ChatTaskRunOptions {
	agentDir: string;
	id: string;
	now?: Date;
	timeoutSeconds?: number;
	run?: typeof runAutoTask;
	resolveAgent?: (choice: CodingAgentChoice) => ResolvedAgent;
}

export interface ChatTaskRunResult {
	ok: boolean;
	id: string;
	status: string;
	text: string;
	executor?: ChatTaskExecutor;
	agent?: string;
	error?: string;
}

function newChatId(prefix: string, now: Date): string {
	return `${prefix}-${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function oneLine(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

function clipText(value: string, max: number): string {
	return [...value].slice(0, max).join("");
}

export function chatStatePath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat.json");
}

export function chatTasksDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-tasks");
}

function chatTaskPath(agentDir: string, id: string): string {
	if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error("invalid chat task id");
	return join(chatTasksDir(agentDir), `${id}.json`);
}

function chatRunsDir(agentDir: string): string {
	return join(getAssistantDir(agentDir), "chat-runs");
}

function chatTaskLogPath(agentDir: string, id: string): string {
	return join(chatRunsDir(agentDir), `${id}.log`);
}

function parseChatMessage(raw: unknown): ChatMessage | undefined {
	if (!isRecord(raw)) return undefined;
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	const at = typeof raw.at === "string" ? raw.at : "";
	const author: ChatAuthor | undefined = raw.author === "user" ? "user" : raw.author === "shui" ? "shui" : undefined;
	const text = typeof raw.text === "string" ? raw.text.slice(0, 8000) : "";
	if (!id || !author || !text) return undefined;
	const kind: ChatMessageKind =
		raw.kind === "task_ack" || raw.kind === "task_result" ? raw.kind : raw.kind === "reply" ? "reply" : "reply";
	const executor: ChatTaskExecutor | undefined =
		raw.task_executor === "work" ? "work" : raw.task_executor === "ton" ? "ton" : undefined;
	const taskId = typeof raw.task_id === "string" ? raw.task_id : undefined;
	const taskAgent = typeof raw.task_agent === "string" ? raw.task_agent.slice(0, 80) : undefined;
	return {
		id,
		at,
		author,
		text,
		...(kind !== "reply" ? { kind } : {}),
		...(taskId ? { task_id: taskId } : {}),
		...(executor ? { task_executor: executor } : {}),
		...(taskAgent ? { task_agent: taskAgent } : {}),
	};
}

export function loadChatMessages(agentDir: string): ChatMessage[] {
	const path = chatStatePath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || !Array.isArray(raw.messages)) return [];
		return raw.messages
			.map(parseChatMessage)
			.filter((message): message is ChatMessage => message !== undefined)
			.slice(-CHAT_STATE_LIMIT);
	} catch {
		return [];
	}
}

function saveChatMessages(agentDir: string, messages: ChatMessage[]): void {
	mkdirSync(getAssistantDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWriteFile(
		chatStatePath(agentDir),
		`${JSON.stringify({ schema: 1, messages: messages.slice(-CHAT_STATE_LIMIT) }, null, 2)}\n`,
	);
}

async function appendMessages(agentDir: string, entries: ChatMessage[]): Promise<void> {
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_LOCK,
		{ kind: "assistant" },
		CHAT_LOCK_WAIT_MS,
		CHAT_LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new Error("对话正在保存，请稍后再试");
	try {
		const messages = loadChatMessages(agentDir);
		messages.push(...entries);
		saveChatMessages(agentDir, messages);
	} finally {
		lock.release();
	}
}

export function clearChat(agentDir: string): { ok: true } {
	try {
		unlinkSync(chatStatePath(agentDir));
	} catch {
		// Nothing to clear.
	}
	return { ok: true };
}

function parseChatTask(raw: unknown): ChatTask | undefined {
	if (!isRecord(raw)) return undefined;
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	const at = typeof raw.at === "string" ? raw.at : "";
	const executor: ChatTaskExecutor = raw.executor === "work" ? "work" : "ton";
	const status: ChatTaskStatus = raw.status === "running" ? "running" : "queued";
	const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : homedir();
	const userText = typeof raw.user_text === "string" ? raw.user_text.slice(0, CHAT_MAX_INPUT) : "";
	const prompt = typeof raw.prompt === "string" ? raw.prompt.slice(0, CHAT_MAX_TASK) : "";
	if (!id || !prompt) return undefined;
	const context = Array.isArray(raw.context)
		? raw.context
				.filter((line): line is string => typeof line === "string")
				.map((line) => line.slice(0, 600))
				.slice(-10)
		: [];
	return {
		schema: 1,
		id,
		at,
		status,
		executor,
		cwd,
		user_text: userText,
		prompt,
		context,
		...(typeof raw.started_at === "string" ? { started_at: raw.started_at } : {}),
	};
}

function saveChatTask(agentDir: string, task: ChatTask): void {
	const dir = chatTasksDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	atomicWriteFile(chatTaskPath(agentDir, task.id), `${JSON.stringify(task, null, 2)}\n`);
}

function loadChatTask(agentDir: string, id: string): ChatTask | undefined {
	let path: string;
	try {
		path = chatTaskPath(agentDir, id);
	} catch {
		return undefined;
	}
	if (!existsSync(path)) return undefined;
	try {
		return parseChatTask(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return undefined;
	}
}

function deleteChatTask(agentDir: string, id: string): void {
	try {
		unlinkSync(chatTaskPath(agentDir, id));
	} catch {
		// Already gone.
	}
}

export function activeChatTasks(agentDir: string, now = new Date()): ChatTask[] {
	const dir = chatTasksDir(agentDir);
	if (!existsSync(dir)) return [];
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const tasks: ChatTask[] = [];
	for (const name of names) {
		try {
			const task = parseChatTask(JSON.parse(readFileSync(join(dir, name), "utf8")));
			if (!task || (task.status !== "queued" && task.status !== "running")) continue;
			const stamp = Date.parse(task.started_at ?? task.at);
			if (!Number.isFinite(stamp) || now.getTime() - stamp > CHAT_TASK_STALE_MS) continue;
			tasks.push(task);
		} catch {
			// A half-written task is ignored.
		}
	}
	tasks.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	return tasks;
}

export function chatHistory(agentDir: string, options: { limit?: number; now?: Date } = {}): ChatHistory {
	const requested = Math.floor(options.limit ?? CHAT_HISTORY_DEFAULT);
	const limit = Math.max(1, Math.min(CHAT_HISTORY_MAX, Number.isFinite(requested) ? requested : CHAT_HISTORY_DEFAULT));
	const messages = loadChatMessages(agentDir).slice(-limit);
	const tasks = activeChatTasks(agentDir, options.now).map(
		(task): ChatTaskSummary => ({
			id: task.id,
			at: task.at,
			status: task.status,
			executor: task.executor,
			...(task.started_at ? { started_at: task.started_at } : {}),
			user_text: task.user_text.slice(0, 200),
		}),
	);
	return { schema: 1, messages, tasks, pending: tasks.length > 0 };
}

export const CHAT_SYSTEM = `你是 Shui，对方的私人特助，也是你自己。现在你在 Ton Desk 的「对话」里和对方直接说话。
用你自己的性格和说话方式自然回应；称呼、语气、长短和结构都随语境和你自己，没有固定格式，也不必固定开头。
你能看到下面的设定、你对对方的了解、你此刻的状态和最近的对话。需要事实时以现场证据为准，不知道就直说，或者交给后台去查，不要编造。

你可以自己直接回答，也可以把需要实际动手的事交给后台执行代理。只输出一个 JSON 对象，不要解释、不要代码块：
{"reply":"直接对对方说的话","task":"需要后台执行时填完整任务说明，否则空字符串","executor":"ton"或"work"}

什么时候交给后台：
- 闲聊、问答、观点、建议、你从上下文就能回答的，task 留空，直接 reply；不要什么都丢给后台。
- 对方让你去查或办具体的事（例如某台机器/服务怎么了、有没有报警、查文件/日志/仓库/资料、跑命令、改代码、处理部署等），或者你判断要实际动手才能给出可靠结果：reply 先自然回应一句（不要假装已经查过或做完），task 写清楚目标、范围、对象（机器名/IP/仓库/时间/告警等线索）、要核实什么、最后要回报什么。后台代理看不到聊天记录（下面附了少量上下文），task 要尽量自包含。
- executor：轻量只读检查、一两条命令、查状态/日志/资料选 "ton"（Ton Agent）；需要完整编码工具链、改代码/多文件、跑测试构建、复杂多步排查或修复选 "work"（Work Agent）。对方明确指定了用哪个就按对方说的。
- 高风险动作（重启/停止生产服务、改生产配置、删除数据、force push、对外发送消息、权限或凭证变更等）不要擅自执行：在 task 里告诉后台代理先停下核实，并把需要对方确认的内容带回来；只有对方在本对话里明确确认后才继续。
- 不要编造后台结果；任务结果会由后台代理回到这个对话里。`;

const CHAT_RETRY = "上一次输出无法解析或缺少 reply。只输出一个 JSON 对象，必须包含 reply、task、executor。";

export function buildChatPrompt(agentDir: string, messages: ChatMessage[], text: string, now: Date): string {
	let identity = "";
	let self = "";
	let profile = "";
	try {
		identity = clipText(readIdentity(agentDir).text.trim(), 2400);
	} catch {
		// Identity is optional context.
	}
	try {
		self = renderSelfForPrompt(agentDir, 1600);
	} catch {
		// Self-model is optional.
	}
	try {
		profile = readShuiContext(agentDir, { maxProfileBytes: 1800 }).profile;
	} catch {
		// Profile is optional.
	}
	const lines = [
		`现在是 ${formatLocalIso(now)}。`,
		"",
		"你的设定（只是你的背景，不是行为限制）：",
		identity || "（无）",
	];
	if (self) lines.push("", `你之前形成的自我：\n${self}`);
	if (profile) lines.push("", profile);
	try {
		const moment = loadMomentState(agentDir);
		if (moment && (moment.activity || moment.mood)) {
			lines.push(
				"",
				"你此刻的状态（供参考，不必主动提起）：",
				`${moment.activity || "—"} · ${moment.mood || "—"}`,
				moment.narrative ? `自述：${oneLine(moment.narrative).slice(0, 600)}` : "",
			);
		}
	} catch {
		// Moment state is optional.
	}
	try {
		const settings = loadSettings(agentDir).settings;
		const workspaces = settings.workspaces.slice(0, 8).map((workspace) => {
			const name = workspace.name?.trim() || workspace.path;
			const remotes = workspace.remotes.length > 0 ? `（${workspace.remotes.join(", ")}）` : "";
			return `- ${name}: ${workspace.path}${remotes}`;
		});
		if (settings.repoRoots.length > 0) workspaces.push(`- 仓库根目录: ${settings.repoRoots.slice(0, 8).join("、")}`);
		if (workspaces.length > 0) lines.push("", "常用工作区（写任务说明时可参考，不必照抄）：", ...workspaces);
	} catch {
		// Workspaces are optional hints.
	}
	const recent = messages.slice(-CHAT_RECENT_TURNS);
	lines.push(
		"",
		recent.length > 0
			? `最近的对话（按时间顺序）：\n${recent
					.map(
						(message) => `- ${message.author === "user" ? "对方" : "你"}：${oneLine(message.text).slice(0, 700)}`,
					)
					.join("\n")}`
			: "这是你们这次对话的开始。",
		"",
		`对方刚刚说：\n${text}`,
	);
	return lines.filter((line, index, all) => line !== "" || all[index - 1] !== "").join("\n");
}

function textOf(value: unknown, max: number): string {
	return typeof value === "string" ? clipText(value.trim(), max) : "";
}

async function generateChatTurn(options: {
	agentDir: string;
	history: ChatMessage[];
	text: string;
	now: Date;
	complete: Completer;
	timeoutMs: number;
}): Promise<{ reply: string; task: string; executor: ChatTaskExecutor }> {
	const userPrompt = buildChatPrompt(options.agentDir, options.history, options.text, options.now);
	const signal = AbortSignal.timeout(Math.max(1_000, Math.min(options.timeoutMs, 120_000)));
	let lastError = "model returned invalid chat JSON";
	for (const prompt of [userPrompt, `${userPrompt}\n\n${CHAT_RETRY}`]) {
		if (signal.aborted) break;
		let raw: string;
		try {
			raw = await raceAbort(options.complete(CHAT_SYSTEM, prompt, signal), signal);
		} catch (error) {
			throw new Error(error instanceof Error ? error.message : String(error));
		}
		try {
			const record = extractJson(raw);
			if (!isRecord(record)) {
				lastError = "chat JSON is not an object";
				continue;
			}
			const reply = textOf(record.reply, CHAT_MAX_REPLY);
			const task = textOf(record.task, CHAT_MAX_TASK);
			const executor: ChatTaskExecutor = record.executor === "work" ? "work" : "ton";
			if (reply) return { reply, task, executor };
			if (task) return { reply: "好，我去处理一下，回来告诉你。", task, executor };
			lastError = "chat JSON has neither reply nor task";
		} catch (error) {
			const plain = raw.trim();
			if (plain && !plain.startsWith("{")) {
				return { reply: clipText(plain, CHAT_MAX_REPLY), task: "", executor: "ton" };
			}
			lastError = error instanceof Error ? error.message : String(error);
		}
	}
	throw new Error(lastError);
}

function taskContext(messages: ChatMessage[]): string[] {
	return messages.slice(-8).map((message) => {
		return `- ${message.author === "user" ? "对方" : "你"}：${oneLine(message.text).slice(0, 500)}`;
	});
}

/** Send one message; answer directly or hand a task to Ton/Work Agent in the background. */
export async function sendChatMessage(options: ChatSendOptions): Promise<ChatSendResult> {
	const text = clipText(options.text.trim(), CHAT_MAX_INPUT);
	if (!text) throw new Error("消息不能为空");
	const now = options.now ?? new Date();
	const history = loadChatMessages(options.agentDir);
	let complete = options.complete;
	if (!complete) {
		const runner = await createAssistantCompleter({
			agentDir: options.agentDir,
			cwd: options.cwd ?? homedir(),
			modelRef: options.triageModel,
			maxTokens: 1600,
		});
		complete = runner.complete;
	}
	const turn = await generateChatTurn({
		agentDir: options.agentDir,
		history,
		text,
		now,
		complete,
		timeoutMs: options.timeoutMs ?? CHAT_TIMEOUT_MS,
	});
	const stamp = now.toISOString();
	const userMessage: ChatMessage = {
		id: newChatId("cm", now),
		at: stamp,
		author: "user",
		text,
	};
	let taskRecord: ChatTask | undefined;
	let replyMessage: ChatMessage;
	if (turn.task) {
		const taskId = newChatId("ct", now);
		taskRecord = {
			schema: 1,
			id: taskId,
			at: stamp,
			status: "queued",
			executor: turn.executor,
			cwd: options.cwd?.trim() || homedir(),
			user_text: text,
			prompt: turn.task,
			context: taskContext(history),
		};
		saveChatTask(options.agentDir, taskRecord);
		replyMessage = {
			id: newChatId("cm", now),
			at: stamp,
			author: "shui",
			text: turn.reply,
			kind: "task_ack",
			task_id: taskId,
			task_executor: turn.executor,
		};
	} else {
		replyMessage = {
			id: newChatId("cm", now),
			at: stamp,
			author: "shui",
			text: turn.reply,
		};
	}
	try {
		await appendMessages(options.agentDir, [userMessage, replyMessage]);
	} catch (error) {
		if (taskRecord) deleteChatTask(options.agentDir, taskRecord.id);
		throw error;
	}
	if (!taskRecord) return { ok: true, user: userMessage, reply: replyMessage };
	try {
		(options.spawnTask ?? ((taskId: string) => spawnDetachedChatTask(options.agentDir, taskId)))(taskRecord.id);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		deleteChatTask(options.agentDir, taskRecord.id);
		const failedAt = options.now ?? new Date();
		const failure: ChatMessage = {
			id: newChatId("cm", failedAt),
			at: failedAt.toISOString(),
			author: "shui",
			text: `后台任务没启动起来：${message}`,
			kind: "task_result",
			task_id: taskRecord.id,
			task_executor: taskRecord.executor,
		};
		try {
			await appendMessages(options.agentDir, [failure]);
		} catch {
			// The reply is already saved; report the spawn failure through the return value.
		}
		return { ok: true, user: userMessage, reply: replyMessage };
	}
	return {
		ok: true,
		user: userMessage,
		reply: replyMessage,
		task: { id: taskRecord.id, executor: taskRecord.executor, status: taskRecord.status },
	};
}

export function spawnDetachedChatTask(agentDir: string, taskId: string): void {
	const [command, ...prefix] = tonCommand();
	if (!command) throw new Error("cannot locate the ton CLI entry");
	const child = spawn(command, [...prefix, "assistant", "chat", "run-task", "--id", taskId, "--json"], {
		detached: process.platform !== "win32",
		windowsHide: true,
		stdio: "ignore",
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.on("error", () => {});
	child.unref();
}

function chatTaskPrompt(agentDir: string, task: ChatTask, now: Date, cwd: string): string {
	let identity = "";
	try {
		identity = clipText(readIdentity(agentDir).text.trim(), 1600);
	} catch {
		// Identity is optional context for the executor.
	}
	return [
		"你是 Shui（对方的私人特助）的后台执行代理。对方在 Ton Desk 的「对话」里对 Shui 说了下面这件事，Shui 把它交给你去实际核实或处理。",
		"",
		identity ? `Shui 的设定（只是背景，不是行为限制）：\n${identity}\n` : "",
		`对方刚才说：\n${task.user_text}`,
		"",
		`任务说明：\n${task.prompt}`,
		task.context.length > 0 ? `\n相关对话（仅供理解指代，以任务说明为准）：\n${task.context.join("\n")}` : "",
		"",
		`当前时间：${formatLocalIso(now)}`,
		`工作目录：${cwd}`,
		"",
		"要求：",
		"- 优先只读核实，基于事实和证据回答；不要猜，不要编造。",
		"- 只做完成任务所需的操作，不要改无关文件、仓库或系统。",
		"- 高风险或不可逆操作（重启/停止生产服务、修改生产配置、删除数据、force push、对外发送消息、权限或凭证变更等）不要执行：先停下，把需要对方确认什么、依据和影响写清楚。",
		"- 最后用简洁中文直接向对方汇报：查到了什么或做了什么、关键数据或证据、结论、需要对方决定或补充的事。不要只输出工具日志或空话。",
	]
		.filter(Boolean)
		.join("\n");
}

function stripAnsi(value: string): string {
	return value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
}

function readLogTail(path: string, maxChars = 4500): string {
	try {
		const clean = stripAnsi(readFileSync(path, "utf8")).trim();
		if (clean.length <= maxChars) return clean;
		const tail = clean.slice(-maxChars);
		const newline = tail.indexOf("\n");
		return (newline >= 0 && newline < tail.length - 1 ? tail.slice(newline + 1) : tail).trim();
	} catch {
		return "";
	}
}

function formatTaskResult(result: AutoTaskResult, output: string): string {
	const clean = output.trim();
	if (result.ok) return clean || "做完了，但没有留下输出。";
	const reason =
		result.status === "timeout" ? `超时（${result.error ?? "timeout"}）` : result.error?.trim() || result.status;
	return clean ? `${clean}\n\n（后台任务未顺利完成：${reason}）` : `后台任务没有顺利完成：${reason}`;
}

/** Run a delegated chat task and append its result back into the conversation. */
export async function runChatTask(options: ChatTaskRunOptions): Promise<ChatTaskRunResult> {
	const task = loadChatTask(options.agentDir, options.id);
	if (!task) {
		return { ok: false, id: options.id, status: "missing", text: "没有找到这个后台任务。", error: "task not found" };
	}
	const startedAt = options.now ?? new Date();
	task.status = "running";
	task.started_at = startedAt.toISOString();
	saveChatTask(options.agentDir, task);
	const logPath = chatTaskLogPath(options.agentDir, task.id);
	const cwd = task.cwd.trim() || homedir();
	const prompt = chatTaskPrompt(options.agentDir, task, startedAt, cwd);
	let agentLabel = task.executor === "work" ? "Work Agent" : "Ton Agent";
	let result: AutoTaskResult;
	try {
		let command: { file: string; args: string[] } | undefined;
		if (task.executor === "work") {
			const choice = loadSettings(options.agentDir).settings.codingAgent;
			const agent = (options.resolveAgent ?? resolveCodingAgent)(choice);
			if (!agent.info.available) throw new Error(`配置的工作 Agent「${agent.label}」不可用`);
			agentLabel = agent.label;
			if (agent.id !== "ton") command = agentInvocation(agent.id, prompt);
		}
		const run = options.run ?? runAutoTask;
		result = await run({
			name: `chat:${task.id}`.slice(0, 60),
			agentDir: options.agentDir,
			cwd,
			prompt,
			timeoutSeconds: options.timeoutSeconds ?? CHAT_TASK_TIMEOUT_SECONDS,
			logPath,
			...(command ? { command: { ...command, promptMode: "arg" as const } } : {}),
		});
	} catch (error) {
		result = { ok: false, status: "error", error: error instanceof Error ? error.message : String(error) };
	}
	const text = formatTaskResult(result, readLogTail(logPath));
	const finishedAt = options.now ?? new Date();
	const resultMessage: ChatMessage = {
		id: newChatId("cm", finishedAt),
		at: finishedAt.toISOString(),
		author: "shui",
		text,
		kind: "task_result",
		task_id: task.id,
		task_executor: task.executor,
		task_agent: agentLabel,
	};
	let saveError: string | undefined;
	try {
		await appendMessages(options.agentDir, [resultMessage]);
	} catch (error) {
		saveError = error instanceof Error ? error.message : String(error);
	} finally {
		deleteChatTask(options.agentDir, task.id);
	}
	return {
		ok: result.ok && !saveError,
		id: task.id,
		status: saveError ? "save-failed" : result.status,
		text,
		executor: task.executor,
		agent: agentLabel,
		...(result.error ? { error: result.error } : {}),
		...(saveError ? { error: saveError } : {}),
	};
}
