import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import { patchCollectorsConfig } from "../src/extensions/kb/archive/collectors-config.ts";
import {
	syncTencentDocsArchive,
	type TencentDocsHttpRequest,
	type TencentDocsHttpResponse,
} from "../src/extensions/kb/archive/tencent-docs-sync.ts";

function response(payload: string): TencentDocsHttpResponse {
	return {
		statusCode: 200,
		body: {
			text: async () => payload,
			arrayBuffer: async () => new TextEncoder().encode(payload).buffer as ArrayBuffer,
		},
	};
}

function json(data: unknown): TencentDocsHttpResponse {
	return response(JSON.stringify({ ret: 0, data }));
}

function binaryResponse(buffer: Buffer): TencentDocsHttpResponse {
	return {
		statusCode: 200,
		body: {
			text: async () => buffer.toString("utf8"),
			arrayBuffer: async () =>
				buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer,
		},
	};
}

function apiError(ret: number, msg: string): TencentDocsHttpResponse {
	return response(JSON.stringify({ ret, msg }));
}

describe("tencent docs sync", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function setup(config: Record<string, unknown>): { agentDir: string; root: string } {
		const agentDir = mkdtempSync(join(tmpdir(), "ton-tdocs-agent-"));
		const root = mkdtempSync(join(tmpdir(), "ton-tdocs-root-"));
		dirs.push(agentDir, root);
		patchCollectorsConfig(agentDir, {
			"tencent-docs": { clientId: "cid", openId: "oid", accessToken: "token", ...config },
		});
		return { agentDir, root };
	}

	function archivedDocs(root: string, prefix: string): string[] {
		return readdirSync(join(root, "tencent-docs")).filter((name) => name.startsWith(prefix));
	}

	it("skips unchanged files when the folder listing mtime matches state", async () => {
		const { agentDir, root } = setup({ folderIds: ["/"] });
		const request: TencentDocsHttpRequest = async (url, init) => {
			const u = new URL(String(url));
			if (u.pathname.startsWith("/openapi/drive/v2/folders")) {
				return json({
					list: [{ ID: "f1", title: "Doc One", type: "doc", lastModifyTime: 1_710_000_000 }],
					next: 0,
				});
			}
			if (u.pathname.includes("/document/v3/files/") && init.method === "GET") {
				return json({ content: "hello world" });
			}
			throw new Error(`unexpected request ${init.method} ${u.pathname}`);
		};

		const first = await syncTencentDocsArchive(agentDir, root, { request });
		expect(first).toMatchObject({ written: 1, skipped: 0, apiCalls: 2, budgetExceeded: false });

		const second = await syncTencentDocsArchive(agentDir, root, { request, force: true });
		expect(second).toMatchObject({ written: 0, skipped: 1, apiCalls: 1, budgetExceeded: false });
		expect(second.note).toContain("无更新");

		const docs = archivedDocs(root, "Doc One-");
		expect(docs).toHaveLength(1);
		const name = docs[0];
		if (!name) throw new Error("missing archived doc");
		expect(readFileSync(join(root, "tencent-docs", name), "utf8")).toContain("hello world");
	});

	it("skips a second sync before the minimum interval", async () => {
		const { agentDir, root } = setup({ folderIds: ["/"] });
		const request: TencentDocsHttpRequest = async (url) => {
			const u = new URL(String(url));
			if (u.pathname.startsWith("/openapi/drive/v2/folders")) return json({ list: [], next: 0 });
			throw new Error(`unexpected request ${u.pathname}`);
		};
		await syncTencentDocsArchive(agentDir, root, { request });
		const second = await syncTencentDocsArchive(agentDir, root, { request });
		expect(second.apiCalls).toBe(0);
		expect(second.note).toContain("未到同步间隔");
	});

	it("backs off for the rest of the day after a 400011 quota error", async () => {
		const { agentDir, root } = setup({ folderIds: ["/"] });
		let calls = 0;
		const request: TencentDocsHttpRequest = async () => {
			calls += 1;
			return apiError(400011, "Requests Use Up");
		};
		const first = await syncTencentDocsArchive(agentDir, root, { request });
		expect(first.note).toContain("配额已耗尽");
		const second = await syncTencentDocsArchive(agentDir, root, { request });
		expect(second.apiCalls).toBe(0);
		expect(second.note).toContain("今日配额已耗尽");
		expect(calls).toBe(1);
	});

	it("fetches metadata for fileIds and skips when lastModifyTime is unchanged", async () => {
		const { agentDir, root } = setup({ folderIds: [], fileIds: ["file-meta"] });
		const request: TencentDocsHttpRequest = async (url) => {
			const u = new URL(String(url));
			if (u.pathname.startsWith("/openapi/drive/v2/folders")) return json({ list: [], next: 0 });
			if (u.pathname.endsWith("/files/file-meta/metadata")) {
				return json({ ID: "file-meta", title: "Meta Doc", type: "doc", lastModifyTime: 1_720_000_000 });
			}
			if (u.pathname.includes("/document/v3/files/")) return json({ content: "metadata body" });
			throw new Error(`unexpected request ${u.pathname}`);
		};

		const first = await syncTencentDocsArchive(agentDir, root, { request });
		expect(first).toMatchObject({ written: 1, skipped: 0, apiCalls: 3 });

		const second = await syncTencentDocsArchive(agentDir, root, { request, force: true });
		expect(second).toMatchObject({ written: 0, skipped: 1, apiCalls: 2 });
		expect(archivedDocs(root, "Meta Doc-")).toHaveLength(1);
	});

	it("falls back to the export content hash when fileIds metadata has no mtime", async () => {
		const { agentDir, root } = setup({ fileIds: ["file-hash"] });
		let exportCalls = 0;
		const request: TencentDocsHttpRequest = async (url) => {
			const u = new URL(String(url));
			if (u.pathname.startsWith("/openapi/drive/v2/folders")) return json({ list: [], next: 0 });
			if (u.pathname.endsWith("/files/file-hash/metadata")) return apiError(10102, "file not found");
			if (u.pathname.includes("/document/v3/files/")) {
				exportCalls += 1;
				return json({ content: "stable body" });
			}
			throw new Error(`unexpected request ${u.pathname}`);
		};

		const first = await syncTencentDocsArchive(agentDir, root, { request });
		expect(first).toMatchObject({ written: 1, skipped: 0, apiCalls: 3 });
		const docs = archivedDocs(root, "file-hash-");
		expect(docs).toHaveLength(1);
		const name = docs[0];
		if (!name) throw new Error("missing archived doc");
		const before = readFileSync(join(root, "tencent-docs", name), "utf8");

		const second = await syncTencentDocsArchive(agentDir, root, { request, force: true });
		expect(second).toMatchObject({ written: 0, skipped: 1, apiCalls: 3 });
		expect(second.note).toContain("无更新");
		// 没有 mtime 时必须先导出正文才能比较 hash。
		expect(exportCalls).toBe(2);
		expect(readFileSync(join(root, "tencent-docs", name), "utf8")).toBe(before);
	});

	it("polls async export progress with exponential backoff", async () => {
		const { agentDir, root } = setup({ fileIds: ["file-slow"] });
		const delays: number[] = [];
		let clock = 0;
		let progressCalls = 0;
		const request: TencentDocsHttpRequest = async (url) => {
			const u = new URL(String(url));
			if (u.pathname.startsWith("/openapi/drive/v2/folders")) return json({ list: [], next: 0 });
			if (u.pathname.endsWith("/files/file-slow/metadata")) return apiError(-1, "denied");
			if (u.pathname.includes("/document/v3/files/")) return apiError(-1, "need async export");
			if (u.pathname.endsWith("/async-export")) return json({ operationID: "op-1" });
			if (u.pathname.endsWith("/export-progress")) {
				progressCalls += 1;
				return progressCalls < 5
					? json({ progress: 10 })
					: json({ progress: 100, url: "https://export.example.test/file.text" });
			}
			if (u.host === "export.example.test") return response("polled body");
			throw new Error(`unexpected request ${u.pathname}`);
		};

		const result = await syncTencentDocsArchive(agentDir, root, {
			request,
			sleep: async (ms) => {
				delays.push(ms);
				clock += ms;
			},
			now: () => clock,
		});

		expect(result.written).toBe(1);
		expect(result.apiCalls).toBe(10);
		expect(progressCalls).toBe(5);
		expect(delays).toEqual([500, 1000, 2000, 4000]);
		const docs = archivedDocs(root, "file-slow-");
		const name = docs[0];
		if (!name) throw new Error("missing archived doc");
		expect(readFileSync(join(root, "tencent-docs", name), "utf8")).toContain("polled body");
	});

	it("stops polling once the total export budget is spent", async () => {
		const { agentDir, root } = setup({ fileIds: ["file-stuck"] });
		const delays: number[] = [];
		let clock = 0;
		let progressCalls = 0;
		const request: TencentDocsHttpRequest = async (url) => {
			const u = new URL(String(url));
			if (u.pathname.startsWith("/openapi/drive/v2/folders")) return json({ list: [], next: 0 });
			if (u.pathname.endsWith("/files/file-stuck/metadata")) return apiError(-1, "denied");
			if (u.pathname.includes("/document/v3/files/")) return apiError(-1, "need async export");
			if (u.pathname.endsWith("/async-export")) return json({ operationID: "op-2" });
			if (u.pathname.endsWith("/export-progress")) {
				progressCalls += 1;
				return json({ progress: 10 });
			}
			throw new Error(`unexpected request ${u.pathname}`);
		};

		const result = await syncTencentDocsArchive(agentDir, root, {
			request,
			sleep: async (ms) => {
				delays.push(ms);
				clock += ms;
			},
			now: () => clock,
		});

		expect(result).toMatchObject({ written: 0, skipped: 1, apiCalls: 11 });
		expect(progressCalls).toBe(7);
		expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 8000, 6500]);
		expect(delays.reduce((sum, ms) => sum + ms, 0)).toBe(30_000);
	});

	it("aborts the sync when the per-run API call budget is exhausted", async () => {
		const { agentDir, root } = setup({ folderIds: ["/"] });
		const exported: string[] = [];
		const request: TencentDocsHttpRequest = async (url, init) => {
			const u = new URL(String(url));
			if (u.pathname.startsWith("/openapi/drive/v2/folders")) {
				return json({
					list: ["d1", "d2", "d3"].map((id) => ({ ID: id, title: id, type: "doc" })),
					next: 0,
				});
			}
			if (u.pathname.includes("/document/v3/files/") && init.method === "GET") {
				exported.push(u.pathname);
				return json({ content: `body ${u.pathname}` });
			}
			throw new Error(`unexpected request ${init.method} ${u.pathname}`);
		};

		const result = await syncTencentDocsArchive(agentDir, root, { request, maxApiCalls: 3 });

		expect(result.written).toBe(2);
		expect(result.skipped).toBe(0);
		expect(result.apiCalls).toBe(3);
		expect(result.budgetExceeded).toBe(true);
		expect(result.note).toContain("预算中止");
		expect(result.note).toContain("写入 2 篇");
		expect(result.note).toContain("跳过 0 篇");
		expect(exported).toHaveLength(2);
	});

	it("exports sheets as xlsx and converts them to markdown tables", async () => {
		const { agentDir, root } = setup({ folderIds: ["/"] });
		const zip = new JSZip();
		zip.file(
			"xl/workbook.xml",
			'<?xml version="1.0" encoding="UTF-8"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="工作表1" sheetId="1" r:id="rId1"/></sheets></workbook>',
		);
		zip.file(
			"xl/_rels/workbook.xml.rels",
			'<?xml version="1.0" encoding="UTF-8"?><Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
		);
		zip.file(
			"xl/sharedStrings.xml",
			"<sst><si><t>编号</t></si><si><t>型号</t></si><si><t>购买时间</t></si><si><t>ZWDE0073</t></si><si><t>i7-12700H</t></si></sst>",
		);
		zip.file(
			"xl/styles.xml",
			'<styleSheet><numFmts count="1"><numFmt numFmtId="301" formatCode="yyyy/m/d;@"/></numFmts><cellXfs count="1"><xf numFmtId="301"/></cellXfs></styleSheet>',
		);
		zip.file(
			"xl/worksheets/sheet1.xml",
			'<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row><row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" s="0"><v>45562</v></c></row></sheetData></worksheet>',
		);
		const xlsx = await zip.generateAsync({ type: "nodebuffer" });
		let exportType = "";
		const request: TencentDocsHttpRequest = async (url, init) => {
			const u = new URL(String(url));
			if (u.pathname.startsWith("/openapi/drive/v2/folders")) {
				return json({
					list: [{ ID: "sheet-1", title: "Asset Sheet", type: "sheet", lastModifyTime: 1 }],
					next: 0,
				});
			}
			if (u.pathname.includes("/document/v3/files/")) throw new Error("sheet should skip v3 text export");
			if (u.pathname.endsWith("/async-export")) {
				const body = JSON.parse(String(init.body ?? "{}")) as { exportType?: string };
				exportType = body.exportType ?? "";
				return json({ operationID: "op-sheet" });
			}
			if (u.pathname.endsWith("/export-progress")) {
				return json({ progress: 100, url: "https://export.example.test/sheet.xlsx" });
			}
			if (u.host === "export.example.test") return binaryResponse(xlsx);
			throw new Error(`unexpected request ${init.method} ${u.pathname}`);
		};

		const result = await syncTencentDocsArchive(agentDir, root, { request });
		expect(result).toMatchObject({ written: 1, skipped: 0, apiCalls: 4 });
		expect(exportType).toBe("xlsx");
		const docs = archivedDocs(root, "Asset Sheet-");
		expect(docs).toHaveLength(1);
		const name = docs[0];
		if (!name) throw new Error("missing archived sheet");
		const content = readFileSync(join(root, "tencent-docs", name), "utf8");
		expect(content).toContain("## 工作表1");
		expect(content).toContain("| 编号 | 型号 | 购买时间 |");
		expect(content).toContain("| ZWDE0073 | i7-12700H | 2024-09-27 |");
	});

	it("extracts docx text when the async text export actually returns a ZIP buffer", async () => {
		const { agentDir, root } = setup({ folderIds: ["/"] });
		const zip = new JSZip();
		zip.file(
			"[Content_Types].xml",
			'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
		);
		zip.file(
			"_rels/.rels",
			'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
		);
		zip.file(
			"word/document.xml",
			'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Tencent docx body</w:t></w:r></w:p></w:body></w:document>',
		);
		const docx = await zip.generateAsync({ type: "nodebuffer" });
		const request: TencentDocsHttpRequest = async (url, init) => {
			const u = new URL(String(url));
			if (u.pathname.startsWith("/openapi/drive/v2/folders")) {
				return json({
					list: [{ ID: "doc-1", title: "Docx Thing", type: "doc", lastModifyTime: 1 }],
					next: 0,
				});
			}
			if (u.pathname.includes("/document/v3/files/")) return apiError(-1, "need async export");
			if (u.pathname.endsWith("/async-export")) {
				const body = JSON.parse(String(init.body ?? "{}")) as { exportType?: string };
				expect(body.exportType).toBe("text");
				return json({ operationID: "op-docx" });
			}
			if (u.pathname.endsWith("/export-progress")) {
				return json({ progress: 100, url: "https://export.example.test/doc.docx" });
			}
			if (u.host === "export.example.test") return binaryResponse(docx);
			throw new Error(`unexpected request ${init.method} ${u.pathname}`);
		};

		const result = await syncTencentDocsArchive(agentDir, root, { request });
		expect(result).toMatchObject({ written: 1, skipped: 0, apiCalls: 5 });
		const docs = archivedDocs(root, "Docx Thing-");
		expect(docs).toHaveLength(1);
		const name = docs[0];
		if (!name) throw new Error("missing archived doc");
		const content = readFileSync(join(root, "tencent-docs", name), "utf8");
		expect(content).toContain("Tencent docx body");
	});

	it("keeps the unchanged note when tencent docs is not configured", async () => {
		const names = ["TON_TENCENT_DOCS_CLIENT_ID", "TON_TENCENT_DOCS_OPEN_ID", "TON_TENCENT_DOCS_ACCESS_TOKEN"];
		const saved = names.map((name) => process.env[name]);
		for (const name of names) delete process.env[name];
		try {
			const agentDir = mkdtempSync(join(tmpdir(), "ton-tdocs-agent-"));
			const root = mkdtempSync(join(tmpdir(), "ton-tdocs-root-"));
			dirs.push(agentDir, root);
			const result = await syncTencentDocsArchive(agentDir, root);
			expect(result.note).toContain("腾讯文档未配置");
			expect(result.apiCalls).toBe(0);
			expect(result.budgetExceeded).toBe(false);
		} finally {
			names.forEach((name, index) => {
				const value = saved[index];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			});
		}
	});
});
