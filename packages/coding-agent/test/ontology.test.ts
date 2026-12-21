import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatAutoContext, gatherAutoContext } from "../src/extensions/assistant/auto-context.ts";
import { acquireNamedLock } from "../src/extensions/assistant/locks.ts";
import { createMcpTools } from "../src/extensions/mcp-server/tools.ts";
import { createMemoryService } from "../src/extensions/memory/service.ts";
import { runOntologyCommand } from "../src/extensions/ontology/cli.ts";
import { confirmOntology, suggestOntology } from "../src/extensions/ontology/operations.ts";
import { getOntologyDir, getOntologyHistoryDir, getOntologyPath } from "../src/extensions/ontology/paths.ts";
import { resolveOntologyQuery } from "../src/extensions/ontology/resolve.ts";
import { collectOntologyCandidates } from "../src/extensions/ontology/sources.ts";
import {
	listOntologyHistory,
	loadOntology,
	OntologyBusyError,
	rollbackOntology,
	validateOntology,
} from "../src/extensions/ontology/store.ts";
import type { OntologyDocument } from "../src/extensions/ontology/types.ts";

const dirs: string[] = [];
const oldEnv = {
	TON_PEOPLE_ALIASES: process.env.TON_PEOPLE_ALIASES,
	TON_ONTOLOGY_AUTO_CONTEXT: process.env.TON_ONTOLOGY_AUTO_CONTEXT,
};

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (oldEnv.TON_PEOPLE_ALIASES === undefined) delete process.env.TON_PEOPLE_ALIASES;
	else process.env.TON_PEOPLE_ALIASES = oldEnv.TON_PEOPLE_ALIASES;
	if (oldEnv.TON_ONTOLOGY_AUTO_CONTEXT === undefined) delete process.env.TON_ONTOLOGY_AUTO_CONTEXT;
	else process.env.TON_ONTOLOGY_AUTO_CONTEXT = oldEnv.TON_ONTOLOGY_AUTO_CONTEXT;
});

function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function writeRawOntology(agentDir: string, document: unknown): void {
	mkdirSync(getOntologyDir(agentDir), { recursive: true });
	writeFileSync(getOntologyPath(agentDir), JSON.stringify(document, null, 2));
}

