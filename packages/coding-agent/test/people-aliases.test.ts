import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	loadPeopleAliases,
	normalizePersonName,
	peopleAliasesHint,
	peopleAliasesPath,
	resolveColleagueAliases,
} from "../src/extensions/people-aliases.ts";

const dirs: string[] = [];
const originalEnv = process.env.TON_PEOPLE_ALIASES;

beforeEach(() => {
	delete process.env.TON_PEOPLE_ALIASES;
});

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (originalEnv === undefined) delete process.env.TON_PEOPLE_ALIASES;
	else process.env.TON_PEOPLE_ALIASES = originalEnv;
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-people-aliases-"));
	dirs.push(dir);
	return dir;
}

describe("people aliases", () => {
	it("loads version/people YAML and resolves preferred, alias, and ambiguous matches", () => {
		const agentDir = tempDir();
		writeFileSync(
			join(agentDir, "people-aliases.yaml"),
			[
				"version: 1",
				"people:",
				'  - canonical: "张三"',
				'    preferred: "三哥"',
				'    aliases: ["San", " 三 哥 "]',
				'    team: "产品组"',
				'    note: "备注"',
				"  - canonical: 李四",
				"    preferred: 李老师",
				"  - canonical: 甲",
				"    aliases: 重名",
				"  - canonical: 乙",
				'    aliases: ["重名"]',
				"  - preferred: 王五",
			].join("\n"),
		);
		const loaded = loadPeopleAliases(agentDir, agentDir);
		expect(loaded.path).toBe(join(agentDir, "people-aliases.yaml"));
		expect(loaded.exists).toBe(true);
		expect(loaded.error).toBeUndefined();
		expect(loaded.entries).toHaveLength(5);
		expect(peopleAliasesHint(loaded)).toBeUndefined();

		const results = resolveColleagueAliases(loaded.entries, [
			"张三",
			"三 哥",
			"san",
			"李老师",
			"王五",
			"重名",
			"无此人",
			"",
		]);
		expect(results[0]).toMatchObject({
			query: "张三",
			matches: ["张三"],
			ambiguous: false,
			details: [{ canonical: "张三", preferred: "三哥", team: "产品组", note: "备注", matched_by: "canonical" }],
		});
		expect(results[1]).toMatchObject({
			matches: ["张三"],
			details: [{ matched_by: "preferred" }],
		});
		expect(results[2]).toMatchObject({
			matches: ["张三"],
			details: [{ matched_by: "alias" }],
		});
		expect(results[3]).toMatchObject({
			matches: ["李四"],
			details: [{ canonical: "李四", preferred: "李老师", matched_by: "preferred" }],
		});
		expect(results[4]).toMatchObject({ matches: ["王五"], details: [{ matched_by: "canonical" }] });
		expect(results[5]).toMatchObject({
			matches: ["甲", "乙"],
			ambiguous: true,
		});
		expect(results[5]?.details.map((detail) => detail.matched_by)).toEqual(["alias", "alias"]);
		expect(results[6]).toMatchObject({ matches: [], ambiguous: false, details: [] });
		expect(results[7]).toMatchObject({ matches: [], ambiguous: false, details: [] });
		expect(normalizePersonName(" 三 哥 ")).toBe("三哥");
	});

	it("supports legacy array and mapping formats", () => {
		const agentDir = tempDir();
		const cwd = tempDir();
		const arrayPath = join(cwd, "array.yaml");
		writeFileSync(arrayPath, ["- name: 甲", "  preferred: 甲哥", "  aliases: [阿甲]"].join("\n"));
		process.env.TON_PEOPLE_ALIASES = "array.yaml";
		expect(peopleAliasesPath(agentDir, cwd)).toBe(arrayPath);
		const arrayLoaded = loadPeopleAliases(agentDir, cwd);
		expect(arrayLoaded.entries).toEqual([
			{ canonical: "甲", preferred: "甲哥", aliases: ["阿甲"], team: "", note: "" },
		]);

		const mappingPath = join(cwd, "mapping.yaml");
		writeFileSync(mappingPath, ["乙: [阿乙, 乙哥]", "丙: [阿丙]"].join("\n"));
		process.env.TON_PEOPLE_ALIASES = mappingPath;
		const mappingLoaded = loadPeopleAliases(agentDir, cwd);
		expect(mappingLoaded.entries.map((entry) => entry.canonical)).toEqual(["乙", "丙"]);
		expect(mappingLoaded.entries[0]?.aliases).toEqual(["阿乙", "乙哥"]);
		expect(resolveColleagueAliases(mappingLoaded.entries, ["乙哥"])[0]?.matches).toEqual(["乙"]);
	});

	it("resolves path from env, agent settings, then default file", () => {
		const agentDir = tempDir();
		const cwd = tempDir();
		const defaultPath = join(agentDir, "people-aliases.yaml");
		writeFileSync(defaultPath, "people:\n  - canonical: 默认\n");
		expect(peopleAliasesPath(agentDir, cwd)).toBe(defaultPath);

		mkdirSync(join(cwd, "configured"), { recursive: true });
		const configuredPath = join(cwd, "configured", "aliases.yaml");
		writeFileSync(configuredPath, "people:\n  - canonical: 配置\n");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ peopleAliasesPath: "configured/aliases.yaml" }));
		expect(peopleAliasesPath(agentDir, cwd)).toBe(configuredPath);
		expect(loadPeopleAliases(agentDir, cwd).entries[0]?.canonical).toBe("配置");

		const envPath = join(cwd, "env-aliases.yaml");
		writeFileSync(envPath, "people:\n  - canonical: 环境\n");
		process.env.TON_PEOPLE_ALIASES = envPath;
		expect(peopleAliasesPath(agentDir, cwd)).toBe(envPath);
		expect(loadPeopleAliases(agentDir, cwd).entries[0]?.canonical).toBe("环境");
	});

	it("reports missing, empty, and invalid files with hints", () => {
		const agentDir = tempDir();
		const missing = loadPeopleAliases(agentDir, agentDir);
		expect(missing).toMatchObject({ exists: false, entries: [] });
		expect(peopleAliasesHint(missing)).toContain("peopleAliasesPath");
		expect(peopleAliasesHint(missing)).toContain("TON_PEOPLE_ALIASES");

		const aliasPath = join(agentDir, "people-aliases.yaml");
		writeFileSync(aliasPath, "");
		const empty = loadPeopleAliases(agentDir, agentDir);
		expect(empty).toMatchObject({ exists: true, entries: [] });
		expect(peopleAliasesHint(empty)).toContain("为空");

		writeFileSync(aliasPath, "people: [unclosed");
		const invalid = loadPeopleAliases(agentDir, agentDir);
		expect(invalid.exists).toBe(true);
		expect(invalid.error).toBeTruthy();
		expect(peopleAliasesHint(invalid)).toContain("解析失败");
	});
});
