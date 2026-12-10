import { readFileSync } from "node:fs";
import type { Api, Model } from "@ton/pi-ai";
import { resolveCliModel } from "../../core/model-resolver.ts";
import { ModelRuntime } from "../../core/model-runtime.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { recordUsage } from "../../core/usage-ledger.ts";
import { assertWithinDailyLimit } from "../../core/usage-limits.ts";
import { loadJudgeConfig } from "../kb/wechat/judge-config.ts";
import { loadModels, resolveModelKey, type TextModelEntry, textModel } from "./models.ts";
import type { Completer } from "./triage.ts";

const MAX_TOKENS = 1200;

/**
 * A completer on the configured triage model, falling back to the default model of ton settings.
 * No session, no tools, nothing written to session files.
 */
export async function createModelCompleter(options: {
	agentDir: string;
	cwd: string;
	modelRef: string;
	maxTokens?: number;
}): Promise<{ complete: Completer; model: string }> {
	const runtime = await ModelRuntime.create();
	const model = resolveModel(runtime, options);
	const maxTokens = options.maxTokens ?? MAX_TOKENS;
	const complete: Completer = async (system, user, signal) => {
		// Triage calls bypass AgentSession; apply the same daily cap before sending.
		assertWithinDailyLimit(model, options.agentDir);
		const message = await runtime.completeSimple(
			model,
			{ systemPrompt: system, messages: [{ role: "user", content: user, timestamp: Date.now() }] },
			{ maxTokens, signal, cacheRetention: "none" },
		);
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			throw new Error(message.errorMessage ?? `model ${message.stopReason}`);
		}
		// Triage bypasses AgentSession, so its spend must be recorded explicitly.
		try {
			if (message.usage.totalTokens > 0 || message.usage.cost.total > 0) {
				recordUsage(options.agentDir, {
					provider: model.provider,
					model: model.id,
					usage: message.usage,
					source: "triage",
				});
			}
		} catch {
			// Usage accounting must never break triage.
		}
		return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
	};
	return { complete, model: `${model.provider}/${model.id}` };
}

function chatEndpoint(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return /\/v1$/.test(trimmed) ? `${trimmed}/chat/completions` : `${trimmed}/v1/chat/completions`;
}

/** OpenAI-compatible completer for a catalog entry; Qwen falls back to judge.json's endpoint. */
export async function createOpenAICompleter(
	agentDir: string,
	entry: TextModelEntry,
): Promise<{ complete: Completer; model: string }> {
	const config = loadJudgeConfig(agentDir);
	const baseUrl = entry.baseUrl || config.baseUrl;
	const modelId = entry.model || config.model;
	if (!baseUrl.trim() || !modelId.trim()) {
		throw new Error(`模型 ${entry.label} 未配置 baseUrl/model`);
	}
	const key =
		resolveModelKey(agentDir, entry.apiKey) ??
		(config.apiKeyEnv
			? process.env[config.apiKeyEnv]
			: config.apiKeyFile
				? readFileSync(config.apiKeyFile, "utf8").trim()
				: undefined);
	const complete: Completer = async (system, user, signal) => {
		const response = await fetch(chatEndpoint(baseUrl), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(key ? { authorization: `Bearer ${key}` } : {}),
			},
			body: JSON.stringify({
				model: modelId,
				temperature: 0,
				messages: [
					{ role: "system", content: system },
					{ role: "user", content: user },
				],
			}),
			signal,
		});
		if (!response.ok) throw new Error(`${entry.label} HTTP ${response.status}`);
		const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
		return data.choices?.[0]?.message?.content ?? "";
	};
	return { complete, model: `openai/${modelId}` };
}

/** Shui's TUI-independent model selection: local Qwen or the ton model registry. */
export async function createAssistantCompleter(options: {
	agentDir: string;
	cwd: string;
	modelRef: string;
	forceModelRef?: string;
	maxTokens?: number;
}): Promise<{ complete: Completer; model: string }> {
	if (options.forceModelRef?.trim()) {
		return createModelCompleter({
			agentDir: options.agentDir,
			cwd: options.cwd,
			modelRef: options.forceModelRef,
			maxTokens: options.maxTokens,
		});
	}
	const models = loadModels(options.agentDir);
	const entry = textModel(options.agentDir, models.triage);
	if (entry.runtime === "openai") return createOpenAICompleter(options.agentDir, entry);
	return createModelCompleter({
		agentDir: options.agentDir,
		cwd: options.cwd,
		modelRef: entry.model || options.modelRef,
		maxTokens: options.maxTokens,
	});
}

function resolveModel(runtime: ModelRuntime, options: { agentDir: string; cwd: string; modelRef: string }): Model<Api> {
	const configured = options.modelRef.trim()
		? resolveCliModel({ cliModel: options.modelRef, modelRuntime: runtime })
		: undefined;
	if (configured?.model) return configured.model;
	const settings = SettingsManager.create(options.cwd, options.agentDir, { projectTrusted: false });
	const provider = settings.getDefaultProvider();
	const modelId = settings.getDefaultModel();
	if (provider && modelId) {
		const fallback = runtime.getModel(provider, modelId);
		if (fallback) return fallback;
	}
	throw new Error(
		`triage model "${options.modelRef}" not found${configured?.error ? ` (${configured.error})` : ""}, and no default model is set`,
	);
}