describe("ontology store and resolution", () => {
	it("keeps suggestions non-authoritative until an alias is confirmed", async () => {
		const agentDir = temp("ton-ontology-");
		const suggested = await suggestOntology(agentDir, [
			{
				canonical: "李常青",
				type: "person",
				aliases: ["李总", "changqingl"],
				source: "test",
				evidence: [{ kind: "manual", ref: "test" }],
			},
		]);
		expect(suggested.changed).toBe(true);
		expect(suggested.addedEntities).toBe(1);
		expect(suggested.addedAliases).toBe(3);
		const loaded = loadOntology(agentDir);
		expect(loaded.exists).toBe(true);
		const entity = loaded.ontology?.entities[0];
		expect(entity?.canonical).toBe("李常青");
		expect(entity?.aliases.every((alias) => alias.status === "suggested")).toBe(true);
		expect(resolveOntologyQuery(loaded.ontology!, "李总").matches).toHaveLength(0);
		expect(resolveOntologyQuery(loaded.ontology!, "李总").suggestions).toHaveLength(1);

		const confirmed = await confirmOntology(agentDir, "李总");
		expect(confirmed.ok).toBe(true);
		const after = loadOntology(agentDir).ontology!;
		expect(after.entities[0]?.aliases.find((alias) => alias.text === "李总")?.status).toBe("confirmed");
		const resolved = resolveOntologyQuery(after, "李总");
		expect(resolved.ambiguous).toBe(false);
		expect(resolved.matches[0]).toMatchObject({ canonical: "李常青", matchedAlias: "李总" });
		expect(resolved.suggestions).toHaveLength(0);
	});

	it("reports ambiguous confirmed aliases without guessing", () => {
		const agentDir = temp("ton-ontology-ambiguous-");
		const document: OntologyDocument = {
			schema: 1,
			revision: 1,
			updated_at: "2026-12-21T00:00:00.000Z",
			entities: [
				{
					id: "ent_person_a",
					type: "person",
					canonical: "甲",
					status: "active",
					aliases: [{ text: "重名", status: "confirmed", source: "manual" }],
					evidence: [],
					updated_at: "2026-12-21T00:00:00.000Z",
				},
				{
					id: "ent_person_b",
					type: "person",
					canonical: "乙",
					status: "active",
					aliases: [{ text: "重名", status: "confirmed", source: "manual" }],
					evidence: [],
					updated_at: "2026-12-21T00:00:00.000Z",
				},
			],
			relations: [],
		};
		writeRawOntology(agentDir, document);
		const loaded = loadOntology(agentDir);
		expect(loaded.ontology).toBeDefined();
		const result = resolveOntologyQuery(loaded.ontology!, "重名");
		expect(result.ambiguous).toBe(true);
		expect(result.matches.map((match) => match.canonical).sort()).toEqual(["乙", "甲"]);
		expect(validateOntology(document).valid).toBe(false);
		expect(
			validateOntology(document).errors.some((issue) => issue.message.includes("shared by multiple entities")),
		).toBe(true);
	});

	it("does not overwrite a conflicting alias", async () => {
		const agentDir = temp("ton-ontology-conflict-");
		await suggestOntology(agentDir, [{ canonical: "甲", type: "person", aliases: ["共同"], source: "test" }]);
		expect((await confirmOntology(agentDir, "共同")).ok).toBe(true);
		const second = await suggestOntology(agentDir, [
			{ canonical: "乙", type: "person", aliases: ["共同", "乙别名"], source: "test" },
		]);
		expect(second.conflicts.some((conflict) => conflict.kind === "alias" && conflict.value === "共同")).toBe(true);
		const document = loadOntology(agentDir).ontology!;
		const first = document.entities.find((entity) => entity.canonical === "甲")!;
		const other = document.entities.find((entity) => entity.canonical === "乙")!;
		expect(first.aliases.find((alias) => alias.text === "共同")?.status).toBe("confirmed");
		expect(other.aliases.some((alias) => alias.text === "共同")).toBe(false);
		expect(other.aliases.some((alias) => alias.text === "乙别名")).toBe(true);
	});

	it("writes snapshots, supports rollback and blocks concurrent writers", async () => {
		const agentDir = temp("ton-ontology-history-");
		await suggestOntology(agentDir, [
			{ canonical: "李常青", type: "person", aliases: ["李总", "changqingl"], source: "test" },
		]);
		await confirmOntology(agentDir, "李总");
		await confirmOntology(agentDir, "李常青");
		expect(existsSync(getOntologyHistoryDir(agentDir))).toBe(true);
		const history = listOntologyHistory(agentDir);
		expect(history.length).toBeGreaterThanOrEqual(2);
		const firstSnapshot = history.find((entry) => entry.revision === 1);
		expect(firstSnapshot).toBeDefined();
		const beforeRollback = loadOntology(agentDir).ontology!;
		const rolledBack = await rollbackOntology(agentDir, firstSnapshot!.file);
		expect(rolledBack.restoredFrom).toBe(firstSnapshot!.file);
		expect(rolledBack.ontology.revision).toBe(beforeRollback.revision + 1);
		expect(rolledBack.ontology.entities[0]?.aliases.every((alias) => alias.status === "suggested")).toBe(true);
		expect(loadOntology(agentDir).ontology?.entities[0]?.aliases.some((alias) => alias.status === "confirmed")).toBe(
			false,
		);
		expect(JSON.parse(readFileSync(getOntologyPath(agentDir), "utf8")).revision).toBe(rolledBack.ontology.revision);

		const lock = await acquireNamedLock(agentDir, "ontology", { owner: "test" }, 0, 60_000);
		expect(lock).toBeDefined();
		try {
			await expect(
				suggestOntology(agentDir, [{ canonical: "锁测试", type: "topic", source: "test" }], { waitMs: 0 }),
			).rejects.toBeInstanceOf(OntologyBusyError);
		} finally {
			lock?.release();
		}
	});

	it("persists conflict records and allows confirming a new alias explicitly", async () => {
		const agentDir = temp("ton-ontology-conflict-record-");
		await suggestOntology(agentDir, [{ canonical: "甲", type: "person", aliases: ["共同"], source: "test" }]);
		expect((await confirmOntology(agentDir, "共同")).ok).toBe(true);
		const second = await suggestOntology(agentDir, [
			{ canonical: "乙", type: "person", aliases: ["共同"], source: "test" },
		]);
		expect(second.conflicts).toHaveLength(1);
		const persisted = loadOntology(agentDir).ontology!;
		expect(persisted.conflicts).toHaveLength(1);
		expect(persisted.conflicts?.[0]).toMatchObject({ kind: "alias", value: "共同", incoming: "乙" });
		expect(validateOntology(persisted).valid).toBe(true);

		const entity = persisted.entities.find((item) => item.canonical === "甲")!;
		const added = await confirmOntology(agentDir, entity.id, { alias: "甲新别名" });
		expect(added.ok).toBe(true);
		expect(added.changed).toBe(true);
		expect(resolveOntologyQuery(loadOntology(agentDir).ontology!, "甲新别名").matches[0]?.canonical).toBe("甲");
	});
});

