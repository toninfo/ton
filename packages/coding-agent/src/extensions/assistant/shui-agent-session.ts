/**
 * Low-level pi AgentSession runner shared by Shui's chat and background maintenance turns.
 * Keeps model/session setup identical so all of her thinking uses the same agent engine.
 */

import { chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Usage } from "@ton/pi-ai";
import type { ThinkingLevel } from "@ton/pi-ai/compat";
import type { AgentSession } from "../../core/agent-session.ts";
import { emitSessionShutdownEvent } from "../../core/extensions/runner.ts";
import type { InlineExtension, ToolDefinition } from "../../core/extensions/types.ts";
import { resolveCliModel } from "../../core/model-resolver.ts";
import { ModelRuntime } from "../../core/model-runtime.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { SessionManager } from "../../core/session-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { recordUsage } from "../../core/usage-ledger.ts";
import { acquireNamedLock } from "./locks.ts";
import { type AgentCallUsage, appendAgentCallLog } from "./shui-agent-log.ts";
import { shuiMcpExtensionFactories } from "./shui-mcp.ts";

export interface ShuiAgentSessionLock {
	name: string;
	waitMs?: number;
	maxAgeMs?: number;
}

export interface ShuiAgentProgressEvent {
	type: "text" | "status" | "tool_start" | "tool_end";
	text?: string;
	toolName?: string;
	ok?: boolean;
}

export class ShuiAgentCancelledError extends Error {
	constructor() {
		super("已停止");
		this.name = "ShuiAgentCancelledError";
	}
}

export interface ShuiAgentSessionRunOptions {
	agentDir: string;
	cwd?: string;
	systemPrompt: string;
	prompt: string;
	sessionPath?: string;
	/** One-shot tasks use a fresh in-memory session instead of a persisted transcript. */
	inMemory?: boolean;
	tools?: readonly string[];
	customTools?: readonly ToolDefinition[];
	/** Connect the shared MCP servers (reached through codemode) for this session. */
	mcp?: boolean;
	/** Shared skill directories/files loaded for this session. */
	skillPaths?: readonly string[];
	/** Optional model override for task agents (assistant models catalog / ton model ref). */
	modelRef?: string;
	thinkingLevel?: string;
	/** Override output token cap when the model is resolved; 0/undefined keeps the model default. */
	maxTokens?: number;
	/** External cancellation (for example the chat stop button). */
	signal?: AbortSignal;
	/** Rotate persisted sessions larger than this before opening (tests can lower it). */
	maxSessionBytes?: number;
	/** Label for unified agent-calls log. */
	task?: string;
	kind?: "chat" | "maintenance" | "task" | "support" | "agent";
	extensionFactories?: readonly InlineExtension[];
	timeoutMs?: number;
	lock?: ShuiAgentSessionLock;
	prepareSession?: (sessionManager: SessionManager) => void;
	/** Runs after session setup and before prompting; can replace the prompt text. */
	beforePrompt?: (session: AgentSession) => Promise<string | undefined> | string | undefined;
	createSession?: typeof createAgentSession;
	onProgress?: (event: ShuiAgentProgressEvent) => void;
}

export interface ShuiAgentSessionRunResult {
	assistantText: string;
	model?: string;
	usage?: AgentCallUsage;
	tools?: string[];
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
export const SHUI_SESSION_ROTATE_BYTES = 4 * 1024 * 1024;

function tryChmod600(path: string): void {
	try {
		chmodSync(path, 0o600);
	} catch {
		// Windows ignores POSIX modes.
	}
}

function fileExists(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
}

/** Archive an oversized append-only session file so the next turn starts from a clean transcript. */
export function rotateSessionFileIfNeeded(
	sessionPath: string,
	maxBytes = SHUI_SESSION_ROTATE_BYTES,
): string | undefined {
	try {
		const info = statSync(sessionPath);
		if (!info.isFile() || info.size < maxBytes) return undefined;
		const archiveDir = join(dirname(sessionPath), "sessions-archive");
		mkdirSync(archiveDir, { recursive: true });
		const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15);
		let destination = join(archiveDir, `${basename(sessionPath)}.${stamp}`);
		let suffix = 1;
		while (fileExists(destination)) {
			destination = join(archiveDir, `${basename(sessionPath)}.${stamp}-${suffix++}`);
		}
		renameSync(sessionPath, destination);
		tryChmod600(destination);
		return destination;
	} catch {
		return undefined;
	}
}

