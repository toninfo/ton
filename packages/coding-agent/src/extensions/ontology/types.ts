/**
 * Phase 1 lightweight ontology (entity/alias index).
 * Local JSON under <agentDir>/ontology/entities.json; only confirmed aliases resolve authoritatively.
 */

export const ONTOLOGY_SCHEMA = 1;

export const ENTITY_TYPES = ["person", "project", "org", "topic"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const RELATION_TYPES = ["works_on", "member_of", "related_to", "owns"] as const;
export type RelationType = (typeof RELATION_TYPES)[number];

export const ALIAS_STATUSES = ["confirmed", "suggested"] as const;
export type AliasStatus = (typeof ALIAS_STATUSES)[number];

export const ENTITY_STATUSES = ["active", "archived"] as const;
export type EntityStatus = (typeof ENTITY_STATUSES)[number];

export interface OntologyAlias {
	text: string;
	status: AliasStatus;
	source: string;
	evidence?: string;
}

export interface OntologyEvidence {
	kind: string;
	ref: string;
	quote?: string;
	observed_at?: string;
}

export interface OntologyEntity {
	id: string;
	type: EntityType;
	canonical: string;
	status: EntityStatus;
	aliases: OntologyAlias[];
	evidence: OntologyEvidence[];
	updated_at: string;
}

export interface OntologyRelation {
	from: string;
	type: RelationType;
	to: string;
	status: AliasStatus;
	confidence: number;
	evidence: OntologyEvidence[];
}

export interface OntologyDocument {
	schema: 1;
	revision: number;
	updated_at: string;
	entities: OntologyEntity[];
	relations: OntologyRelation[];
	conflicts?: OntologyConflict[];
}

export interface OntologyCandidate {
	canonical: string;
	type: EntityType;
	aliases?: string[];
	source?: string;
	evidence?: OntologyEvidence[];
}

export interface OntologyMatch {
	entityId: string;
	canonical: string;
	type: EntityType;
	matchedAlias: string;
	status: AliasStatus;
}

export interface OntologyResolveResult {
	query: string;
	matches: OntologyMatch[];
	ambiguous: boolean;
	suggestions: OntologyMatch[];
}

export interface OntologyConflict {
	kind: "canonical" | "alias" | "confirm";
	value: string;
	existingEntityId: string;
	incoming?: string;
	message: string;
	at?: string;
}

export interface OntologyValidationIssue {
	path: string;
	message: string;
	severity: "error" | "warning";
}

export interface OntologyValidationResult {
	valid: boolean;
	errors: OntologyValidationIssue[];
	warnings: OntologyValidationIssue[];
}

export function isEntityType(value: unknown): value is EntityType {
	return typeof value === "string" && (ENTITY_TYPES as readonly string[]).includes(value);
}

export function isRelationType(value: unknown): value is RelationType {
	return typeof value === "string" && (RELATION_TYPES as readonly string[]).includes(value);
}

export function isAliasStatus(value: unknown): value is AliasStatus {
	return value === "confirmed" || value === "suggested";
}

export function isEntityStatus(value: unknown): value is EntityStatus {
	return typeof value === "string" && (ENTITY_STATUSES as readonly string[]).includes(value);
}
