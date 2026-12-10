import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeWechat } from "../src/extensions/assistant/sources/wechat.ts";

const cleanup: string[] = [];

afterEach(() => {
	delete process.env.TON_WECHAT_ARCHIVE;
	for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup() {
	const root = mkdtempSync(join(tmpdir(), "ton-wechat-source-"));
	const textDir = join(root, "group", "群_room123@chatroom__room123@chatroom", "text");
	mkdirSync(textDir, { recursive: true });
	writeFileSync(
		join(textDir, "2026-12-09.md"),
		["[09:59:00] self_account: 早", "[10:00:00] wxid_alice: 早上好", "[10:01:00] wxid_alice: 这是咱学校吗？"].join("\n"),
		"utf8",
	);
	const agentDir = mkdtempSync(join(tmpdir(), "ton-wechat-agent-"));
	mkdirSync(join(agentDir, "kb"), { recursive: true });
	writeFileSync(
		join(agentDir, "kb", "wechat-names.json"),
		JSON.stringify({ names: { "room123@chatroom": "测试群", wxid_alice: "测试联系人", self_account: "Silen" } }),
		"utf8",
	);
	writeFileSync(join(agentDir, "kb", "wechat.json"), JSON.stringify({ selfIds: ["self_account"] }), "utf8");
	process.env.TON_WECHAT_ARCHIVE = root;
	cleanup.push(root, agentDir);
	return agentDir;
}

describe("wechat assistant source", () => {
	it("uses group and sender display names and carries the thread", () => {
		const snapshot = probeWechat(setup(), new Date("2026-12-09T12:00:00Z"));
		expect(snapshot.ok).toBe(true);
		const item = snapshot.candidates[0];
		expect(item?.title).toBe("回复群聊「测试群」");
		expect(item?.context).toBe("测试联系人: 这是咱学校吗？");
		const reply = item?.payload.reply as {
			sender?: string;
			text?: string;
			pending?: Array<{ sender?: string; text?: string }>;
		};
		expect(reply.sender).toBe("测试联系人");
		expect(reply.text).toBe("这是咱学校吗？");
		expect(reply.pending?.map((line) => `${line.sender}: ${line.text}`)).toEqual([
			"测试联系人: 早上好",
			"测试联系人: 这是咱学校吗？",
		]);
	});
});