interface RuntimeCacheEntry {
	signature: string;
	promise: Promise<ModelRuntime>;
}

const runtimeCache = new Map<string, RuntimeCacheEntry>();
const resolvedModelCache = new WeakMap<ModelRuntime, Map<string, ReturnType<typeof resolveCliModel>["model"] | null>>();

function fileSignature(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

async function cachedModelRuntime(agentDir: string): Promise<ModelRuntime> {
	const authPath = join(agentDir, "auth.json");
	const modelsPath = join(agentDir, "models.json");
	const signature = `${fileSignature(authPath)}|${fileSignature(modelsPath)}`;
	const existing = runtimeCache.get(agentDir);
	if (existing?.signature === signature) return existing.promise;
	const promise = ModelRuntime.create({ authPath, modelsPath });
	runtimeCache.set(agentDir, { signature, promise });
	try {
		return await promise;
	} catch (error) {
		if (runtimeCache.get(agentDir)?.promise === promise) runtimeCache.delete(agentDir);
		throw error;
	}
}

function resolveTaskModel(
	runtime: ModelRuntime,
	modelRef: string,
): ReturnType<typeof resolveCliModel>["model"] | undefined {
	const cache = resolvedModelCache.get(runtime) ?? new Map();
	resolvedModelCache.set(runtime, cache);
	const key = modelRef.trim();
	if (cache.has(key)) return cache.get(key) ?? undefined;
	let resolved: ReturnType<typeof resolveCliModel>["model"] | null = null;
	try {
		resolved = resolveCliModel({ cliModel: key, modelRuntime: runtime }).model ?? null;
	} catch {
		resolved = null;
	}
	cache.set(key, resolved);
	return resolved ?? undefined;
}

function withMaxTokens<T extends { maxTokens?: number }>(model: T | undefined, maxTokens: number): T | undefined {
	if (!model || maxTokens <= 0) return model;
	return { ...model, maxTokens } as T;
}

function lastAssistantText(session: AgentSession, captured: string): string {
	const text = captured.trim();
	if (text) return text;
	try {
		return session.getLastAssistantText()?.trim() ?? "";
	} catch {
		return "";
	}
}

function messageText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: string; text: string } =>
				Boolean(block) &&
				typeof block === "object" &&
				(block as { type?: unknown }).type === "text" &&
				typeof (block as { text?: unknown }).text === "string",
		)
		.map((block) => block.text)
		.join("")
		.trim();
}

function addUsage(total: AgentCallUsage, message: unknown): void {
	if (!message || typeof message !== "object") return;
	const usage = (message as { usage?: unknown }).usage;
	if (!usage || typeof usage !== "object") return;
	const rec = usage as Record<string, unknown>;
	const input = Number(rec.input) || 0;
	const output = Number(rec.output) || 0;
	const totalTokens = Number(rec.totalTokens) || input + output;
	const costRaw = rec.cost;
	const cost =
		costRaw && typeof costRaw === "object"
			? Number((costRaw as { total?: unknown }).total) || 0
			: Number(costRaw) || 0;
	const cacheRead = Number(rec.cacheRead) || 0;
	const cacheWrite = Number(rec.cacheWrite) || 0;
	total.input += input;
	total.output += output;
	total.cacheRead = (total.cacheRead ?? 0) + cacheRead;
	total.cacheWrite = (total.cacheWrite ?? 0) + cacheWrite;
	total.total += totalTokens;
	total.cost += cost;
}

