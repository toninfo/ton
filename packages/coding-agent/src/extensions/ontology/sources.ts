/**
 * Candidate extraction for `ton ontology suggest`.
 * Every candidate is only a suggestion; mutation into confirmed aliases requires `confirm`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { getProfileJsonPath } from "../assistant/paths.ts";
import { loadKbConfig } from "../kb/config.ts";
import { loadWechatNames, sessionPeer } from "../kb/wechat/names.ts";
import { createMemoryService } from "../memory/service.ts";
import { cleanAlias, normalizeAlias, uniqueAliases } from "./normalize.ts";
import { loadPeopleAliases, peopleAliasesPath } from "./people-aliases.ts";
import type { EntityType, OntologyCandidate, OntologyEvidence } from "./types.ts";

export const ONTOLOGY_SOURCE_IDS = ["aliases", "profile", "memory", "kb", "wechat"] as const;
export type OntologySourceId = (typeof ONTOLOGY_SOURCE_IDS)[number];

export interface CollectCandidatesOptions {
	sources?: readonly OntologySourceId[];
	limit?: number;
}

const SKIP_ALIASES = new Set([
	"仪器",
	"家长",
	"同事",
	"客户",
	"负责人",
	"对接人",
	"公司",
	"部门",
	"团队",
	"老师",
	"客户支持",
	"实施",
	"测试",
	"运维",
]);

const SERVICE_NAMES = new Set([
	"微信团队",
	"服务通知",
	"文件传输助手",
	"QQ邮箱提醒",
	"微信支付",
	"公众平台安全助手",
	"漂流瓶",
	"语音记事本",
	"QQ离线消息",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addCandidate(bucket: Map<string, OntologyCandidate>, candidate: OntologyCandidate, source: string): void {
	const canonical = cleanAlias(candidate.canonical);
	if (!canonical) return;
	const key = normalizeAlias(canonical);
	const existing = bucket.get(key);
	const aliases = uniqueAliases(candidate.aliases ?? []);
	const evidence = candidate.evidence ?? [];
	if (existing) {
		if (existing.type !== candidate.type) return;
		existing.aliases = uniqueAliases([...(existing.aliases ?? []), ...aliases]);
		const seenEvidence = new Set((existing.evidence ?? []).map((item) => `${item.kind}:${item.ref}`));
		for (const item of evidence) {
			const id = `${item.kind}:${item.ref}`;
			if (!seenEvidence.has(id)) {
				existing.evidence = [...(existing.evidence ?? []), item];
				seenEvidence.add(id);
			}
		}
		return;
	}
	bucket.set(key, {
		canonical,
		type: candidate.type,
		aliases,
		source: candidate.source ?? source,
		evidence,
	});
}

export function extractAliasesCandidates(): OntologyCandidate[] {
	const path = peopleAliasesPath();
	const out: OntologyCandidate[] = [];
	for (const entry of loadPeopleAliases(path)) {
		const canonical = cleanAlias(entry.canonical);
		if (!canonical) continue;
		out.push({
			canonical,
			type: "person",
			aliases: uniqueAliases(entry.aliases),
			source: "people-aliases",
			evidence: [{ kind: "manual", ref: path }],
		});
	}
	return out;
}

function aliasesFromParenthetical(value: string): string[] {
	return uniqueAliases(
		value
			.split(/[，,、;；/]/)
			.map((item) => cleanAlias(item))
			.filter((item) => item.length >= 2 && !SKIP_ALIASES.has(item)),
	);
}

export function extractProfileCandidates(agentDir: string): OntologyCandidate[] {
	const path = getProfileJsonPath(agentDir);
	if (!existsSync(path)) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
	if (!isRecord(parsed) || !isRecord(parsed.sections)) return [];
	const people = parsed.sections.people;
	if (!Array.isArray(people)) return [];
	const out: OntologyCandidate[] = [];
	const namePattern = /([㐀-鿿]{2,4}|[A-Za-z][A-Za-z0-9_.-]{1,24})\s*[（(]([^）)]{1,160})[）)]/gu;
	for (const item of people) {
		if (!isRecord(item) || typeof item.text !== "string") continue;
		const itemId = typeof item.id === "string" ? item.id : "people";
		for (const match of item.text.matchAll(namePattern)) {
			const canonical = cleanAlias(match[1] ?? "");
			if (!canonical || SKIP_ALIASES.has(canonical)) continue;
			const aliases = aliasesFromParenthetical(match[2] ?? "");
			out.push({
				canonical,
				type: "person",
				aliases,
				source: "profile",
				evidence: [{ kind: "profile", ref: `profile:people:${itemId}` }],
			});
		}
	}
	return out;
}

function looksLikeRawWechatId(value: string): boolean {
	return (
		/^(?:wxid_|gh_|群_|[0-9]+$|[0-9]+@(?:chatroom|openim))/i.test(value) ||
		value.includes("@chatroom") ||
		value.includes("@openim") ||
		value.includes("__")
	);
}

export async function extractMemoryCandidates(agentDir: string): Promise<OntologyCandidate[]> {
	let items: Awaited<ReturnType<ReturnType<typeof createMemoryService>["list"]>>;
	try {
		items = await createMemoryService(agentDir).list({ status: "all", limit: 2000 });
	} catch {
		return [];
	}
	const names = loadWechatNames(agentDir);
	const out: OntologyCandidate[] = [];
	for (const item of items) {
		const rawPeer = cleanAlias(item.peer);
		if (!rawPeer) continue;
		const peer = sessionPeer(rawPeer);
		if (!peer || peer.includes("@chatroom") || peer.includes("@openim")) continue;
		const display = names.get(peer) ?? names.get(rawPeer) ?? "";
		const canonical = cleanAlias(display || (looksLikeRawWechatId(peer) ? "" : peer));
		if (!canonical || SERVICE_NAMES.has(canonical) || SKIP_ALIASES.has(canonical)) continue;
		const aliases = uniqueAliases([peer, rawPeer].filter((value) => value && value !== canonical));
		out.push({
			canonical,
			type: "person",
			aliases,
			source: "memory",
			evidence: [{ kind: "memory", ref: `memory:${item.id}` }],
		});
	}
	return out;
}

const KB_SKIP_DIRS = new Set([
	"dm",
	"group",
	"text",
	"images",
	"files",
	"voice",
	"videos",
	"node_modules",
	"uploads",
	"tmp",
	"trash",
	"junk",
	"spam",
]);

export function extractKbCandidates(agentDir: string, limit = 100): OntologyCandidate[] {
	const out: OntologyCandidate[] = [];
	for (const root of loadKbConfig(agentDir).roots) {
		if (root.id === "archive-wechat" || root.type === "wechat") continue;
		if (!existsSync(root.path)) continue;
		let entries: Array<{ name: string; isDirectory(): boolean }>;
		try {
			entries = readdirSync(root.path, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (out.length >= limit) break;
			if (!entry.isDirectory()) continue;
			const rawName = entry.name;
			if (rawName.startsWith(".") || KB_SKIP_DIRS.has(rawName.toLowerCase())) continue;
			const canonical = cleanAlias(rawName);
			if (!canonical) continue;
			out.push({
				canonical,
				type: "project",
				aliases: [],
				source: "kb",
				evidence: [{ kind: "kb", ref: `${root.id}:${rawName}` }],
			});
		}
	}
	return out;
}

export function extractWechatCandidates(agentDir: string, limit = 50): OntologyCandidate[] {
	const names = loadWechatNames(agentDir);
	const out: OntologyCandidate[] = [];
	for (const [key, display] of names) {
		if (out.length >= limit) break;
		if (
			key.startsWith("gh_") ||
			key.includes("@chatroom") ||
			key.includes("@openim") ||
			key.includes("__") ||
			/^\d+$/.test(key) ||
			SERVICE_NAMES.has(display)
		) {
			continue;
		}
		const canonical = cleanAlias(display);
		if (!canonical || canonical.length < 2 || SKIP_ALIASES.has(canonical)) continue;
		out.push({
			canonical,
			type: "person",
			aliases: uniqueAliases([key]),
			source: "wechat",
			evidence: [{ kind: "wechat", ref: `wechat-names:${key}` }],
		});
	}
	return out;
}

/** Enrich existing candidates with display names from the WeChat names cache. */
export function enrichWithWechatAliases(agentDir: string, candidates: OntologyCandidate[]): OntologyCandidate[] {
	const names = loadWechatNames(agentDir);
	if (names.size === 0) return candidates;
	return candidates.map((candidate) => {
		const extra: string[] = [];
		for (const term of [candidate.canonical, ...(candidate.aliases ?? [])]) {
			const display = names.get(term);
			if (display && display !== candidate.canonical) extra.push(display);
		}
		if (extra.length === 0) return candidate;
		const evidence: OntologyEvidence[] = [
			...(candidate.evidence ?? []),
			{ kind: "wechat", ref: "wechat-names.json" },
		];
		return {
			...candidate,
			aliases: uniqueAliases([...(candidate.aliases ?? []), ...extra]),
			evidence,
		};
	});
}

