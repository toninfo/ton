/**
 * Colleague alias table used by MCP `resolve_colleague`.
 * Path priority: TON_PEOPLE_ALIASES -> agentDir/settings.json peopleAliasesPath -> agentDir/people-aliases.yaml.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { expandTildePath } from "../config.ts";

export interface PeopleAliasEntry {
	canonical: string;
	preferred: string;
	aliases: string[];
	team: string;
	note: string;
}

export interface PeopleAliasesLoadResult {
	path: string;
	exists: boolean;
	entries: PeopleAliasEntry[];
	error?: string;
}

export type PeopleAliasMatchedBy = "canonical" | "preferred" | "alias";

export interface PeopleAliasMatchDetail {
	canonical: string;
	preferred: string;
	team: string;
	note: string;
	matched_by: PeopleAliasMatchedBy;
}

export interface PeopleAliasQueryResult {
	query: string;
	matches: string[];
	ambiguous: boolean;
	details: PeopleAliasMatchDetail[];
}

export function normalizePersonName(value: string): string {
	return value.replace(/\s+/g, "").toLowerCase();
}

function resolveAliasFilePath(raw: string, cwd: string): string {
	return resolve(cwd, expandTildePath(raw.trim()));
}

function readSettingsAliasesPath(agentDir: string, cwd: string): string | undefined {
	const settingsPath = join(agentDir, "settings.json");
	if (!existsSync(settingsPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const raw = (parsed as Record<string, unknown>).peopleAliasesPath;
		if (typeof raw === "string" && raw.trim()) return resolveAliasFilePath(raw, cwd);
	} catch {
		// Ignore malformed settings here; the default path and tool hint still apply.
	}
	return undefined;
}

export function peopleAliasesPath(agentDir: string, cwd: string): string {
	const env = process.env.TON_PEOPLE_ALIASES;
	if (env?.trim()) return resolveAliasFilePath(env, cwd);
	return readSettingsAliasesPath(agentDir, cwd) ?? join(agentDir, "people-aliases.yaml");
}

function stringList(value: unknown): string[] {
	if (typeof value === "string") return value.trim() ? [value.trim()] : [];
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter(Boolean);
}

function stringField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	return typeof value === "string" ? value.trim() : "";
}

function coercePeopleAlias(record: Record<string, unknown>, fallbackCanonical = ""): PeopleAliasEntry | undefined {
	const canonicalRaw = stringField(record, "canonical") || stringField(record, "name") || fallbackCanonical.trim();
	const preferredRaw = stringField(record, "preferred");
	const canonical = canonicalRaw || preferredRaw;
	if (!canonical) return undefined;
	const preferred = preferredRaw || canonical;
	const seen = new Set([normalizePersonName(canonical), normalizePersonName(preferred)]);
	const aliases: string[] = [];
	for (const alias of stringList(record.aliases)) {
		const key = normalizePersonName(alias);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		aliases.push(alias);
	}
	return {
		canonical,
		preferred,
		aliases,
		team: stringField(record, "team"),
		note: stringField(record, "note"),
	};
}

function parsePeopleAliases(parsed: unknown): PeopleAliasEntry[] {
	let rows: unknown[] = [];
	if (Array.isArray(parsed)) {
		rows = parsed;
	} else if (parsed && typeof parsed === "object") {
		const record = parsed as Record<string, unknown>;
		if (Array.isArray(record.people)) {
			rows = record.people;
		} else {
			const out: PeopleAliasEntry[] = [];
			for (const [canonical, value] of Object.entries(record)) {
				if (!Array.isArray(value)) continue;
				const entry = coercePeopleAlias({ canonical, aliases: value });
				if (entry) out.push(entry);
			}
			return out;
		}
	}
	const out: PeopleAliasEntry[] = [];
	for (const row of rows) {
		if (!row || typeof row !== "object" || Array.isArray(row)) continue;
		const entry = coercePeopleAlias(row as Record<string, unknown>);
		if (entry) out.push(entry);
	}
	return out;
}

export function loadPeopleAliases(agentDir: string, cwd: string): PeopleAliasesLoadResult {
	const path = peopleAliasesPath(agentDir, cwd);
	if (!existsSync(path)) return { path, exists: false, entries: [] };
	try {
		const parsed = parseYaml(readFileSync(path, "utf8")) as unknown;
		return { path, exists: true, entries: parsePeopleAliases(parsed) };
	} catch (error) {
		return {
			path,
			exists: true,
			entries: [],
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function matchEntry(entry: PeopleAliasEntry, needle: string): PeopleAliasMatchedBy | undefined {
	if (normalizePersonName(entry.canonical) === needle) return "canonical";
	if (normalizePersonName(entry.preferred) === needle) return "preferred";
	if (entry.aliases.some((alias) => normalizePersonName(alias) === needle)) return "alias";
	return undefined;
}

export function resolveColleagueAliases(
	entries: readonly PeopleAliasEntry[],
	queries: readonly string[],
): PeopleAliasQueryResult[] {
	return queries.map((query) => {
		const needle = normalizePersonName(query.trim());
		const matches: string[] = [];
		const details: PeopleAliasMatchDetail[] = [];
		const seen = new Set<string>();
		if (needle) {
			for (const entry of entries) {
				if (seen.has(entry.canonical)) continue;
				const matchedBy = matchEntry(entry, needle);
				if (!matchedBy) continue;
				seen.add(entry.canonical);
				matches.push(entry.canonical);
				details.push({
					canonical: entry.canonical,
					preferred: entry.preferred,
					team: entry.team,
					note: entry.note,
					matched_by: matchedBy,
				});
			}
		}
		return { query, matches, ambiguous: matches.length > 1, details };
	});
}

export function peopleAliasesHint(result: PeopleAliasesLoadResult): string | undefined {
	if (!result.exists) {
		return `未找到同事别名表：${result.path}。请在 settings.json 设置 peopleAliasesPath，或设置环境变量 TON_PEOPLE_ALIASES。`;
	}
	if (result.error) return `同事别名表解析失败（${result.path}）：${result.error}`;
	if (result.entries.length === 0) return `同事别名表为空：${result.path}`;
	return undefined;
}

/** Compact honorific reference for prompts: canonical/aliases → preferred form of address. */
export function renderPeopleAliasesForPrompt(agentDir: string, cwd = agentDir): string {
	const loaded = loadPeopleAliases(agentDir, cwd);
	if (!loaded.exists || loaded.entries.length === 0) return "";
	return loaded.entries
		.map((entry) => {
			const aliases = entry.aliases.length > 0 ? `（${entry.aliases.join("、")}）` : "";
			const team = entry.team ? ` · ${entry.team}` : "";
			return `- ${entry.canonical}${aliases}${team} → 称呼「${entry.preferred}」`;
		})
		.join("\n");
}
