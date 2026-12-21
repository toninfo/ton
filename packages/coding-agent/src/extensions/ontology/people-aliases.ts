/** Shared reader for the hand-maintained colleague alias file (also backs resolve_colleague). */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { expandTildePath } from "../../config.ts";

export interface PeopleAliasEntry {
	canonical: string;
	aliases: string[];
}

export function peopleAliasesPath(): string {
	const env = process.env.TON_PEOPLE_ALIASES;
	if (env?.trim()) return resolve(expandTildePath(env.trim()));
	return join(process.env.HOME?.trim() || homedir(), ".ton", "agent", "people-aliases.yaml");
}

export function loadPeopleAliases(path = peopleAliasesPath()): PeopleAliasEntry[] {
	if (!existsSync(path)) return [];
	try {
		const parsed = parseYaml(readFileSync(path, "utf8")) as unknown;
		const out: PeopleAliasEntry[] = [];
		if (Array.isArray(parsed)) {
			for (const entry of parsed) {
				if (!entry || typeof entry !== "object") continue;
				const record = entry as Record<string, unknown>;
				const canonical =
					typeof record.name === "string"
						? record.name
						: typeof record.canonical === "string"
							? record.canonical
							: "";
				if (!canonical) continue;
				const aliases = Array.isArray(record.aliases)
					? record.aliases.filter((value): value is string => typeof value === "string")
					: [];
				const preferred = typeof record.preferred === "string" ? [record.preferred] : [];
				out.push({ canonical, aliases: [...aliases, ...preferred] });
			}
			return out;
		}
		if (parsed && typeof parsed === "object") {
			for (const [canonical, value] of Object.entries(parsed as Record<string, unknown>)) {
				if (Array.isArray(value)) {
					out.push({
						canonical,
						aliases: value.filter((item): item is string => typeof item === "string"),
					});
				}
			}
		}
		return out;
	} catch {
		return [];
	}
}
