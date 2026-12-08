import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanOcrText, runWechatOcr } from "../src/extensions/kb/wechat/ocr.ts";

function setup(config: Record<string, unknown>) {
	const agentDir = mkdtempSync(join(tmpdir(), "ton-ocr-agent-"));
	mkdirSync(join(agentDir, "kb"), { recursive: true });
	writeFileSync(join(agentDir, "kb", "ocr.json"), JSON.stringify(config), "utf8");
	const root = mkdtempSync(join(tmpdir(), "ton-ocr-archive-"));
	const images = join(root, "dm", "zhangsan__wxid_abc", "images");
	mkdirSync(images, { recursive: true });
	writeFileSync(join(images, "20261202_091500_abc123.jpg"), "fake-image-bytes", "utf8");
	return { agentDir, root, images };
}

const okFetch: typeof fetch = async () =>
	new Response(
		JSON.stringify({
			files: [{ content: { markdown: "# 发票\n\n金额 100\n金额 100\n![](data:image/png;base64,AAA)" } }],
		}),
		{
			status: 200,
			headers: { "content-type": "application/json" },
		},
	);

describe("wechat OCR", () => {
	it("cleans markdown noise and duplicate lines", () => {
		const text = cleanOcrText("![](data:image/png;base64,AAAA)\n# 发票\n金额 100\n金额 100\n---\n");
		expect(text).toContain("发票");
		expect(text.match(/金额 100/g)).toHaveLength(1);
	});

	it("writes OCR lines once and skips already processed images", async () => {
		const { agentDir, root } = setup({ enabled: true, baseUrl: "http://mock", limitPerRun: 5 });
		const first = await runWechatOcr(agentDir, root, { fetchImpl: okFetch });
		expect(first.processed).toBe(1);
		const dayFile = join(root, "dm", "zhangsan__wxid_abc", "text", "2026-12-02.md");
		expect(existsSync(dayFile)).toBe(true);
		const content = readFileSync(dayFile, "utf8");
		expect(content).toContain("[09:15:00] 图片OCR: [图片OCR] 20261202_091500_abc123.jpg:");
		expect(content).toContain("发票");
		const second = await runWechatOcr(agentDir, root, { fetchImpl: okFetch });
		expect(second.processed).toBe(0);
	});

	it("never rescans images that already failed three times", async () => {
		const { agentDir, root, images } = setup({ enabled: true, baseUrl: "http://mock", limitPerRun: 5 });
		const image = join(images, "20261202_091500_abc123.jpg");
		mkdirSync(join(agentDir, "kb"), { recursive: true });
		writeFileSync(
			join(agentDir, "kb", "ocr-failures.json"),
			JSON.stringify({ [image]: { attempts: 3, lastError: "missing", at: "2026-12-01T00:00:00Z" } }),
			"utf8",
		);
		let calls = 0;
		const countingFetch: typeof fetch = async (url, init) => {
			calls += 1;
			return okFetch(url, init);
		};
		const result = await runWechatOcr(agentDir, root, { fetchImpl: countingFetch });
		expect(calls).toBe(0);
		expect(result.processed).toBe(0);
	});

	it("does nothing when disabled", async () => {
		const { agentDir, root } = setup({ enabled: false, baseUrl: "http://mock" });
		const result = await runWechatOcr(agentDir, root, { fetchImpl: okFetch });
		expect(result.processed).toBe(0);
		expect(result.note).toContain("未启用");
	});
});
