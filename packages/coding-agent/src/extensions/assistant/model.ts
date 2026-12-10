import { readFileSync } from "node:fs";
import type { Api, Model } from "@ton/pi-ai";
import { resolveCliModel } from "../../core/model-resolver.ts";
import { ModelRuntime } from "../../core/model-runtime.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { recordUsage } from "../../core/usage-ledger.ts";
import { assertWithinDailyLimit } from "../../core/usage-limits.ts";
import { loadJudgeConfig } from "../kb/wechat/judge-config.ts";
import { loadModels } from "./models.ts";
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

/** Use the local Qwen endpoint that also serves the WeChat judge. */
export async function createQwenCompleter(agentDir: string): Promise<{ complete: Completer; model: string }> {
	const config = loadJudgeConfig(agentDir);
	if (!config.baseUrl.trim() || !config.model.trim()) {
		throw new Error("Qwen 判官未配置 baseUrl/model（kb/judge.json）");
	}
	const key = config.apiKeyEnv
		? process.env[config.apiKeyEnv]
		: config.apiKeyFile
			? readFileSync(config.apiKeyFile, "utf8").trim()
			: undefined;
	const complete: Completer = async (system, user, signal) => {
		const response = await fetch(chatEndpoint(config.baseUrl), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(key ? { authorization: `Bearer ${key}` } : {}),
			},
			body: JSON.stringify({
				model: config.model,
				temperature: 0,
				messages: [
					{ role: "system", content: system },
					{ role: "user", content: user },
				],
			}),
			signal,
		});
		if (!response.ok) throw new Error(`Qwen HTTP ${response.status}`);
		const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
		return data.choices?.[0]?.message?.content ?? "";
	};
	return { complete, model: `qwen/${config.model}` };
}

/** Shui's TUI-independent model selection: local Qwen or the ton model registry. */
export async function createAssistantCompleter(options: {
	agentDir: string;
	cwd: string;
	modelRef: string;
	forceModelRef?: string;
	maxTokens?: number;
}): Promise<{ complete: Completer; model: string }> {
	const choice = loadModels(options.agentDir).triage;
	if (choice === "qwen" && !options.forceModelRef?.trim()) return createQwenCompleter(options.agentDir);
	return createModelCompleter({
		agentDir: options.agentDir,
		cwd: options.cwd,
		modelRef: options.forceModelRef?.trim() || options.modelRef,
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