describe("ontology candidates and CLI", () => {
	it("extracts alias and profile candidates as suggestions only", async () => {
		const agentDir = temp("ton-ontology-sources-");
		const aliasFile = join(agentDir, "people-aliases.yaml");
		writeFileSync(aliasFile, `- name: 李常青\n  aliases: [李总, changqingl]\n`);
		process.env.TON_PEOPLE_ALIASES = aliasFile;
		mkdirSync(join(agentDir, "assistant", "profile"), { recursive: true });
		writeFileSync(
			join(agentDir, "assistant", "profile", "profile.json"),
			JSON.stringify({
				schema: 1,
				sections: {
					people: [{ id: "people_1", text: "赵丽丽（wxid_hw4gzbaa4oqp22）为统计年鉴采集协作同事。" }],
				},
			}),
		);
		const aliasCandidates = await collectOntologyCandidates(agentDir, { sources: ["aliases"] });
		expect(aliasCandidates[0]).toMatchObject({ canonical: "李常青", type: "person", source: "people-aliases" });
		expect(aliasCandidates[0]?.aliases).toContain("李总");
		const profileCandidates = await collectOntologyCandidates(agentDir, { sources: ["profile"] });
		expect(profileCandidates.some((candidate) => candidate.canonical === "赵丽丽")).toBe(true);
		const merged = await suggestOntology(agentDir, [...aliasCandidates, ...profileCandidates]);
		expect(merged.addedEntities).toBe(2);
		expect(
			loadOntology(agentDir).ontology?.entities.every((entity) =>
				entity.aliases.every((alias) => alias.status === "suggested"),
			),
		).toBe(true);
	});

	it("extracts memory, KB and WeChat contact candidates as suggestions", async () => {
		const agentDir = temp("ton-ontology-sources-more-");
		await createMemoryService(agentDir).write({ title: "项目跟进", peer: "李常青" });
		const memoryCandidates = await collectOntologyCandidates(agentDir, { sources: ["memory"] });
		expect(memoryCandidates.some((candidate) => candidate.canonical === "李常青")).toBe(true);

		const kbRoot = join(agentDir, "archive-git");
		mkdirSync(join(kbRoot, "alpha-repo"), { recursive: true });
		mkdirSync(join(agentDir, "kb"), { recursive: true });
		writeFileSync(
			join(agentDir, "kb", "config.json"),
			JSON.stringify({ roots: [{ id: "archive-git", path: kbRoot, glob: ["**/*"], exclude: [] }], embedding: null }),
		);
		writeFileSync(
			join(agentDir, "kb", "wechat-names.json"),
			JSON.stringify({ at: Date.now(), names: { wxid_test_alice: "Alice", wxid_other: "Bob" } }),
		);
		const kbCandidates = await collectOntologyCandidates(agentDir, { sources: ["kb"] });
		expect(
			kbCandidates.some((candidate) => candidate.canonical === "alpha-repo" && candidate.type === "project"),
		).toBe(true);
		const wechatCandidates = await collectOntologyCandidates(agentDir, { sources: ["wechat"] });
		expect(
			wechatCandidates.some(
				(candidate) => candidate.canonical === "Alice" && candidate.aliases?.includes("wxid_test_alice"),
			),
		).toBe(true);
		const proposed = await suggestOntology(agentDir, [...memoryCandidates, ...kbCandidates, ...wechatCandidates]);
		expect(proposed.addedEntities).toBeGreaterThanOrEqual(3);
		expect(
			loadOntology(agentDir).ontology?.entities.every((entity) =>
				entity.aliases.every((alias) => alias.status === "suggested"),
			),
		).toBe(true);
	});

	it("runs suggest/validate/resolve/confirm through the CLI", async () => {
		const agentDir = temp("ton-ontology-cli-");
		const file = join(agentDir, "candidates.json");
		writeFileSync(
			file,
			JSON.stringify({
				candidates: [
					{ name: "李常青", type: "person", aliases: ["李总", "changqingl"], note: "phase0" },
					{ name: "写作助手", type: "project", aliases: ["写作助手2C"] },
				],
			}),
		);
		const lines: string[] = [];
		const errors: string[] = [];
		const run = (args: string[]) =>
			runOntologyCommand(args, {
				cwd: agentDir,
				agentDir,
				log: (line) => lines.push(line),
				error: (line) => errors.push(line),
			});

		expect(await run(["suggest", "--file", file, "--json"])).toBe(0);
		const suggested = JSON.parse(lines.pop()!) as {
			changed: boolean;
			added_entities: number;
			confirmed_aliases: number;
			suggested_aliases: number;
		};
		expect(suggested).toMatchObject({
			changed: true,
			added_entities: 2,
			confirmed_aliases: 0,
			suggested_aliases: 5,
		});
		expect(await run(["validate", "--json"])).toBe(0);
		expect(JSON.parse(lines.pop()!).valid).toBe(true);
		expect(await run(["resolve", "李总", "--json"])).toBe(0);
		expect((JSON.parse(lines.pop()!) as { matches: unknown[] }).matches).toHaveLength(0);
		expect(await run(["confirm", "李常青", "--json"])).toBe(0);
		expect(JSON.parse(lines.pop()!).ok).toBe(true);
		expect(await run(["resolve", "李常青", "--json"])).toBe(0);
		const resolved = JSON.parse(lines.pop()!) as { matches: Array<{ canonical: string }>; ambiguous: boolean };
		expect(resolved.ambiguous).toBe(false);
		expect(resolved.matches[0]?.canonical).toBe("李常青");
		expect(errors).toEqual([]);
	});
});

