import { cleanAlias, normalizeAlias, uniqueAliases } from "./normalize.ts";
import { makeEntityId, OntologyBusyError, updateOntology } from "./store.ts";
import type { AliasStatus, OntologyCandidate, OntologyConflict, OntologyDocument, OntologyEntity } from "./types.ts";

export interface SuggestOntologyOptions {
	now?: Date;
	waitMs?: number;
}

export interface SuggestOntologyResult {
	changed: boolean;
	ontology: OntologyDocument;
	addedEntities: number;
	addedAliases: number;
	conflicts: OntologyConflict[];
	snapshot?: string;
}

export interface ConfirmOntologyOptions {
	alias?: string;
	now?: Date;
	waitMs?: number;
}

export interface ConfirmOntologyResult {
	ok: boolean;
	changed: boolean;
	ontology?: OntologyDocument;
	entity?: OntologyEntity;
	alias?: string;
	conflict?: OntologyConflict;
	warning?: string;
	error?: string;
}

function aliasOwners(document: OntologyDocument): Map<string, Array<{ entityId: string; status: AliasStatus }>> {
	const owners = new Map<string, Array<{ entityId: string; status: AliasStatus }>>();
	for (const entity of document.entities) {
		const canonicalKey = normalizeAlias(entity.canonical);
		if (canonicalKey) {
			const list = owners.get(canonicalKey) ?? [];
			if (!list.some((item) => item.entityId === entity.id)) list.push({ entityId: entity.id, status: "confirmed" });
			owners.set(canonicalKey, list);
		}
		for (const alias of entity.aliases) {
			const key = normalizeAlias(alias.text);
			if (!key) continue;
			const list = owners.get(key) ?? [];
			const existing = list.find((item) => item.entityId === entity.id);
			if (existing) {
				if (alias.status === "confirmed") existing.status = "confirmed";
			} else {
				list.push({ entityId: entity.id, status: alias.status });
			}
			owners.set(key, list);
		}
	}
	return owners;
}

function conflictKey(conflict: OntologyConflict): string {
	return `${conflict.kind}:${conflict.value}:${conflict.existingEntityId}:${conflict.incoming ?? ""}`;
}

function addConflict(
	draft: OntologyDocument,
	conflicts: OntologyConflict[],
	seen: Set<string>,
	conflict: OntologyConflict,
	nowIso: string,
): boolean {
	const key = conflictKey(conflict);
	if (seen.has(key)) return false;
	seen.add(key);
	conflicts.push(conflict);
	const existing = draft.conflicts ?? [];
	if (existing.some((entry) => conflictKey(entry) === key)) return false;
	draft.conflicts = [...existing, { ...conflict, at: nowIso }];
	return true;
}

export async function suggestOntology(
	agentDir: string,
	candidates: readonly OntologyCandidate[],
	options: SuggestOntologyOptions = {},
): Promise<SuggestOntologyResult> {
	const conflicts: OntologyConflict[] = [];
	const conflictKeys = new Set<string>();
	let addedEntities = 0;
	let addedAliases = 0;
	const now = options.now ?? new Date();
	const nowIso = now.toISOString();
	const result = await updateOntology(
		agentDir,
		(draft) => {
			let changed = false;
			const existingIds = new Set(draft.entities.map((entity) => entity.id));
			const canonicalMap = new Map<string, OntologyEntity>();
			for (const entity of draft.entities) {
				const key = normalizeAlias(entity.canonical);
				if (key) canonicalMap.set(key, entity);
			}
			const owners = aliasOwners(draft);

			for (const candidate of candidates) {
				const canonical = cleanAlias(candidate.canonical);
				const canonicalKey = normalizeAlias(canonical);
				if (!canonical || !canonicalKey) continue;
				let entity = canonicalMap.get(canonicalKey);
				const source = candidate.source?.trim() || "manual";
				if (entity && entity.type !== candidate.type) {
					if (
						addConflict(
							draft,
							conflicts,
							conflictKeys,
							{
								kind: "canonical",
								value: canonical,
								existingEntityId: entity.id,
								incoming: candidate.type,
								message: `canonical "${canonical}" is already used by ${entity.id} as ${entity.type}`,
							},
							nowIso,
						)
					) {
						changed = true;
					}
					continue;
				}
				if (!entity) {
					const canonicalOwner = (owners.get(canonicalKey) ?? [])[0];
					if (canonicalOwner) {
						if (
							addConflict(
								draft,
								conflicts,
								conflictKeys,
								{
									kind: "canonical",
									value: canonical,
									existingEntityId: canonicalOwner.entityId,
									incoming: candidate.type,
									message: `canonical "${canonical}" conflicts with alias on ${canonicalOwner.entityId}`,
								},
								nowIso,
							)
						) {
							changed = true;
						}
						continue;
					}
				}
				let touched = false;
				if (!entity) {
					const id = makeEntityId(candidate.type, canonical, existingIds);
					entity = {
						id,
						type: candidate.type,
						canonical,
						status: "active",
						aliases: [],
						evidence: [],
						updated_at: nowIso,
					};
					draft.entities.push(entity);
					existingIds.add(id);
					canonicalMap.set(canonicalKey, entity);
					addedEntities += 1;
					touched = true;
					changed = true;
				}

				const evidenceSeen = new Set(entity.evidence.map((item) => `${item.kind}:${item.ref}:${item.quote ?? ""}`));
				for (const evidence of candidate.evidence ?? []) {
					const key = `${evidence.kind}:${evidence.ref}:${evidence.quote ?? ""}`;
					if (evidenceSeen.has(key)) continue;
					evidenceSeen.add(key);
					entity.evidence.push(evidence);
					touched = true;
					changed = true;
				}

				for (const aliasText of uniqueAliases([entity.canonical, ...(candidate.aliases ?? [])])) {
					const aliasKey = normalizeAlias(aliasText);
					if (!aliasKey) continue;
					const list = owners.get(aliasKey) ?? [];
					const other = list.find((item) => item.entityId !== entity!.id);
					if (other) {
						if (
							addConflict(
								draft,
								conflicts,
								conflictKeys,
								{
									kind: "alias",
									value: aliasText,
									existingEntityId: other.entityId,
									incoming: entity.canonical,
									message: `alias "${aliasText}" already belongs to ${other.entityId}`,
								},
								nowIso,
							)
						) {
							changed = true;
						}
						continue;
					}
					if (entity.aliases.some((alias) => normalizeAlias(alias.text) === aliasKey)) continue;
					entity.aliases.push({ text: aliasText, status: "suggested", source });
					owners.set(aliasKey, [...list, { entityId: entity.id, status: "suggested" }]);
					addedAliases += 1;
					touched = true;
					changed = true;
				}
				if (touched) entity.updated_at = nowIso;
			}
			return changed;
		},
		{ now, waitMs: options.waitMs },
	);
	return {
		changed: result.changed,
		ontology: result.ontology,
		addedEntities,
		addedAliases,
		conflicts,
		snapshot: result.snapshot,
	};
}

