import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../assistant/fs-atomic.ts";
import { acquireNamedLock } from "../assistant/locks.ts";
import { cleanAlias, normalizeAlias } from "./normalize.ts";
import { getOntologyDir, getOntologyHistoryDir, getOntologyPath } from "./paths.ts";
import {
	type AliasStatus,
	ENTITY_STATUSES,
	ENTITY_TYPES,
	type EntityType,
	isAliasStatus,
	isEntityStatus,
	isEntityType,
	isRelationType,
	ONTOLOGY_SCHEMA,
	type OntologyAlias,
	type OntologyConflict,
	type OntologyDocument,
	type OntologyEntity,
	type OntologyEvidence,
	type OntologyRelation,
	type OntologyValidationIssue,
	type OntologyValidationResult,
	RELATION_TYPES,
} from "./types.ts";

export const ONTOLOGY_LOCK_NAME = "ontology";
export const ONTOLOGY_HISTORY_LIMIT = 20;
const LOCK_MAX_AGE_MS = 5 * 60_000;
const LOCK_WAIT_MS = 2_000;

export interface OntologyLoadResult {
	exists: boolean;
	ontology?: OntologyDocument;
	error?: string;
}

export interface UpdateOntologyOptions {
	now?: Date;
	waitMs?: number;
	maxAgeMs?: number;
}

export interface UpdateOntologyResult {
	ontology: OntologyDocument;
	changed: boolean;
	snapshot?: string;
}

export interface OntologyHistoryEntry {
	file: string;
	path: string;
	revision: number;
	updated_at: string;
}

export interface RollbackOntologyResult {
	ontology: OntologyDocument;
	restoredFrom: string;
	snapshot?: string;
}

export class OntologyBusyError extends Error {
	constructor(message = "ontology update is busy") {
		super(message);
		this.name = "OntologyBusyError";
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function emptyOntology(now = new Date()): OntologyDocument {
	return {
		schema: ONTOLOGY_SCHEMA,
		revision: 0,
		updated_at: now.toISOString(),
		entities: [],
		relations: [],
	};
}

export function makeEntityId(type: EntityType, canonical: string, existingIds?: ReadonlySet<string>): string {
	const digest = createHash("sha1").update(normalizeAlias(canonical)).digest("hex").slice(0, 12);
	const base = `ent_${type}_${digest}`;
	if (!existingIds || !existingIds.has(base)) return base;
	for (let index = 2; index < 1000; index += 1) {
		const candidate = `${base}_${index}`;
		if (!existingIds.has(candidate)) return candidate;
	}
	return `${base}_${Date.now()}`;
}

function coerceEvidence(raw: unknown): OntologyEvidence[] {
	if (!Array.isArray(raw)) return [];
	const out: OntologyEvidence[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		if (typeof entry.kind !== "string" || typeof entry.ref !== "string") continue;
		const evidence: OntologyEvidence = { kind: entry.kind, ref: entry.ref };
		if (typeof entry.quote === "string") evidence.quote = entry.quote;
		if (typeof entry.observed_at === "string") evidence.observed_at = entry.observed_at;
		out.push(evidence);
	}
	return out;
}

function coerceAlias(raw: unknown): OntologyAlias | undefined {
	if (!isRecord(raw) || typeof raw.text !== "string") return undefined;
	const text = cleanAlias(raw.text);
	if (!text) return undefined;
	const alias: OntologyAlias = {
		text,
		status: isAliasStatus(raw.status) ? raw.status : "suggested",
		source: typeof raw.source === "string" ? raw.source : "manual",
	};
	if (typeof raw.evidence === "string") alias.evidence = raw.evidence;
	return alias;
}

function coerceEntity(raw: unknown): OntologyEntity | undefined {
	if (!isRecord(raw)) return undefined;
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	const type = isEntityType(raw.type) ? raw.type : undefined;
	const canonical = typeof raw.canonical === "string" ? cleanAlias(raw.canonical) : "";
	if (!id || !type || !canonical) return undefined;
	const aliases = Array.isArray(raw.aliases)
		? raw.aliases.map(coerceAlias).filter((alias): alias is OntologyAlias => alias !== undefined)
		: [];
	return {
		id,
		type,
		canonical,
		status: isEntityStatus(raw.status) ? raw.status : "active",
		aliases,
		evidence: coerceEvidence(raw.evidence),
		updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
	};
}

function coerceRelation(raw: unknown): OntologyRelation | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.from !== "string" || typeof raw.to !== "string" || !isRelationType(raw.type)) return undefined;
	return {
		from: raw.from,
		type: raw.type,
		to: raw.to,
		status: isAliasStatus(raw.status) ? raw.status : "suggested",
		confidence:
			typeof raw.confidence === "number" && Number.isFinite(raw.confidence)
				? Math.max(0, Math.min(1, raw.confidence))
				: 0.5,
		evidence: coerceEvidence(raw.evidence),
	};
}

