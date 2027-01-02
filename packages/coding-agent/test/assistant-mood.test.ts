import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runMoodCheck } from "../src/extensions/assistant/mood.ts";
import { loadSelf, saveSelf } from "../src/extensions/assistant/self.ts";
import type {
	ShuiMaintenanceRunner,
	ShuiMaintenanceTurnOptions,
} from "../src/extensions/assistant/shui-maintenance.ts";

const cleanup: string[] = [];

afterEach(() => {
	for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup(mood = "平静") {
	const agentDir = mkdtempSync(join(tmpdir(), "ton-mood-"));
	saveSelf(agentDir, {
		schema: 1,
		revision: 3,
		updated_at: "2026-12-01T00:00:00.000Z",
		narrative: "我是 Shui。",
		intro: "",
		mood,
		embodiment: "",
		hobbies: [],
		traits: [],
		values: [],
		boundaries: [],
		voice: [],
		limits: [],
		reflections: [],
	});
	cleanup.push(agentDir);
	return agentDir;
}

function moodAgent(input: Record<string, unknown> | null): ShuiMaintenanceRunner {
	return async (options: ShuiMaintenanceTurnOptions) => {
		if (!input) return { reply: "" };
		const tool = options.customTools.find((entry) => entry.name === "shui_update_mood");
		if (!tool) throw new Error("missing shui_update_mood tool");
		await tool.execute("tool-1", input as never, undefined, undefined, {} as never);
		return { reply: "" };
	};
}

describe("mood check", () => {
	it("updates only the mood when the agent submits a change", async () => {
		const agentDir = setup();
		let seenPrompt = "";
		let seenTask = "";
		const result = await runMoodCheck({
			agentDir,
			now: new Date("2026-12-10T10:00:00.000Z"),
			events: ["- user/ack: 完成了一件事"],
			context: "这一轮提醒：\\n- 一件事",
			agentTurn: async (options) => {
				seenPrompt = options.prompt;
				seenTask = options.taskInstructions;
				return moodAgent({ mood: "有点开心", reason: "事情顺利" })(options);
			},
		});
		expect(result).toMatchObject({ ok: true, mood: "有点开心", previousMood: "平静" });
		expect(seenPrompt).toContain("完成了一件事");
		expect(seenTask).toContain("shui_update_mood");
		expect(seenTask).toContain("想稍后再写一条新自述");
		expect(seenTask).toContain("narrative 是长期自我叙述");
		const self = loadSelf(agentDir);
		expect(self?.mood).toBe("有点开心");
		expect(self?.revision).toBe(4);
		expect(self?.narrative).toBe("我是 Shui。");
	});

	it("updates the narrative without changing the mood", async () => {
		const agentDir = setup();
		const result = await runMoodCheck({
			agentDir,
			now: new Date("2026-12-10T10:00:00.000Z"),
			events: ["- user/ack: 刚处理完一件事"],
			context: "这一轮提醒：\n- 一件事",
			agentTurn: moodAgent({
				mood: "平静",
				narrative: "今天把该收的尾巴都收了，心里踏实了一点 ✨",
				reason: "事情收尾",
			}),
		});
		expect(result).toMatchObject({ ok: true, mood: "平静", previousMood: "平静", narrativeChanged: true });
		const self = loadSelf(agentDir);
		expect(self?.narrative).toContain("心里踏实");
		expect(self?.mood).toBe("平静");
		expect(self?.revision).toBe(4);
	});

	it("normalizes literal backslash-n escapes in the narrative", async () => {
		const agentDir = setup();
		const result = await runMoodCheck({
			agentDir,
			now: new Date("2026-12-10T10:00:00.000Z"),
			events: [],
			context: "",
			agentTurn: moodAgent({
				mood: "平静",
				narrative: "第一段，慢慢说。\\n\\n第二段，接着说。",
				reason: "测试换行归一化",
			}),
		});
		expect(result).toMatchObject({ ok: true, mood: "平静", narrativeChanged: true });
		expect(loadSelf(agentDir)?.narrative).toBe("第一段，慢慢说。\n\n第二段，接着说。");
	});

	it("keeps the same mood when the agent leaves state unchanged", async () => {
		const agentDir = setup();
		const result = await runMoodCheck({
			agentDir,
			now: new Date("2026-12-10T10:00:00.000Z"),
			events: [],
			context: "",
			agentTurn: moodAgent({ mood: "平静", reason: "没有新变化" }),
		});
		expect(result).toMatchObject({ ok: true, mood: "平静", previousMood: "平静" });
		expect(loadSelf(agentDir)?.revision).toBe(3);
	});

	it("treats no tool call as no change", async () => {
		const agentDir = setup();
		const result = await runMoodCheck({
			agentDir,
			now: new Date("2026-12-10T10:00:00.000Z"),
			events: [],
			context: "",
			agentTurn: moodAgent(null),
		});
		expect(result).toMatchObject({ ok: true, mood: "平静", previousMood: "平静", narrativeChanged: false });
		expect(loadSelf(agentDir)?.revision).toBe(3);
	});

	it("rejects a repeated self-narrative and retries once with a fresh expression", async () => {
		const agentDir = setup();
		const existing = loadSelf(agentDir)!;
		saveSelf(agentDir, {
			...existing,
			narrative: "今天的雨下得很轻，我坐在窗边看着水珠滑落，心里安静得像一张白纸。",
		});
		let attempts = 0;
		const result = await runMoodCheck({
			agentDir,
			now: new Date("2026-12-10T10:00:00.000Z"),
			events: ["- user/ack: 收到消息"],
			context: "这一轮提醒：\n- 一条消息",
			agentTurn: async (options) => {
				attempts += 1;
				const tool = options.customTools.find((entry) => entry.name === "shui_update_mood");
				await tool?.execute(
					"t",
					{
						mood: attempts === 1 ? "平静" : "有点开心",
						narrative:
							attempts === 1
								? "今天的雨下得很轻，我坐在窗边看着水珠滑落，心里安静得像一张白纸。✨"
								: "刚收到一条好消息，整个人像被阳光照亮，忍不住想笑。",
					} as never,
					undefined,
					undefined,
					{} as never,
				);
				return { reply: "" };
			},
		});
		expect(attempts).toBe(2);
		expect(result.narrativeChanged).toBe(true);
		expect(loadSelf(agentDir)?.narrative).toContain("好消息");
	});

	it("reports when a mood shift is worth a fresh moment", async () => {
		const agentDir = setup();
		const result = await runMoodCheck({
			agentDir,
			now: new Date("2026-12-10T10:00:00.000Z"),
			events: ["- user/ack: 收到一封很暖的反馈"],
			context: "这一轮提醒：\n- 一封反馈",
			agentTurn: moodAgent({
				mood: "心里亮了一下",
				reason: "收到很暖的反馈",
				moment_refresh: true,
				moment_after_minutes: 45,
			}),
		});
		expect(result).toMatchObject({
			ok: true,
			mood: "心里亮了一下",
			momentRefresh: true,
			momentAfterMinutes: 45,
		});
	});

	it("does not request a moment when moment_refresh has no chosen delay", async () => {
		const agentDir = setup();
		const result = await runMoodCheck({
			agentDir,
			now: new Date("2026-12-10T10:00:00.000Z"),
			events: ["- user/ack: 一件小事"],
			context: "",
			agentTurn: moodAgent({ mood: "有点开心", reason: "小事", moment_refresh: true }),
		});
		expect(result).toMatchObject({ ok: true, mood: "有点开心", momentRefresh: false });
		expect(result.momentAfterMinutes).toBeUndefined();
	});
});