export async function runShuiAgentSession(options: ShuiAgentSessionRunOptions): Promise<ShuiAgentSessionRunResult> {
	const started = Date.now();
	const cwd = options.cwd?.trim() || homedir();
	const task = options.task ?? options.kind ?? "agent";
	const kind = options.kind ?? "agent";
	const lock = options.lock
		? await acquireNamedLock(
				options.agentDir,
				options.lock.name,
				{ kind: "shui-agent" },
				options.lock.waitMs ?? 0,
				options.lock.maxAgeMs ?? 10 * 60_000,
			)
		: undefined;
	if (options.lock && !lock) throw new Error("Shui 正在处理另一项后台事务，请稍后再试");
	let logged = false;
	let cancelled = false;
	let activeModel: string | undefined;
	const usage: AgentCallUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
	const toolCalls: string[] = [];
	const logCall = (ok: boolean, error?: string, responseText = ""): void => {
		if (logged) return;
		logged = true;
		appendAgentCallLog(options.agentDir, {
			at: new Date().toISOString(),
			task,
			kind,
			ok,
			duration_ms: Date.now() - started,
			...(activeModel ? { model: activeModel } : {}),
			...(usage.total > 0 || usage.cost > 0 ? { usage: { ...usage } } : {}),
			...(toolCalls.length > 0 ? { tools: toolCalls.slice(-20) } : {}),
			prompt_chars: options.prompt.length,
			response_chars: responseText.length,
			...(error ? { error } : {}),
		});
	};
	try {
		if (options.signal?.aborted) throw new ShuiAgentCancelledError();
		let sessionManager: SessionManager;
		if (options.inMemory || !options.sessionPath) {
			sessionManager = SessionManager.inMemory(cwd);
		} else {
			mkdirSync(dirname(options.sessionPath), { recursive: true });
			rotateSessionFileIfNeeded(options.sessionPath, options.maxSessionBytes);
			sessionManager = SessionManager.open(options.sessionPath, undefined, cwd);
			tryChmod600(options.sessionPath);
		}
		options.prepareSession?.(sessionManager);
		const settingsManager = SettingsManager.create(cwd, options.agentDir, { projectTrusted: false });
		const extensionFactories: InlineExtension[] = [...(options.extensionFactories ?? [])];
		if (options.mcp) extensionFactories.push(...shuiMcpExtensionFactories(options.agentDir));
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: options.agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			systemPrompt: options.systemPrompt,
			appendSystemPromptOverride: () => [],
			additionalSkillPaths: [...(options.skillPaths ?? [])],
			extensionFactories,
		});
		await resourceLoader.reload();
		const customTools = [...(options.customTools ?? [])];
		const toolNames = [...new Set([...(options.tools ?? []), ...customTools.map((tool) => tool.name)])];
		let modelRuntime: ModelRuntime | undefined;
		let requestedModel: ReturnType<typeof resolveCliModel>["model"] | undefined;
		const needsRuntime = !options.createSession || Boolean(options.modelRef?.trim() || options.maxTokens);
		if (needsRuntime) {
			try {
				modelRuntime = await cachedModelRuntime(options.agentDir);
				if (options.modelRef?.trim()) {
					requestedModel = resolveTaskModel(modelRuntime, options.modelRef);
				} else if (options.maxTokens) {
					const provider = settingsManager.getDefaultProvider();
					const modelId = settingsManager.getDefaultModel();
					if (provider && modelId) requestedModel = modelRuntime.getModel(provider, modelId);
				}
				requestedModel = withMaxTokens(requestedModel, options.maxTokens ?? 0);
			} catch {
				modelRuntime = undefined;
				requestedModel = undefined;
			}
		}
		const createSession = options.createSession ?? createAgentSession;
		const created = await createSession({
			cwd,
			agentDir: options.agentDir,
			settingsManager,
			resourceLoader,
			sessionManager,
			...(modelRuntime ? { modelRuntime } : {}),
			...(requestedModel ? { model: requestedModel } : {}),
			...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel as ThinkingLevel } : {}),
			tools: toolNames,
			customTools,
		});
		const session = created.session;
		let extensionsBound = false;
		const disposeSession = async (): Promise<void> => {
			if (extensionsBound) {
				try {
					await emitSessionShutdownEvent(session.extensionRunner, {
						type: "session_shutdown",
						reason: "quit",
					});
				} catch {
					// Shutdown hooks are best-effort; dispose still has to run.
				}
			}
			session.dispose();
		};
		if (options.mcp && typeof session.bindExtensions === "function") {
			try {
				await session.bindExtensions({ mode: "print" });
				extensionsBound = true;
			} catch (error) {
				session.dispose();
				throw error;
			}
		}
		activeModel = session.model ? `${session.model.provider}/${session.model.id}` : undefined;
		let assistantText = "";
		let streamText = "";
		let timedOut = false;
		const abortFromSignal = (): void => {
			cancelled = true;
			void session.abort();
		};
		if (options.signal?.aborted) {
			await disposeSession();
			if (!options.inMemory && options.sessionPath) tryChmod600(options.sessionPath);
			throw new ShuiAgentCancelledError();
		}
		options.signal?.addEventListener("abort", abortFromSignal, { once: true });
		try {
			session.setAutoCompactionEnabled(true);
			const unsubscribe = session.subscribe((event) => {
				if (event.type === "auto_retry_start") {
					const seconds = Math.max(1, Math.round(event.delayMs / 1000));
					options.onProgress?.({
						type: "status",
						text: `请求失败，${seconds} 秒后重试（${event.attempt}/${event.maxAttempts}）…`,
					});
					return;
				}
				if (event.type === "auto_retry_end") {
					if (event.success) options.onProgress?.({ type: "status", text: "重试成功，继续处理…" });
					return;
				}
				if (event.type === "compaction_start") {
					options.onProgress?.({ type: "status", text: "正在压缩上下文…" });
					return;
				}
				if (event.type === "compaction_end") {
					options.onProgress?.({
						type: "status",
						text: event.aborted ? "上下文压缩已取消" : "上下文已压缩，继续处理…",
					});
					return;
				}
				if (event.type === "message_start" && event.message.role === "assistant") {
					streamText = "";
				}
				if (event.type === "message_update") {
					const assistantEvent = event.assistantMessageEvent;
					if (assistantEvent?.type === "text_delta") {
						streamText += assistantEvent.delta;
						options.onProgress?.({ type: "text", text: streamText });
					}
					return;
				}
				if (event.type === "tool_execution_start") {
					toolCalls.push(event.toolName);
					options.onProgress?.({ type: "tool_start", toolName: event.toolName });
					return;
				}
				if (event.type === "tool_execution_end") {
					options.onProgress?.({ type: "tool_end", toolName: event.toolName, ok: !event.isError });
					return;
				}
				if (event.type !== "message_end" || event.message.role !== "assistant") return;
				addUsage(usage, event.message);
				// Interactive chat sessions stay out of cost accounting; one-shot task/support
				// sessions and background maintenance turns are automated/periodic usage.
				if (options.inMemory || kind === "maintenance") {
					const raw = event.message as {
						usage?: Usage;
						provider?: string;
						model?: string;
						responseModel?: string;
					};
					const provider = raw.provider || session.model?.provider || "";
					const modelId = raw.model || raw.responseModel || session.model?.id || "";
					if (
						raw.usage &&
						provider &&
						modelId &&
						(raw.usage.totalTokens > 0 || (raw.usage.cost?.total ?? 0) > 0)
					) {
						try {
							recordUsage(options.agentDir, {
								provider,
								model: modelId,
								usage: raw.usage,
								source: kind === "maintenance" ? "automation" : "triage",
							});
						} catch {
							// Usage accounting must never break a task turn.
						}
					}
				}
				const text = messageText(event.message);
				if (text) {
					assistantText = text;
					streamText = text;
					options.onProgress?.({ type: "text", text });
				}
			});
			const timeoutMs = Math.max(10_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
			const timer = setTimeout(() => {
				timedOut = true;
				void session.abort();
			}, timeoutMs);
			try {
				const promptText = (await options.beforePrompt?.(session)) ?? options.prompt;
				if (cancelled || options.signal?.aborted) throw new ShuiAgentCancelledError();
				await session.prompt(promptText, { expandPromptTemplates: false });
			} finally {
				clearTimeout(timer);
				unsubscribe();
			}
			if (cancelled || options.signal?.aborted) {
				throw new ShuiAgentCancelledError();
			}
			if (timedOut) {
				throw new Error(`Shui 处理超时（${Math.round(timeoutMs / 1000)} 秒）`);
			}
			const finalText = lastAssistantText(session, assistantText);
			logCall(true, undefined, finalText);
			return {
				assistantText: finalText,
				...(activeModel ? { model: activeModel } : {}),
				...(usage.total > 0 || usage.cost > 0 ? { usage } : {}),
				...(toolCalls.length > 0 ? { tools: [...new Set(toolCalls)] } : {}),
			};
		} finally {
			options.signal?.removeEventListener("abort", abortFromSignal);
			await disposeSession();
			if (!options.inMemory && options.sessionPath) tryChmod600(options.sessionPath);
		}
	} catch (error) {
		const wasCancelled = error instanceof ShuiAgentCancelledError || cancelled || options.signal?.aborted;
		logCall(false, wasCancelled ? "已停止" : error instanceof Error ? error.message : String(error));
		if (wasCancelled) throw new ShuiAgentCancelledError();
		throw error;
	} finally {
		lock?.release();
	}
}
