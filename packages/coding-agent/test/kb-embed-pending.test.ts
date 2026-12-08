import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isTransientCollectorError } from "../src/extensions/kb/archive/sync.ts";
import { createHashEmbedder } from "../src/extensions/kb/embedding.ts";
import { KbFtsStore } from "../src/extensions/kb/fts.ts";
import { embedPendingChunks } from "../src/extensions/kb/ingest.ts";
import type { KbRoot } from "../src/extensions/kb/types.ts";

function tempIndex(): string {
	return join(mkdtempSync(join(tmpdir(), "ton-kb-embed-pending-")), "index.sqlite");
}

const root: KbRoot = {
	id: "notes",
	path: "/notes",
	glob: ["**/*.md"],
	exclude: [],
};

describe("embedPendingChunks", () => {
	it("only embeds missing chunks and respects the per-run limit", async () => {
		const store = new KbFtsStore(tempIndex());
		store.upsert({
			path: "/notes/a.md",
			rootId: "notes",
			mtimeMs: 1,
			hash: "a",
			title: "A",
			body: `${"第一段。".repeat(200)}\n${"第二段。".repeat(200)}`,
		});
		const chunks = store.listChunks("/notes/a.md");
		expect(chunks.length).toBeGreaterThan(2);

		const embedder = createHashEmbedder(16);
		const first = await embedPendingChunks(store, [root], embedder, undefined, { limitChunks: 1 });
		expect(first.embedded).toBe(1);
		expect(store.vectorCount()).toBe(1);
		expect(first.missing).toBe(chunks.length - 1);

		const second = await embedPendingChunks(store, [root], embedder, undefined, { limitChunks: 1 });
		expect(second.embedded).toBe(1);
		expect(store.vectorCount()).toBe(2);
		expect(second.missing).toBe(chunks.length - 2);

		const all = await embedPendingChunks(store, [root], embedder, undefined, { limitChunks: 1000 });
		expect(all.embedded).toBe(chunks.length - 2);
		expect(all.missing).toBe(0);
		expect(store.vectorCount()).toBe(chunks.length);
		store.close();
	});

	it("ignores roots outside the requested set", async () => {
		const store = new KbFtsStore(tempIndex());
		store.upsert({ path: "/notes/a.md", rootId: "notes", mtimeMs: 1, hash: "a", title: "A", body: "A" });
		store.upsert({ path: "/other/b.md", rootId: "other", mtimeMs: 1, hash: "b", title: "B", body: "B" });
		const result = await embedPendingChunks(store, [root], createHashEmbedder(16), undefined, {
			rootIds: ["notes"],
		});
		expect(result.embedded).toBe(1);
		expect(result.missing).toBe(0);
		expect(store.vectorCount()).toBe(1);
		expect(store.countChunks(["notes"])).toBe(1);
		expect(store.countChunks()).toBe(2);
		store.close();
	});
});

describe("isTransientCollectorError", () => {
	it("retries network timeouts but not auth/config errors", () => {
		expect(isTransientCollectorError("read ECONNRESET")).toBe(true);
		expect(isTransientCollectorError("IMAP 连接超时")).toBe(true);
		expect(isTransientCollectorError("request timeout")).toBe(true);
		expect(isTransientCollectorError("401 Unauthorized")).toBe(false);
		expect(isTransientCollectorError("not configured")).toBe(false);
	});
});