function coerceConflict(raw: unknown): OntologyConflict | undefined {
	if (!isRecord(raw)) return undefined;
	if (raw.kind !== "canonical" && raw.kind !== "alias" && raw.kind !== "confirm") return undefined;
	if (typeof raw.value !== "string" || typeof raw.existingEntityId !== "string" || typeof raw.message !== "string") {
		return undefined;
	}
	const conflict: OntologyConflict = {
		kind: raw.kind,
		value: raw.value,
		existingEntityId: raw.existingEntityId,
		message: raw.message,
	};
	if (typeof raw.incoming === "string") conflict.incoming = raw.incoming;
	if (typeof raw.at === "string") conflict.at = raw.at;
	return conflict;
}

function coerceOntologyDocument(raw: unknown): OntologyDocument | undefined {
	if (!isRecord(raw) || raw.schema !== ONTOLOGY_SCHEMA || !Array.isArray(raw.entities)) return undefined;
	const entities = raw.entities.map(coerceEntity).filter((entity): entity is OntologyEntity => entity !== undefined);
	const relations = Array.isArray(raw.relations)
		? raw.relations.map(coerceRelation).filter((relation): relation is OntologyRelation => relation !== undefined)
		: [];
	const conflicts = Array.isArray(raw.conflicts)
		? raw.conflicts.map(coerceConflict).filter((conflict): conflict is OntologyConflict => conflict !== undefined)
		: [];
	return {
		schema: ONTOLOGY_SCHEMA,
		revision:
			typeof raw.revision === "number" && Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
		updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
		entities,
		relations,
		...(conflicts.length > 0 ? { conflicts } : {}),
	};
}

export function loadOntology(agentDir: string): OntologyLoadResult {
	const path = getOntologyPath(agentDir);
	if (!existsSync(path)) return { exists: false };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const ontology = coerceOntologyDocument(raw);
		if (!ontology) return { exists: true, error: "ontology file has unsupported schema or shape" };
		return { exists: true, ontology };
	} catch (error) {
		return { exists: true, error: error instanceof Error ? error.message : String(error) };
	}
}

function pushIssue(out: OntologyValidationIssue[], severity: "error" | "warning", path: string, message: string): void {
	out.push({ path, message, severity });
}

