import { normalizeAlias } from "./normalize.ts";
import type { OntologyDocument, OntologyEntity, OntologyMatch, OntologyResolveResult } from "./types.ts";

export interface ConfirmedEntityHit {
	entityId: string;
	canonical: string;
	type: OntologyEntity["type"];
	matchedAlias: string;
}

function toMatch(match: ConfirmedEntityHit, status: "confirmed" | "suggested"): OntologyMatch {
	return {
		entityId: match.entityId,
		canonical: match.canonical,
		type: match.type,
		matchedAlias: match.matchedAlias,
		status,
	};
}

/**
 * Exact match against confirmed canonical/alias entries only.
 * Suggested entries are returned separately and never become authoritative matches.
 */
export function resolveOntologyQuery(ontology: OntologyDocument, query: string): OntologyResolveResult {
	const needle = normalizeAlias(query);
	if (!needle) return { query, matches: [], ambiguous: false, suggestions: [] };
	const confirmed = new Map<string, OntologyMatch>();
	const suggested = new Map<string, OntologyMatch>();
	for (const entity of ontology.entities) {
		if (entity.status !== "active") continue;
		for (const alias of entity.aliases) {
			if (normalizeAlias(alias.text) !== needle) continue;
			const hit: ConfirmedEntityHit = {
				entityId: entity.id,
				canonical: entity.canonical,
				type: entity.type,
				matchedAlias: alias.text,
			};
			if (alias.status === "confirmed") {
				if (!confirmed.has(entity.id)) confirmed.set(entity.id, toMatch(hit, "confirmed"));
			} else if (!suggested.has(entity.id)) {
				suggested.set(entity.id, toMatch(hit, "suggested"));
			}
		}
	}
	const matches = [...confirmed.values()];
	const suggestions = [...suggested.values()].filter((item) => !confirmed.has(item.entityId));
	return {
		query,
		matches,
		ambiguous: matches.length > 1,
		suggestions,
	};
}

function containsAlias(haystack: string, needle: string): boolean {
	if (/^[a-z0-9_]+$/.test(needle)) {
		const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`).test(haystack);
	}
	return haystack.includes(needle);
}

/** Local, deterministic match used only for the optional auto-context integration. */
export function findConfirmedEntitiesInText(ontology: OntologyDocument, text: string, limit = 3): ConfirmedEntityHit[] {
	const haystack = normalizeAlias(text);
	if (!haystack) return [];
	const hits: Array<ConfirmedEntityHit & { length: number }> = [];
	for (const entity of ontology.entities) {
		if (entity.status !== "active") continue;
		let best: { text: string; length: number } | undefined;
		for (const alias of entity.aliases) {
			if (alias.status !== "confirmed") continue;
			const needle = normalizeAlias(alias.text);
			if (needle.length < 2 || !containsAlias(haystack, needle)) continue;
			if (!best || needle.length > best.length) best = { text: alias.text, length: needle.length };
		}
		if (best) {
			hits.push({
				entityId: entity.id,
				canonical: entity.canonical,
				type: entity.type,
				matchedAlias: best.text,
				length: best.length,
			});
		}
	}
	hits.sort((a, b) => b.length - a.length || a.canonical.localeCompare(b.canonical, "zh-CN"));
	return hits.slice(0, Math.max(0, limit)).map(({ length: _length, ...hit }) => hit);
}

export function isOntologyAutoContextEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = (env.TON_ONTOLOGY_AUTO_CONTEXT ?? "").trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes";
}