export function loadCandidatesFromFile(filePath: string): OntologyCandidate[] {
	const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.candidates) ? raw.candidates : null;
	if (!list) throw new Error(`unsupported candidate file: ${filePath}`);
	const out: OntologyCandidate[] = [];
	for (const entry of list) {
		if (typeof entry === "string") {
			const canonical = cleanAlias(entry);
			if (canonical) out.push({ canonical, type: "topic", aliases: [], source: "file" });
			continue;
		}
		if (!isRecord(entry)) continue;
		const canonical = cleanAlias(
			typeof entry.name === "string" ? entry.name : typeof entry.canonical === "string" ? entry.canonical : "",
		);
		if (!canonical) continue;
		const type: EntityType =
			entry.type === "person" || entry.type === "project" || entry.type === "org" || entry.type === "topic"
				? entry.type
				: "topic";
		const aliases = uniqueAliases(
			Array.isArray(entry.aliases)
				? entry.aliases.filter((value): value is string => typeof value === "string")
				: [],
		);
		const note = typeof entry.note === "string" ? entry.note : undefined;
		out.push({
			canonical,
			type,
			aliases,
			source: "file",
			evidence: [
				{
					kind: "phase0",
					ref: basename(filePath),
					...(note ? { quote: note } : {}),
				},
			],
		});
	}
	return out;
}

export async function collectOntologyCandidates(
	agentDir: string,
	options: CollectCandidatesOptions = {},
): Promise<OntologyCandidate[]> {
	const sources = options.sources?.length ? options.sources : ONTOLOGY_SOURCE_IDS;
	const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
	const bucket = new Map<string, OntologyCandidate>();
	if (sources.includes("aliases")) {
		for (const candidate of extractAliasesCandidates()) addCandidate(bucket, candidate, "people-aliases");
	}
	if (sources.includes("profile")) {
		for (const candidate of extractProfileCandidates(agentDir)) addCandidate(bucket, candidate, "profile");
	}
	if (sources.includes("memory")) {
		for (const candidate of await extractMemoryCandidates(agentDir)) addCandidate(bucket, candidate, "memory");
	}
	if (sources.includes("kb")) {
		for (const candidate of extractKbCandidates(agentDir)) addCandidate(bucket, candidate, "kb");
	}
	if (sources.includes("wechat")) {
		for (const candidate of extractWechatCandidates(agentDir)) addCandidate(bucket, candidate, "wechat");
	}
	let candidates = [...bucket.values()];
	if (sources.includes("wechat")) candidates = enrichWithWechatAliases(agentDir, candidates);
	return candidates.slice(0, limit);
}
