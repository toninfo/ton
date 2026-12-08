import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { probeWechat, WECHAT_SERVER } from "../src/extensions/assistant/sources/wechat.ts";
import { saveKbConfig } from "../src/extensions/kb/config.ts";

function setup(): { agentDir: string; archive: string } {
	const agentDir = mkdtempSync(join(tmpdir(), "ton-assistant-wechat-"));
	const archive = mkdtempSync(join(tmpdir(), "ton-wechat-archive-"));
	const dm = join(archive, "dm", "zhangsan.张三__wxid_abc", "text");
	const quiet = join(archive, "dm", "lisi.李四__wxid_def", "text");
	mkdirSync(dm, { recursive: true });
	mkdirSync(quiet, { recursive: true });
	writeFileSync(join(dm, "2026-12-02.md"), ["[09:00:00] 我: 在吗", "[09:05:00] 张三: 等你回个话"].join("\n"), "utf8");
	writeFileSync(join(quiet, "2026-12-02.md"), ["[10:00:00] 李四: 好", "[10:01:00] 我: 收到"].join("\n"), "utf8");
	saveKbConfig(agentDir, {
		roots: [
			{
				id: "archive-wechat",
				path: archive,
				glob: ["dm/*/text/**/*.md", "group/*/text/**/*.md"],
				exclude: [],
				type: "wechat",
			},
		],
		embedding: null,
	});
	return { agentDir, archive };
}

describe("assistant wechat source", () => {
	it("reports sessions waiting for a reply", () => {
		const { agentDir } = setup();
		const snapshot = probeWechat(agentDir, new Date("2026-12-02T12:00:00"));
		expect(snapshot.ok).toBe(true);
		expect(snapshot.server).toBe(WECHAT_SERVER);
		expect(snapshot.scope).toEqual([{ stream: "wechat", complete: true, fresh: true }]);
		expect(snapshot.candidates).toHaveLength(1);
		const candidate = snapshot.candidates[0];
		expect(candidate?.itemKey).toContain("wxid_abc");
		expect(candidate?.context).toContain("等你回个话");
		expect((candidate?.payload.reply as { pending: number }).pending).toBe(1);
	});

	it("skips when no archive root is configured", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "ton-assistant-wechat-empty-"));
		const snapshot = probeWechat(agentDir, new Date());
		expect(snapshot.ok).toBe(true);
		expect(snapshot.skipped).toBe(true);
		expect(snapshot.candidates).toHaveLength(0);
	});
});
