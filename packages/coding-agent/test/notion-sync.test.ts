import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { patchCollectorsConfig } from "../src/extensions/kb/archive/collectors-config.ts";
import {
	type NotionHttpRequest,
	type NotionHttpResponse,
	syncNotionArchive,
} from "../src/extensions/kb/archive/notion-sync.ts";

function json(data: unknown): NotionHttpResponse {
	const text = JSON.stringify(data);
	return { statusCode: 200, body: { text: async () => text } };
}

function page(id: string): Record<string, unknown> {
	return {
		object: "page",
		id,
		last_edited_time: "2026-01-01T00:00:00.000Z",
		properties: { title: { type: "title", title: [{ plain_text: `Title ${id}` }] } },
	};
}

describe("notion sync pagination caps", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function setup(notion: Record<string, unknown>): { agentDir: string; root: string } {
		const agentDir = mkdtempSync(join(tmpdir(), "ton-notion-agent-"));
		const root = mkdtempSync(join(tmpdir(), "ton-notion-root-"));
		dirs.push(agentDir, root);
		patchCollectorsConfig(agentDir, { notion: { token: "secret", maxPages: 1000, ...notion } });
		return { agentDir, root };
	}

	it("stops paginating at the page cap and reports it in the note", async () => {
		const { agentDir, root } = setup({ maxListPages: 3, maxListItems: 1000 });
		let searchCalls = 0;
		const request: NotionHttpRequest = async (url, init) => {
			const u = new URL(String(url));
			if (u.pathname.endsWith("/search") && init.method === "POST") {
				searchCalls += 1;
				return json({ results: [page(`p${searchCalls}`)], has_more: true, next_cursor: `c${searchCalls}` });
			}
			if (u.pathname.startsWith("/v1/pages/") && u.pathname.endsWith("/markdown")) {
				return json({ markdown: "body" });
			}
			throw new Error(`unexpected request ${init.method} ${u.pathname}`);
		};

		const result = await syncNotionArchive(agentDir, root, { request });

		expect(searchCalls).toBe(3);
		expect(result.listCapped).toBe(true);
		expect(result.budgetExceeded).toBe(false);
		expect(result.apiCalls).toBe(6);
		expect(result.written).toBe(3);
		expect(result.note).toContain("已达分页上限，仅处理前 3 条");
	});

	it("stops at the item cap in the middle of a response", async () => {
		const { agentDir, root } = setup({ maxListPages: 10, maxListItems: 3 });
		let searchCalls = 0;
		const request: NotionHttpRequest = async (url, init) => {
			const u = new URL(String(url));
			if (u.pathname.endsWith("/search") && init.method === "POST") {
				searchCalls += 1;
				return json({
					results: [page(`p${searchCalls}a`), page(`p${searchCalls}b`)],
					has_more: true,
					next_cursor: `c${searchCalls}`,
				});
			}
			if (u.pathname.startsWith("/v1/pages/") && u.pathname.endsWith("/markdown")) {
				return json({ markdown: "body" });
			}
			throw new Error(`unexpected request ${init.method} ${u.pathname}`);
		};

		const result = await syncNotionArchive(agentDir, root, { request });

		expect(searchCalls).toBe(2);
		expect(result.listCapped).toBe(true);
		expect(result.written).toBe(3);
		expect(result.note).toContain("已达分页上限，仅处理前 3 条");
	});

	it("stops paginating when the API call budget is exhausted", async () => {
		const { agentDir, root } = setup({ maxListPages: 10, maxListItems: 1000, maxApiCalls: 2 });
		let searchCalls = 0;
		const request: NotionHttpRequest = async (url, init) => {
			const u = new URL(String(url));
			if (u.pathname.endsWith("/search") && init.method === "POST") {
				searchCalls += 1;
				return json({ results: [], has_more: true, next_cursor: `c${searchCalls}` });
			}
			throw new Error(`unexpected request ${init.method} ${u.pathname}`);
		};

		const result = await syncNotionArchive(agentDir, root, { request });

		expect(searchCalls).toBe(2);
		expect(result.apiCalls).toBe(2);
		expect(result.budgetExceeded).toBe(true);
		expect(result.note).toContain("调用预算已用完（2/2）");
	});
});
