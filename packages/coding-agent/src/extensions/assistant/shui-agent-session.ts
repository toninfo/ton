/**
 * Low-level pi AgentSession runner shared by Shui's chat and background maintenance turns.
 * Keeps model/session setup identical so all of her thinking uses the same agent engine.
 */

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentSession } from "../../core/agent-session.ts";
import type { InlineExtension, ToolDefinition } from "../../core/extensions/types.ts";
import { resolveCliModel } from "../../core/model-resolver.ts";
import { ModelRuntime } from "../../core/model-runtime.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { SessionManager } from "../../core/session-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { acquireNamedLock } from "./locks.ts";

export interface ShuiAgentSessionLock {
	name: string;
	waitMs?: number;
	maxAgeMs?: number;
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
	/** Optional model override for task agents (assistant models catalog / ton model ref). */
	modelRef?: string;
	extensionFactories?: readonly InlineExtension[];
	timeoutMs?: number;
	lock?: ShuiAgentSessionLock;
	prepareSession?: (sessionManager: SessionManager) => void;
	createSession?: typeof createAgentSession;
}

export interface ShuiAgentSessionRunResult {
	assistantText: string;
	model?: string;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

function lastAssistantText(session: AgentSession, captured: string): string {
	const text = captured.trim();
	if (text) return text;
	try {
		return session.getLastAssistantText()?.trim() ?? "";
	} catch {
		return "";
	}
}

export async function runShuiAgentSession(options: ShuiAgentSessionRunOptions): Promise<ShuiAgentSessionRunResult> {
	const cwd = options.cwd?.trim() || homedir();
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
	try {
		let sessionManager: SessionManager;
		if (options.inMemory || !options.sessionPath) {
			sessionManager = SessionManager.inMemory(cwd);
		} else {
			mkdirSync(dirname(options.sessionPath), { recursive: true });
			sessionManager = SessionManager.open(options.sessionPath, undefined, cwd);
		}
		options.prepareSession?.(sessionManager);
		const settingsManager = SettingsManager.create(cwd, options.agentDir, { projectTrusted: false });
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
			extensionFactories: [...(options.extensionFactories ?? [])],
		});
		await resourceLoader.reload();
		const customTools = [...(options.customTools ?? [])];
		const toolNames = [...new Set([...(options.tools ?? []), ...customTools.map((tool) => tool.name)])];
		let modelRuntime: ModelRuntime | undefined;
		let requestedModel: ReturnType<typeof resolveCliModel>["model"] | undefined;
		if (options.modelRef?.trim()) {
			try {
				modelRuntime = await ModelRuntime.create({
					authPath: join(options.agentDir, "auth.json"),
					modelsPath: join(options.agentDir, "models.json"),
				});
				requestedModel = resolveCliModel({ cliModel: options.modelRef.trim(), modelRuntime }).model;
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
			tools: toolNames,
			customTools,
		});
		const session = created.session;
		let assistantText = "";
		let timedOut = false;
		try {
			session.setAutoCompactionEnabled(true);
			const unsubscribe = session.subscribe((event) => {
				if (event.type !== "message_end" || event.message.role !== "assistant") return;
				const content = Array.isArray((event.message as { content?: unknown }).content)
					? ((event.message as { content: Array<{ type?: string; text?: string }> }).content ?? [])
					: [];
				const text = content
					.filter((block) => block.type === "text" && typeof block.text === "string")
					.map((block) => block.text ?? "")
					.join("")
					.trim();
				if (text) assistantText = text;
			});
			const timeoutMs = Math.max(10_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
			const timer = setTimeout(() => {
				timedOut = true;
				void session.abort();
			}, timeoutMs);
			try {
				await session.prompt(options.prompt, { expandPromptTemplates: false });
			} finally {
				clearTimeout(timer);
				unsubscribe();
			}
			if (timedOut) {
				throw new Error(`Shui 处理超时（${Math.round(timeoutMs / 1000)} 秒）`);
			}
			const model = session.model ? `${session.model.provider}/${session.model.id}` : undefined;
			return { assistantText: lastAssistantText(session, assistantText), ...(model ? { model } : {}) };
		} finally {
			session.dispose();
		}
	} finally {
		lock?.release();
	}
}
