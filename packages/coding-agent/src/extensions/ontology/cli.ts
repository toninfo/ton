/**
 * `ton ontology`: inspect and build the local lightweight entity/alias index.
 * Product code never auto-confirms candidates; `confirm` is always an explicit operator action.
 */

import { existsSync, readFileSync } from "node:fs";
import chalk from "chalk";
import { APP_NAME } from "../../config.ts";
import { confirmOntology, suggestOntology } from "./operations.ts";
import { getOntologyPath } from "./paths.ts";
import { resolveOntologyQuery } from "./resolve.ts";
import {
	collectOntologyCandidates,
	loadCandidatesFromFile,
	ONTOLOGY_SOURCE_IDS,
	type OntologySourceId,
} from "./sources.ts";
import { listOntologyHistory, loadOntology, OntologyBusyError, rollbackOntology, validateOntology } from "./store.ts";
import type { OntologyCandidate, OntologyDocument } from "./types.ts";

const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} ontology resolve <name> [--json]
  ${APP_NAME} ontology suggest [--from ${ONTOLOGY_SOURCE_IDS.join("|")}|all] [--file <json>] [--limit <n>] [--json]
  ${APP_NAME} ontology confirm <entity-id|canonical|alias> [--alias <text>] [--json]
  ${APP_NAME} ontology validate [--json]
  ${APP_NAME} ontology history [--json]
  ${APP_NAME} ontology rollback [history-file|revision] [--json]

