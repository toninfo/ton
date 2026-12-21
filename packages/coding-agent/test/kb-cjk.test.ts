import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { cjkExpandText, KbFtsStore, sanitizeFtsQuery } from "../src/extensions/kb/fts.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-kb-cjk-"));
}

describe("kb CJK full-text search", () => {
	it("expands CJK characters and quotes them as phrases", () => {
		expect(cjkExpandText("星云咖啡")).toBe("星 云 咖 啡");
		expect(sanitizeFtsQuery("星云")).toBe('"星 云"');
		expect(sanitizeFtsQuery("quantum tea")).toBe("quantum tea");
		expect(sanitizeFtsQuery('"量子" tea')).toBe('"量 子" tea');
	});

	it("quotes FTS5 syntax characters safely without changing plain queries", () => {
		expect(sanitizeFtsQuery("2026-12-21")).toBe('"2026-12-21"');
		expect(sanitizeFtsQuery("a.b")).toBe('"a.b"');
		expect(sanitizeFtsQuery("a-b")).toBe('"a-b"');
		expect(sanitizeFtsQuery("(quantum)")).toBe('"(quantum)"');
		expect(sanitizeFtsQuery("...")).toBe("");
		expect(sanitizeFtsQuery("quantum OR nebula")).toBe("quantum OR nebula");
		expect(sanitizeFtsQuery("OR")).toBe("");
		expect(sanitizeFtsQuery("quantum OR OR nebula")).toBe("quantum OR nebula");
		expect(sanitizeFtsQuery("quantum AND OR nebula")).toBe("quantum AND nebula");
		expect(sanitizeFtsQuery("foo*")).toBe("foo*");
	});

	it("searches dates, dotted/hyphenated and parenthesized queries without throwing", () => {
		const store = new KbFtsStore(join(tempDir(), "index.sqlite"));
		store.upsert({
			path: "/notes/dates.md",
			rootId: "notes",
			mtimeMs: 1,
			hash: "h",
			title: "日期与符号",
			body: "发布 2026-12-21 的 a.b 文档，a-b 测试，括号 (quantum) 内容，quantum tea。",
		});
		for (const query of ["2026-12-21", "a.b", "a-b", "(quantum)", "quantum", "quantum tea"]) {
			expect(() => store.search(query)).not.toThrow();
			expect(store.search(query)).toHaveLength(1);
		}
		store.close();
	});

	it("matches Chinese substrings and phrases", () => {
		const store = new KbFtsStore(join(tempDir(), "index.sqlite"));
		store.upsert({
			path: "/notes/coffee.md",
			rootId: "notes",
			mtimeMs: 1,
			hash: "h",
			title: "采购笔记",
			body: "今天讨论了星云咖啡的采购计划，下周跟进。",
		});
		expect(store.search("星云")).toHaveLength(1);
		expect(store.search("咖啡")).toHaveLength(1);
		expect(store.search("星云咖啡")).toHaveLength(1);
		expect(store.search("咖啡 采购")).toHaveLength(1);
		expect(store.search("quantum")).toHaveLength(0);
		store.close();
	});

	it("rebuilds an old index without body_q and keeps searchable", () => {
		const path = join(tempDir(), "index.sqlite");
		const legacy = new DatabaseSync(path);
		legacy.exec(`
			CREATE TABLE docs (
				path TEXT PRIMARY KEY NOT NULL,
				root_id TEXT NOT NULL,
				mtime_ms REAL NOT NULL,
				hash TEXT NOT NULL,
				title TEXT NOT NULL
			);
			CREATE VIRTUAL TABLE docs_fts USING fts5(
				path UNINDEXED,
				title,
				body,
				tokenize = 'unicode61 remove_diacritics 2'
			);
		`);
		legacy
			.prepare("INSERT INTO docs_fts(path, title, body) VALUES (?, ?, ?)")
			.run("/old.md", "旧笔记", "旧索引里也记录了星云咖啡的采购计划");
		legacy
			.prepare("INSERT INTO docs(path, root_id, mtime_ms, hash, title) VALUES (?, ?, ?, ?, ?)")
			.run("/old.md", "notes", 1, "h", "旧笔记");
		legacy.close();

		const store = new KbFtsStore(path);
		expect(store.search("星云")).toHaveLength(1);
		expect(store.getBody("/old.md")).toContain("星云咖啡");
		store.close();
	});
});
