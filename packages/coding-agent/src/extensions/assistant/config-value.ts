/**
 * One resolver for secret/config references used by models.json, judge.json and the KB config.
 *
 * Supported forms:
 *   env:NAME            environment variable
 *   file:/abs/path      absolute path, or `~/path`, or a path relative to the agent dir
 *   auth:provider       `auth.json` → provider.key / apiKey / access_token
 *   ${NAME}             environment interpolation inside a literal
 *   anything else       literal value
 *
 * A missing env/file/auth target returns an error instead of silently becoming an empty key; the
 * caller decides whether that is fatal. `maskConfigValue` keeps references readable in CLI output
 * and hides literal secrets.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AssistantModels } from "./models.ts";

export type ConfigValueSource = "env" | "file" | "auth" | "literal" | "unset";

export interface ResolvedConfigValue {
	value?: string;
	source: ConfigValueSource;
	error?: string;
}

export function resolveConfigValue(agentDir: string, ref: string | undefined): ResolvedConfigValue {
	if (!ref || !ref.trim()) return { source: "unset" };
	const raw = ref.trim();
	if (raw.startsWith("env:")) {
		const name = raw.slice(4).trim();
		if (!name) return { source: "env", error: "env reference has no name" };
		const value = process.env[name]?.trim();
		return value ? { value, source: "env" } : { source: "env", error: `环境变量 ${name} 未设置` };
	}
	if (raw.startsWith("auth:")) {
		const provider = raw.slice(5).trim();
		try {
			const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>;
			const entry = auth[provider];
			if (typeof entry !== "object" || entry === null) {
				return { source: "auth", error: `auth.json 里没有 ${provider}` };
			}
			const record = entry as Record<string, unknown>;
			const key = record.key ?? record.apiKey ?? record.access_token;
			return typeof key === "string" && key.trim()
				? { value: key.trim(), source: "auth" }
				: { source: "auth", error: `auth.json 的 ${provider} 没有 key` };
		} catch {
			return { source: "auth", error: "无法读取 auth.json" };
		}
	}
	if (raw.startsWith("file:")) {
		const path = expandConfigPath(raw.slice(5).trim(), agentDir);
		try {
			const value = readFileSync(path, "utf8").trim();
			return value ? { value, source: "file" } : { source: "file", error: `${path} 是空文件` };
		} catch {
			return { source: "file", error: `无法读取 ${path}` };
		}
	}
	let error: string | undefined;
	const value = raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
		const env = process.env[name];
		if (env === undefined || env === "") {
			error = `环境变量 ${name} 未设置`;
			return "";
		}
		return env;
	});
	if (error) return { source: "env", error };
	return { value, source: value === raw ? "literal" : "env" };
}

export function expandConfigPath(path: string, agentDir: string): string {
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	if (isAbsolute(path)) return path;
	return join(agentDir, path);
}

/** References stay visible; literal secrets never leave the process. */
export function maskConfigValue(ref: string | undefined): string | undefined {
	if (!ref) return ref;
	const raw = ref.trim();
	if (/^(env|file|auth):/.test(raw) || raw.includes("${")) return raw;
	return "***";
}

/** Copy of the model catalog with literal keys masked, for `models show` and JSON output. */
export function maskModels(models: AssistantModels): AssistantModels {
	const maskEntries = <T extends { apiKey?: string }>(entries: Record<string, T>): Record<string, T> =>
		Object.fromEntries(
			Object.entries(entries).map(([id, entry]) => [id, { ...entry, apiKey: maskConfigValue(entry.apiKey) }]),
		);
	return {
		...models,
		textModels: maskEntries(models.textModels),
		imageModels: maskEntries(models.imageModels),
	};
}
