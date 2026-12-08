import { describe, expect, it } from "vitest";
import { mergeSearchHits } from "../src/extensions/kb/fts.ts";
import type { KbSearchHit } from "../src/extensions/kb/types.ts";

function hit(path: string, score: number, mtimeMs?: number): KbSearchHit {
	return { path, rootId: "notes", title: path, snippet: path, score, mtimeMs };
}

describe("kb hybrid merge", () => {
	it("weights vector above fts by default", () => {
		const merged = mergeSearchHits([hit("/a.md", 10)], [hit("/b.md", 0.9)], 10, { now: 0 });
		expect(merged.map((entry) => entry.path)).toEqual(["/b.md", "/a.md"]);
		expect(merged.find((entry) => entry.path === "/b.md")?.source).toBe("vector");
	});

	it("sums both channels for the same document", () => {
		const merged = mergeSearchHits([hit("/a.md", 1)], [hit("/a.md", 0.5)], 10, { now: 0 });
		expect(merged).toHaveLength(1);
		expect(merged[0]?.source).toBe("both");
		expect(merged[0]?.score).toBeCloseTo(0.3 + 0.55, 5);
	});

	it("applies recency bonus", () => {
		const now = Date.UTC(2026, 11, 2);
		const old = hit("/old.md", 10, now - 300 * 86_400_000);
		const fresh = hit("/fresh.md", 10, now);
		const merged = mergeSearchHits([old, fresh], [], 10, { now });
		expect(merged.map((entry) => entry.path)).toEqual(["/fresh.md", "/old.md"]);
	});

	it("boosts focus paths", () => {
		const merged = mergeSearchHits([hit("/wechat/a.md", 10), hit("/notes/b.md", 10)], [], 10, {
			now: 0,
			focusPaths: ["/wechat/"],
		});
		expect(merged[0]?.path).toBe("/wechat/a.md");
	});

	it("honors custom weights", () => {
		const merged = mergeSearchHits([hit("/a.md", 10)], [hit("/b.md", 0.9)], 10, {
			now: 0,
			weights: { fts: 1, vector: 0.1 },
		});
		expect(merged[0]?.path).toBe("/a.md");
	});
});
