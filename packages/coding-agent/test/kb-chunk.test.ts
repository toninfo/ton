import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chunkIdOf, chunkText, KNOWLEDGE_CHUNK, WECHAT_CHUNK } from "../src/extensions/kb/chunk.ts";
import { createHashEmbedder, l2Normalize } from "../src/extensions/kb/embedding.ts";
import { KbFtsStore } from "../src/extensions/kb/fts.ts";

function tempIndex(): string {
	return join(mkdtempSync(join(tmpdir(), "ton-kb-chunk-")), "index.sqlite");
}

describe("chunkText", () => {
	it("keeps char offsets and line numbers consistent", () => {
		const body = `${"a".repeat(300)}\n${"b".repeat(300)}\n${"c".repeat(300)}`;
		const chunks = chunkText(body, KNOWLEDGE_CHUNK);
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			expect(body.slice(chunk.charStart, chunk.charEnd)).toBe(chunk.text);
			expect(chunk.lineEnd).toBeGreaterThanOrEqual(chunk.lineStart);
		}
		expect(chunks[0]!.lineStart).toBe(1);
		const last = chunks[chunks.length - 1]!;
		expect(last.lineEnd).toBe(3);
		// 相邻块有 80 字重叠
		expect(chunks[1]!.charStart).toBeLessThan(chunks[0]!.charEnd);
	});

	it("splits wechat logs on line boundaries without overlap", () => {
		const lines = Array.from({ length: 60 }, (_, i) => `[10:00:${String(i).padStart(2, "0")}] 张三: 第${i}条消息`);
		const body = lines.join("\n");
		const chunks = chunkText(body, WECHAT_CHUNK);
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			expect(chunk.text.startsWith("[10:00:")).toBe(true);
			expect(chunk.charEnd).toBeLessThanOrEqual(body.length);
		}
		expect(chunks[0]!.charStart).toBe(0);
		expect(chunks.every((chunk) => chunk.charEnd - chunk.charStart <= WECHAT_CHUNK.targetChars + 120)).toBe(true);
	});

	it("content-addresses identical text", () => {
		expect(chunkIdOf("同样的消息")).toBe(chunkIdOf("同样的消息"));
		expect(chunkIdOf("同样的消息")).not.toBe(chunkIdOf("不同的消息"));
	});
});

describe("chunk vectors in sqlite", () => {
	it("stores chunk offsets and returns the matching chunk for a query", async () => {
		const embedder = createHashEmbedder(16);
		const store = new KbFtsStore(tempIndex());
		const body = `前言\n${"无关内容。".repeat(200)}\n目标：星云咖啡采购计划\n${"更多无关内容。".repeat(200)}`;
		store.upsert({ path: "/notes/plan.md", rootId: "notes", mtimeMs: 10, hash: "h", title: "采购", body });

		const chunks = store.listChunks("/notes/plan.md");
		expect(chunks.length).toBeGreaterThan(1);
		const target = chunks.find((chunk) => chunk.text.includes("星云咖啡"));
		expect(target).toBeDefined();

		const vectors = await embedder.embed(chunks.map((chunk) => `${chunk.title}\n\n${chunk.text}`));
		for (let i = 0; i < chunks.length; i++) store.upsertChunkVector(chunks[i]!.chunkId, vectors[i]!);

		const [queryVec] = await embedder.embed([`采购\n\n${target!.text}`]);
		const hits = store.searchVector(l2Normalize(queryVec!), 5);
		expect(hits).toHaveLength(1);
		const hit = hits[0]!;
		expect(hit.path).toBe("/notes/plan.md");
		expect(hit.charStart).toBe(target!.charStart);
		expect(hit.charEnd).toBe(target!.charEnd);
		expect(hit.lineStart).toBe(target!.lineStart);
		expect(body.slice(hit.charStart!, hit.charEnd!)).toContain("星云咖啡");
		store.close();
	});

	it("drops orphan vectors when a document disappears", () => {
		const store = new KbFtsStore(tempIndex());
		store.upsert({ path: "/a.md", rootId: "notes", mtimeMs: 1, hash: "h", title: "A", body: "星云咖啡" });
		const chunk = store.listChunks("/a.md")[0]!;
		store.upsertChunkVector(chunk.chunkId, [1, 0]);
		expect(store.vectorCount()).toBe(1);
		store.remove("/a.md");
		expect(store.vectorCount()).toBe(0);
		store.close();
	});

	it("re-chunks a legacy index row that has no chunks", () => {
		const store = new KbFtsStore(tempIndex());
		store.upsert({ path: "/b.md", rootId: "notes", mtimeMs: 1, hash: "h", title: "B", body: "旧索引星云咖啡" });
		expect(store.listChunks("/b.md").length).toBeGreaterThan(0);
		expect(store.getBody("/b.md")).toContain("星云");
		store.close();
	});
});