export function validateOntology(raw: unknown): OntologyValidationResult {
	const errors: OntologyValidationIssue[] = [];
	const warnings: OntologyValidationIssue[] = [];
	const add = (path: string, message: string, severity: "error" | "warning" = "error") => {
		pushIssue(severity === "error" ? errors : warnings, severity, path, message);
	};
	if (!isRecord(raw)) {
		add("$", "ontology must be a JSON object");
		return { valid: false, errors, warnings };
	}
	if (raw.schema !== ONTOLOGY_SCHEMA) add("schema", `expected schema ${ONTOLOGY_SCHEMA}`);
	if (typeof raw.revision !== "number" || !Number.isInteger(raw.revision) || raw.revision < 0) {
		add("revision", "expected a non-negative integer");
	}
	if (typeof raw.updated_at !== "string" || !raw.updated_at.trim()) add("updated_at", "expected a timestamp string");
	if (!Array.isArray(raw.entities)) add("entities", "expected an array");
	if (!Array.isArray(raw.relations)) add("relations", "expected an array");
	if (raw.conflicts !== undefined && !Array.isArray(raw.conflicts)) add("conflicts", "expected an array");

	const entities = Array.isArray(raw.entities) ? raw.entities : [];
	const relations = Array.isArray(raw.relations) ? raw.relations : [];
	const ids = new Set<string>();
	const canonicalOwners = new Map<string, string>();
	const aliasOwners = new Map<string, Array<{ entityId: string; status: AliasStatus; path: string }>>();

	for (let index = 0; index < entities.length; index += 1) {
		const entry = entities[index];
		const path = `entities[${index}]`;
		if (!isRecord(entry)) {
			add(path, "expected an object");
			continue;
		}
		const id = typeof entry.id === "string" ? entry.id.trim() : "";
		if (!id) add(`${path}.id`, "required non-empty string");
		else if (ids.has(id)) add(`${path}.id`, `duplicate entity id: ${id}`);
		else ids.add(id);
		if (!isEntityType(entry.type)) add(`${path}.type`, `expected one of ${ENTITY_TYPES.join(", ")}`);
		const canonical = typeof entry.canonical === "string" ? cleanAlias(entry.canonical) : "";
		if (!canonical) add(`${path}.canonical`, "required non-empty string");
		else if (id) {
			const key = normalizeAlias(canonical);
			const owner = canonicalOwners.get(key);
			if (owner && owner !== id) add(`${path}.canonical`, `canonical name conflicts with ${owner}: ${canonical}`);
			else canonicalOwners.set(key, id);
		}
		if (!isEntityStatus(entry.status)) add(`${path}.status`, `expected one of ${ENTITY_STATUSES.join(", ")}`);
		if (!Array.isArray(entry.aliases)) add(`${path}.aliases`, "expected an array");
		if (!Array.isArray(entry.evidence))
			warnings.push({ path: `${path}.evidence`, message: "expected an array", severity: "warning" });
		if (typeof entry.updated_at !== "string")
			warnings.push({ path: `${path}.updated_at`, message: "expected a timestamp string", severity: "warning" });

		const aliases = Array.isArray(entry.aliases) ? entry.aliases : [];
		for (let aliasIndex = 0; aliasIndex < aliases.length; aliasIndex += 1) {
			const aliasRaw = aliases[aliasIndex];
			const aliasPath = `${path}.aliases[${aliasIndex}]`;
			if (!isRecord(aliasRaw)) {
				add(aliasPath, "expected an object");
				continue;
			}
			const text = typeof aliasRaw.text === "string" ? cleanAlias(aliasRaw.text) : "";
			if (!text) add(`${aliasPath}.text`, "required non-empty string");
			if (!isAliasStatus(aliasRaw.status)) add(`${aliasPath}.status`, "expected confirmed or suggested");
			if (typeof aliasRaw.source !== "string") add(`${aliasPath}.source`, "expected a string");
			if (!text || !id) continue;
			const norm = normalizeAlias(text);
			const owner = canonicalOwners.get(norm);
			if (owner && owner !== id) {
				add(aliasPath, `alias conflicts with canonical name of ${owner}: ${text}`, "warning");
			}
			const list = aliasOwners.get(norm) ?? [];
			list.push({
				entityId: id,
				status: isAliasStatus(aliasRaw.status) ? aliasRaw.status : "suggested",
				path: aliasPath,
			});
			aliasOwners.set(norm, list);
		}
	}

	for (const [alias, owners] of aliasOwners) {
		const byEntity = new Map<string, { status: AliasStatus; path: string }>();
		for (const owner of owners) {
			if (!byEntity.has(owner.entityId)) byEntity.set(owner.entityId, { status: owner.status, path: owner.path });
			else if (owner.status === "confirmed") {
				byEntity.set(owner.entityId, { status: "confirmed", path: owner.path });
			}
		}
		const unique = [...byEntity.entries()];
		const confirmed = unique.filter(([, info]) => info.status === "confirmed");
		if (confirmed.length > 1) {
			const idsText = confirmed.map(([entityId]) => entityId).join(", ");
			add(confirmed[1]![1].path, `confirmed alias "${alias}" is shared by multiple entities: ${idsText}`);
		} else if (unique.length > 1) {
			add(
				unique[1]![1].path,
				`alias "${alias}" appears on multiple entities (suggested/confirmed): ${unique.map(([id]) => id).join(", ")}`,
				"warning",
			);
		}
	}

	for (let index = 0; index < relations.length; index += 1) {
		const relation = relations[index];
		const path = `relations[${index}]`;
		if (!isRecord(relation)) {
			add(path, "expected an object");
			continue;
		}
		if (typeof relation.from !== "string" || !ids.has(relation.from))
			add(`${path}.from`, "expected an existing entity id");
		if (typeof relation.to !== "string" || !ids.has(relation.to)) add(`${path}.to`, "expected an existing entity id");
		if (!isRelationType(relation.type)) add(`${path}.type`, `expected one of ${RELATION_TYPES.join(", ")}`);
		if (!isAliasStatus(relation.status)) add(`${path}.status`, "expected confirmed or suggested");
		if (typeof relation.confidence !== "number" || relation.confidence < 0 || relation.confidence > 1) {
			add(`${path}.confidence`, "expected a number between 0 and 1");
		}
	}

	return { valid: errors.length === 0, errors, warnings };
}

function timestampSlug(date: Date): string {
	return date.toISOString().replace(/[-:.]/g, "");
}

function snapshotOntology(agentDir: string, document: OntologyDocument): string | undefined {
	if (!document.revision) return undefined;
	const dir = getOntologyHistoryDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	let file = `${timestampSlug(new Date())}-r${document.revision}.json`;
	let suffix = 2;
	while (existsSync(join(dir, file))) {
		file = `${timestampSlug(new Date())}-r${document.revision}-${suffix}.json`;
		suffix += 1;
	}
	atomicWriteFile(join(dir, file), `${JSON.stringify(document, null, 2)}\n`, 0o600);
	pruneOntologyHistory(agentDir, ONTOLOGY_HISTORY_LIMIT);
	return file;
}