export async function confirmOntology(
	agentDir: string,
	target: string,
	options: ConfirmOntologyOptions = {},
): Promise<ConfirmOntologyResult> {
	const now = options.now ?? new Date();
	const nowIso = now.toISOString();
	let outcome: ConfirmOntologyResult | undefined;
	try {
		const result = await updateOntology(
			agentDir,
			(draft) => {
				const rawTarget = target.trim();
				const normTarget = normalizeAlias(rawTarget);
				const matches = draft.entities.filter(
					(entity) =>
						entity.id === rawTarget ||
						normalizeAlias(entity.canonical) === normTarget ||
						entity.aliases.some((alias) => normalizeAlias(alias.text) === normTarget),
				);
				const unique = [...new Map(matches.map((entity) => [entity.id, entity])).values()];
				if (unique.length === 0) {
					outcome = { ok: false, changed: false, error: `entity or alias not found: ${target}` };
					return false;
				}
				if (unique.length > 1) {
					outcome = {
						ok: false,
						changed: false,
						error: `ambiguous target "${target}": ${unique.map((entity) => entity.id).join(", ")}`,
					};
					return false;
				}
				const entity = unique[0]!;
				const requestedAlias = options.alias?.trim() ? cleanAlias(options.alias) : "";
				let aliasText = requestedAlias;
				if (!aliasText) {
					const matched = entity.aliases.find((alias) => normalizeAlias(alias.text) === normTarget);
					aliasText = matched?.text || entity.canonical;
				}
				const aliasKey = normalizeAlias(aliasText);
				if (!aliasKey) {
					outcome = { ok: false, changed: false, error: "alias must be non-empty" };
					return false;
				}
				const conflictEntity = draft.entities.find(
					(other) =>
						other.id !== entity.id &&
						(normalizeAlias(other.canonical) === aliasKey ||
							other.aliases.some(
								(alias) => normalizeAlias(alias.text) === aliasKey && alias.status === "confirmed",
							)),
				);
				if (conflictEntity) {
					const conflict: OntologyConflict = {
						kind: "confirm",
						value: aliasText,
						existingEntityId: conflictEntity.id,
						incoming: entity.id,
						message: `alias "${aliasText}" is already confirmed for ${conflictEntity.id}`,
					};
					outcome = { ok: false, changed: false, conflict, error: conflict.message };
					return false;
				}
				const duplicateSuggested = draft.entities.find(
					(other) =>
						other.id !== entity.id && other.aliases.some((alias) => normalizeAlias(alias.text) === aliasKey),
				);
				let alias = entity.aliases.find((entry) => normalizeAlias(entry.text) === aliasKey);
				if (!alias) {
					if (normalizeAlias(entity.canonical) !== aliasKey && !requestedAlias) {
						outcome = {
							ok: false,
							changed: false,
							error: `alias "${aliasText}" is not suggested on ${entity.id}`,
						};
						return false;
					}
					alias = { text: aliasText, status: "suggested", source: "manual" };
					entity.aliases.push(alias);
				}
				if (alias.status === "confirmed") {
					outcome = {
						ok: true,
						changed: false,
						entity: structuredClone(entity),
						alias: alias.text,
						...(duplicateSuggested
							? { warning: `alias also exists as suggested on ${duplicateSuggested.id}` }
							: {}),
					};
					return false;
				}
				alias.status = "confirmed";
				alias.evidence = alias.evidence || "manual confirm";
				entity.updated_at = nowIso;
				outcome = {
					ok: true,
					changed: true,
					entity: structuredClone(entity),
					alias: alias.text,
					...(duplicateSuggested ? { warning: `alias also exists as suggested on ${duplicateSuggested.id}` } : {}),
				};
				return true;
			},
			{ now, waitMs: options.waitMs },
		);
		if (!outcome) return { ok: false, changed: false, error: "confirm did not complete" };
		if (outcome.ok) {
			const entity = outcome.entity
				? result.ontology.entities.find((item) => item.id === outcome!.entity!.id)
				: undefined;
			return {
				...outcome,
				changed: result.changed,
				ontology: result.ontology,
				...(entity ? { entity } : {}),
			};
		}
		return { ...outcome, ontology: result.ontology };
	} catch (error) {
		if (error instanceof OntologyBusyError) return { ok: false, changed: false, error: error.message };
		throw error;
	}
}