Local entity/alias index: <agentDir>/ontology/entities.json
Candidates are always suggested until explicitly confirmed.
Auto-context integration is opt-in: TON_ONTOLOGY_AUTO_CONTEXT=1`;

const HELP_HINT = chalk.dim(`Use "${APP_NAME} ontology --help" for usage.`);

export interface OntologyCommandOptions {
	cwd: string;
	agentDir: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
}

interface ParsedOntologyArgs {
	positional: string[];
	json: boolean;
	help: boolean;
	from?: string;
	file?: string;
	alias?: string;
	limit?: number;
	error?: string;
}

const VALUE_OPTIONS = new Set(["--from", "--file", "--alias", "--limit"]);

function parseCliArgs(args: string[]): ParsedOntologyArgs {
	const out: ParsedOntologyArgs = { positional: [], json: false, help: false };
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!;
		if (arg === "-h" || arg === "--help") {
			out.help = true;
			continue;
		}
		if (arg === "--json") {
			out.json = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq === -1 ? arg : arg.slice(0, eq);
			const inline = eq === -1 ? undefined : arg.slice(eq + 1);
			if (!VALUE_OPTIONS.has(name)) {
				out.error = `Unknown option: ${name}`;
				return out;
			}
			const value = inline ?? args[++index];
			if (value === undefined || value.startsWith("--")) {
				out.error = `${name} requires a value`;
				return out;
			}
			if (name === "--from") out.from = value;
			else if (name === "--file") out.file = value;
			else if (name === "--alias") out.alias = value;
			else if (name === "--limit") {
				const parsed = Number.parseInt(value, 10);
				if (!Number.isInteger(parsed) || parsed <= 0) {
					out.error = "--limit requires a positive integer";
					return out;
				}
				out.limit = parsed;
			}
			continue;
		}
		out.positional.push(arg);
	}
	return out;
}

function parseSources(value: string | undefined): { sources?: OntologySourceId[]; error?: string } {
	if (!value || value.trim() === "all") return {};
	const out: OntologySourceId[] = [];
	for (const raw of value.split(",")) {
		const token = raw.trim().toLowerCase().replace(/-/g, "_");
		if (!token) continue;
		if (token === "resolve_colleague" || token === "people_aliases" || token === "people-aliases") {
			out.push("aliases");
			continue;
		}
		if ((ONTOLOGY_SOURCE_IDS as readonly string[]).includes(token)) {
			out.push(token as OntologySourceId);
			continue;
		}
		return { error: `Unknown source: ${raw.trim()} (allowed: ${ONTOLOGY_SOURCE_IDS.join(", ")}, all)` };
	}
	if (out.length === 0) return { error: "No sources selected" };
	return { sources: [...new Set(out)] };
}

function entityCounts(ontology: OntologyDocument): {
	entities: number;
	confirmed_aliases: number;
	suggested_aliases: number;
} {
	let confirmed = 0;
	let suggested = 0;
	for (const entity of ontology.entities) {
		for (const alias of entity.aliases) {
			if (alias.status === "confirmed") confirmed += 1;
			else suggested += 1;
		}
	}
	return { entities: ontology.entities.length, confirmed_aliases: confirmed, suggested_aliases: suggested };
}

export async function runOntologyCommand(args: string[], options: OntologyCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [cmd, ...rest] = args;
	if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
		log(HELP);
		return 0;
	}
	const parsed = parseCliArgs(rest);
	if (parsed.error) {
		error(`${parsed.error}\n${HELP_HINT}`);
		return 1;
	}
	if (parsed.help) {
		log(HELP);
		return 0;
	}

	try {
		switch (cmd) {
			case "resolve": {
				const query = parsed.positional.join(" ").trim();
				if (!query) {
					error(`Missing name.\n${HELP_HINT}`);
					return 1;
				}
				const loaded = loadOntology(options.agentDir);
				if (loaded.exists && loaded.error) {
					error(`Invalid ontology: ${loaded.error}`);
					return 1;
				}
				const ontology = loaded.ontology ?? {
					schema: 1 as const,
					revision: 0,
					updated_at: "",
					entities: [],
					relations: [],
				};
				const result = resolveOntologyQuery(ontology, query);
				if (parsed.json) {
					log(JSON.stringify(result));
				} else {
					if (result.matches.length === 0) log(`No confirmed match for: ${query}`);
					for (const match of result.matches) {
						log(`confirmed: ${match.entityId} [${match.type}] ${match.canonical} (alias: ${match.matchedAlias})`);
					}
					if (result.ambiguous) log(`ambiguous: ${result.matches.map((item) => item.canonical).join(", ")}`);
					for (const suggestion of result.suggestions) {
						log(
							`suggested: ${suggestion.entityId} [${suggestion.type}] ${suggestion.canonical} (alias: ${suggestion.matchedAlias})`,
						);
					}
				}
				return 0;
			}
			case "suggest": {
				const parsedSources = parseSources(parsed.from);
				if (parsedSources.error) {
					error(parsedSources.error);
					return 1;
				}
				let candidates: OntologyCandidate[] = [];
				if (parsed.file) {
					try {
						candidates = loadCandidatesFromFile(parsed.file);
					} catch (cause) {
						error(cause instanceof Error ? cause.message : String(cause));
						return 1;
					}
				}
				const shouldExtract = parsed.from !== undefined || !parsed.file;
				if (shouldExtract) {
					candidates = candidates.concat(
						await collectOntologyCandidates(options.agentDir, {
							sources: parsedSources.sources,
							limit: parsed.limit,
						}),
					);
				}
				if (candidates.length === 0) {
					if (parsed.json)
						log(JSON.stringify({ changed: false, added_entities: 0, added_aliases: 0, conflicts: [] }));
					else log("No candidate entities found.");
					return 0;
				}
				const result = await suggestOntology(options.agentDir, candidates);
				const counts = entityCounts(result.ontology);
				if (parsed.json) {
					log(
						JSON.stringify({
							changed: result.changed,
							revision: result.ontology.revision,
							added_entities: result.addedEntities,
							added_aliases: result.addedAliases,
							conflicts: result.conflicts,
							...counts,
							path: getOntologyPath(options.agentDir),
						}),
					);
				} else {
					log(
						`ontology: ${counts.entities} entities (${counts.confirmed_aliases} confirmed aliases, ${counts.suggested_aliases} suggested aliases), added ${result.addedEntities} entities / ${result.addedAliases} aliases`,
					);
					for (const conflict of result.conflicts) {
						log(`conflict: ${conflict.message}`);
					}
					log(`path: ${getOntologyPath(options.agentDir)}`);
				}
				return 0;
			}
			case "confirm": {
				const target = parsed.positional.join(" ").trim();
				if (!target) {
					error(`Missing entity id or alias.\n${HELP_HINT}`);
					return 1;
				}
				const result = await confirmOntology(options.agentDir, target, { alias: parsed.alias });
				if (parsed.json) {
					log(
						JSON.stringify({
							ok: result.ok,
							changed: result.changed,
							alias: result.alias,
							entity: result.entity,
							conflict: result.conflict,
							warning: result.warning,
							error: result.error,
						}),
					);
				} else if (result.ok) {
					log(`Confirmed ${result.entity?.id ?? target} alias: ${result.alias}`);
					if (result.warning) log(`warning: ${result.warning}`);
				} else {
					error(result.error ?? "confirm failed");
				}
				return result.ok ? 0 : 1;
			}
			case "validate": {
				const path = getOntologyPath(options.agentDir);
				if (!existsSync(path)) {
					const payload = { exists: false, valid: true, errors: [], warnings: [] };
					log(parsed.json ? JSON.stringify(payload) : `No ontology file at ${path}`);
					return 0;
				}
				let raw: unknown;
				try {
					raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
				} catch (cause) {
					const message = cause instanceof Error ? cause.message : String(cause);
					if (parsed.json) {
						log(
							JSON.stringify({
								exists: true,
								valid: false,
								errors: [{ path: "$", message, severity: "error" }],
								warnings: [],
							}),
						);
					} else {
						error(`Invalid JSON: ${message}`);
					}
					return 1;
				}
				const result = validateOntology(raw);
				if (parsed.json) {
					log(JSON.stringify({ exists: true, ...result }));
				} else if (result.valid) {
					log(`Valid ontology: ${path}`);
				} else {
					for (const issue of result.errors) error(`${issue.path}: ${issue.message}`);
				}
				for (const warning of result.warnings) {
					if (!parsed.json) log(`warning: ${warning.path}: ${warning.message}`);
				}
				return result.valid ? 0 : 1;
			}
			case "history": {
				const entries = listOntologyHistory(options.agentDir);
				if (parsed.json) log(JSON.stringify({ entries }));
				else if (entries.length === 0) log("No ontology history.");
				else for (const entry of entries) log(`${entry.file}  revision=${entry.revision}  ${entry.updated_at}`);
				return 0;
			}
			case "rollback": {
				const target = parsed.positional[0];
				const result = await rollbackOntology(options.agentDir, target);
				if (parsed.json) {
					log(
						JSON.stringify({
							restoredFrom: result.restoredFrom,
							revision: result.ontology.revision,
							...entityCounts(result.ontology),
						}),
					);
				} else {
					log(`Rolled back ontology from ${result.restoredFrom} as revision ${result.ontology.revision}`);
				}
				return 0;
			}
			default:
				error(`Unknown command: ${cmd}\n${HELP_HINT}`);
				return 1;
		}
	} catch (cause) {
		if (cause instanceof OntologyBusyError) {
			error(cause.message);
			return 1;
		}
		error(cause instanceof Error ? cause.message : String(cause));
		return 1;
	}
}