function pruneOntologyHistory(agentDir: string, keep: number): void {
	const dir = getOntologyHistoryDir(agentDir);
	let files: string[] = [];
	try {
		files = readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.sort();
	} catch {
		return;
	}
	for (const name of files.slice(0, Math.max(0, files.length - keep))) {
		try {
			unlinkSync(join(dir, name));
		} catch {
			// Best effort.
		}
	}
}

export function listOntologyHistory(agentDir: string, limit = 50): OntologyHistoryEntry[] {
	const dir = getOntologyHistoryDir(agentDir);
	if (!existsSync(dir)) return [];
	let files: string[] = [];
	try {
		files = readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.sort()
			.reverse();
	} catch {
		return [];
	}
	const out: OntologyHistoryEntry[] = [];
	for (const file of files) {
		if (out.length >= limit) break;
		const path = join(dir, file);
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
			if (!isRecord(raw)) continue;
			out.push({
				file,
				path,
				revision: typeof raw.revision === "number" ? raw.revision : 0,
				updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
			});
		} catch {
			// Skip unreadable snapshots.
		}
	}
	return out;
}

export async function updateOntology(
	agentDir: string,
	mutate: (draft: OntologyDocument) => boolean | undefined,
	options: UpdateOntologyOptions = {},
): Promise<UpdateOntologyResult> {
	const lock = await acquireNamedLock(
		agentDir,
		ONTOLOGY_LOCK_NAME,
		{ owner: "ontology" },
		options.waitMs ?? LOCK_WAIT_MS,
		options.maxAgeMs ?? LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new OntologyBusyError();
	try {
		const loaded = loadOntology(agentDir);
		if (loaded.exists && loaded.error) throw new Error(loaded.error);
		const current = loaded.ontology ?? emptyOntology(options.now ?? new Date());
		const draft = structuredClone(current);
		const mutateResult = mutate(draft);
		if (mutateResult === false) return { ontology: current, changed: false };
		const now = options.now ?? new Date();
		draft.schema = ONTOLOGY_SCHEMA;
		draft.revision = current.revision + 1;
		draft.updated_at = now.toISOString();
		const validation = validateOntology(draft);
		if (!validation.valid) {
			throw new Error(
				`ontology validation failed: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
			);
		}
		const snapshot = loaded.exists ? snapshotOntology(agentDir, current) : undefined;
		mkdirSync(getOntologyDir(agentDir), { recursive: true, mode: 0o700 });
		atomicWriteFile(getOntologyPath(agentDir), `${JSON.stringify(draft, null, 2)}\n`, 0o600);
		return { ontology: draft, changed: true, snapshot };
	} finally {
		lock.release();
	}
}

export async function rollbackOntology(
	agentDir: string,
	target?: string,
	options: UpdateOntologyOptions = {},
): Promise<RollbackOntologyResult> {
	const lock = await acquireNamedLock(
		agentDir,
		ONTOLOGY_LOCK_NAME,
		{ owner: "ontology-rollback" },
		options.waitMs ?? LOCK_WAIT_MS,
		options.maxAgeMs ?? LOCK_MAX_AGE_MS,
	);
	if (!lock) throw new OntologyBusyError("ontology rollback is busy");
	try {
		const history = listOntologyHistory(agentDir, 500);
		if (history.length === 0) throw new Error("no ontology history snapshots");
		let entry: OntologyHistoryEntry | undefined;
		if (!target?.trim()) {
			entry = history[0];
		} else {
			const needle = target.trim();
			entry = history.find(
				(item) =>
					item.file === needle ||
					item.file.startsWith(needle) ||
					`r${item.revision}` === needle ||
					String(item.revision) === needle,
			);
		}
		if (!entry) throw new Error(`ontology history snapshot not found: ${target}`);
		const raw = JSON.parse(readFileSync(entry.path, "utf8")) as unknown;
		const restored = coerceOntologyDocument(raw);
		if (!restored) throw new Error(`invalid ontology snapshot: ${entry.file}`);
		const current = loadOntology(agentDir);
		if (current.exists && current.error) throw new Error(current.error);
		const now = options.now ?? new Date();
		restored.revision = (current.ontology?.revision ?? 0) + 1;
		restored.updated_at = now.toISOString();
		const validation = validateOntology(restored);
		if (!validation.valid) {
			throw new Error(
				`ontology snapshot validation failed: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
			);
		}
		const snapshot = current.ontology ? snapshotOntology(agentDir, current.ontology) : undefined;
		mkdirSync(getOntologyDir(agentDir), { recursive: true, mode: 0o700 });
		atomicWriteFile(getOntologyPath(agentDir), `${JSON.stringify(restored, null, 2)}\n`, 0o600);
		return { ontology: restored, restoredFrom: entry.file, snapshot };
	} finally {
		lock.release();
	}
}
