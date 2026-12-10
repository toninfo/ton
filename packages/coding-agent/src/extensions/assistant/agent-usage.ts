/**
 * Best-effort usage extraction from external coding-agent output.
 *
 * ton runs these CLIs with their JSON output mode. Each one reports tokens in a different shape,
 * and some do not report a model at all; unknown fields stay zero so the call still shows up.
 */

import type { Usage } from "@ton/pi-ai";
import { DEEPSEEK_MODELS } from "@ton/pi-ai/providers/deepseek.models";
import type { CodingAgentId } from "./agents.ts";

export interface ParsedAgentUsage {
	provider: string;
	model: string;
	usage: Usage;
	id?: string;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function number(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Map an external agent's model id to the provider/model that owns its daily limit. Claude Code
 * reports `deepseek-v4-flash` while ton's catalog calls the same model `deepseek-flash`; recording
 * the catalog key makes external runs count against the same cap as ton's own calls.
 */
function normalizeModel(
	agent: CodingAgentId,
	modelId: string,
	providerHint?: string,
): { provider: string; model: string } {
	const normalized = modelId
		.trim()
		.toLowerCase()
		.replace(/\[.*\]$/, "");
	const alias = normalized === "deepseek-v4-flash" ? "deepseek-flash" : normalized;
	const catalog = DEEPSEEK_MODELS as unknown as Record<string, unknown>;
	if (alias in catalog || normalized.startsWith("deepseek")) {
		return { provider: "deepseek", model: alias };
	}
	if (normalized.startsWith("claude")) return { provider: "anthropic", model: normalized };
	return { provider: providerHint || agent, model: modelId };
}

/**
 * Catalog price for a model id, in USD. Claude Code does not recognise the DeepSeek models it is
 * pointed at (it logs `unrecognized_model` and falls back to a default price), so its
 * `total_cost_usd` is not trustworthy for them; the catalog rates are.
 */
export function catalogCost(modelId: string, costUsage: Usage): number | undefined {
	const normalized = modelId
		.trim()
		.toLowerCase()
		.replace(/\[.*\]$/, "");
	const alias = normalized === "deepseek-v4-flash" ? "deepseek-flash" : normalized;
	const catalog = DEEPSEEK_MODELS as unknown as Record<
		string,
		{ cost?: { input: number; output: number; cacheRead: number; cacheWrite: number } }
	>;
	const rates = catalog[alias]?.cost;
	if (!rates) return undefined;
	return (
		(costUsage.input * rates.input +
			costUsage.output * rates.output +
			costUsage.cacheRead * rates.cacheRead +
			costUsage.cacheWrite * rates.cacheWrite) /
		1_000_000
	);
}

function usage(input: number, output: number, cacheRead: number, cacheWrite: number, reasoning = 0, cost = 0): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(reasoning > 0 ? { reasoning } : {}),
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function jsonObjects(text: string): JsonObject[] {
	const objects: JsonObject[] = [];
	const whole = text.trim();
	if (whole.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(whole);
			if (isObject(parsed)) objects.push(parsed);
		} catch {
			// Mixed output (progress lines, a single result object at the end); scan lines below.
		}
	}
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isObject(parsed)) objects.push(parsed);
		} catch {
			// Not a JSON line.
		}
	}
	return objects;
}

/** Claude Code `--output-format json`: one `result` object with Anthropic-style token names. */
function parseClaude(objects: JsonObject[]): ParsedAgentUsage[] {
	const result = objects.findLast((object) => object.type === "result") ?? objects.at(-1);
	if (!result) return [];
	const raw = isObject(result.usage) ? result.usage : {};
	// `modelUsage` keys name the models; its per-model fields are camelCase, so tokens come from
	// the top-level `usage` and only the model name is taken from here.
	const modelUsage = isObject(result.modelUsage) ? Object.keys(result.modelUsage) : [];
	const model = modelUsage[0] ?? (typeof result.model === "string" ? result.model : "claude-code");
	const parsed = usage(
		number(raw.input_tokens),
		number(raw.output_tokens),
		number(raw.cache_read_input_tokens),
		number(raw.cache_creation_input_tokens),
	);
	const computed = catalogCost(model, parsed);
	if (computed !== undefined) parsed.cost.total = computed;
	else parsed.cost.total = number(result.total_cost_usd);
	const mapped = normalizeModel("claude", model);
	return [
		{
			provider: mapped.provider,
			model: mapped.model,
			usage: parsed,
			...(typeof result.session_id === "string" ? { id: `claude:${result.session_id}` } : {}),
		},
	];
}