describe("ontology integrations", () => {
	it("keeps resolve_colleague backward compatible when ontology is absent and merges confirmed matches", async () => {
		const agentDir = temp("ton-ontology-mcp-");
		const aliasFile = join(agentDir, "people-aliases.yaml");
		writeFileSync(aliasFile, `- name: 李常青\n  aliases: [李总]\n`);
		process.env.TON_PEOPLE_ALIASES = aliasFile;
		const tool = createMcpTools().find((entry) => entry.name === "resolve_colleague")!;
		const legacy = JSON.parse(
			(await tool.handler({ name: "李总" }, { agentDir, cwd: agentDir })).content[0]!.text,
		) as {
			aliasPath: string;
			matches: Array<{ query: string; matches: string[]; ambiguous: boolean; ontology?: unknown }>;
		};
		expect(legacy.aliasPath).toBe(aliasFile);
		expect(legacy.matches[0]).toEqual({ query: "李总", matches: ["李常青"], ambiguous: false });

		await suggestOntology(agentDir, [
			{ canonical: "写作助手", type: "project", aliases: ["文达写作"], source: "test" },
		]);
		const suggestedOnly = JSON.parse(
			(await tool.handler({ name: "文达写作" }, { agentDir, cwd: agentDir })).content[0]!.text,
		) as { matches: Array<{ query: string; matches: string[]; ontology?: { suggestions: unknown[] } }> };
		expect(suggestedOnly.matches[0]?.matches).toEqual([]);
		expect(suggestedOnly.matches[0]?.ontology?.suggestions).toHaveLength(1);

		await confirmOntology(agentDir, "文达写作");
		const merged = JSON.parse(
			(await tool.handler({ name: "文达写作" }, { agentDir, cwd: agentDir })).content[0]!.text,
		) as { matches: Array<{ matches: string[]; ambiguous: boolean }> };
		expect(merged.matches[0]?.matches).toEqual(["写作助手"]);
		expect(merged.matches[0]?.ambiguous).toBe(false);
	});

	it("keeps auto-context off by default and injects only confirmed entities when enabled", async () => {
		const agentDir = temp("ton-ontology-auto-");
		await suggestOntology(agentDir, [{ canonical: "李常青", type: "person", aliases: ["李总"], source: "test" }]);
		await confirmOntology(agentDir, "李常青");
		await confirmOntology(agentDir, "李总");
		const settings = { repoRoots: [], workspaces: [], skillRoots: [] };
		const item = { title: "李总 的项目", context: null };

		delete process.env.TON_ONTOLOGY_AUTO_CONTEXT;
		const off = await gatherAutoContext(agentDir, settings, item);
		expect(off.entities).toBeUndefined();
		expect(formatAutoContext(off)).not.toContain("可能相关的实体");

		process.env.TON_ONTOLOGY_AUTO_CONTEXT = "1";
		const on = await gatherAutoContext(agentDir, settings, item);
		expect(on.entities?.[0]).toMatchObject({ canonical: "李常青", matchedAlias: "李总" });
		const formatted = formatAutoContext(on);
		expect(formatted).toContain("可能相关的实体");
		expect(formatted).toContain("李常青");
	});
});