/** Codex `exec --json`: cumulative `token_count` events. */
function parseCodex(objects: JsonObject[]): ParsedAgentUsage[] {
	let last: JsonObject | undefined;
	for (const object of objects) {
		if (object.type !== "token_count" || !isObject(object.info)) continue;
		if (isObject(object.info.total_token_usage)) last = object.info.total_token_usage;
	}
	if (!last) return [];
	return [
		{
			provider: "codex",
			model: "exec",
			usage: usage(
				number(last.input_tokens),
				number(last.output_tokens),
				number(last.cached_input_tokens),
				0,
				number(last.reasoning_output_tokens),
			),
		},
	];
}

/** OpenCode `run --format json`: assistant message updates, one entry per message id. */
function parseOpenCode(objects: JsonObject[]): ParsedAgentUsage[] {
	const messages = new Map<string, JsonObject>();
	for (const object of objects) {
		const properties = isObject(object.properties) ? object.properties : undefined;
		const info = properties && isObject(properties.info) ? properties.info : undefined;
		if (!info || info.role !== "assistant" || !isObject(info.tokens)) continue;
		const id = typeof info.id === "string" ? info.id : JSON.stringify(info.tokens);
		messages.set(id, info);
	}
	const total: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		reasoning: number;
		cost: number;
	} = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 };
	let provider = "opencode";
	let model = "run";
	for (const info of messages.values()) {
		const tokens = isObject(info.tokens) ? info.tokens : {};
		const cache = isObject(tokens.cache) ? tokens.cache : {};
		total.input += number(tokens.input);
		total.output += number(tokens.output);
		total.reasoning += number(tokens.reasoning);
		total.cacheRead += number(cache.read);
		total.cacheWrite += number(cache.write);
		total.cost += number(info.cost);
		if (typeof info.providerID === "string") provider = info.providerID;
		if (typeof info.modelID === "string") model = info.modelID;
	}
	if (messages.size === 0) return [];
	const mapped = normalizeModel("opencode", model, provider);
	return [
		{
			provider: mapped.provider,
			model: mapped.model,
			usage: usage(total.input, total.output, total.cacheRead, total.cacheWrite, total.reasoning, total.cost),
		},
	];
}

/** Cursor Agent `--output-format json`: result object, usage fields when present. */
function parseCursor(objects: JsonObject[]): ParsedAgentUsage[] {
	const result = objects.findLast((object) => isObject(object.usage));
	if (!result || !isObject(result.usage)) return [];
	const raw = result.usage;
	return [
		{
			provider: "cursor",
			model: "agent",
			usage: usage(
				number(raw.input_tokens),
				number(raw.output_tokens),
				number(raw.cache_read_input_tokens),
				number(raw.cache_creation_input_tokens),
			),
		},
	];
}

/** Parse the tail of an external agent's log. Unknown or absent usage yields an empty list. */
export function parseAgentUsage(agent: CodingAgentId, output: string): ParsedAgentUsage[] {
	const objects = jsonObjects(output);
	switch (agent) {
		case "claude":
			return parseClaude(objects);
		case "codex":
			return parseCodex(objects);
		case "opencode":
			return parseOpenCode(objects);
		case "cursor":
			return parseCursor(objects);
		case "ton":
			// ton records its own print-mode usage in the ledger.
			return [];
	}
}
