import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listEvolutionSnapshots } from "../src/extensions/assistant/evolution-snapshots.ts";
import { buildMomentImagePrompt } from "../src/extensions/assistant/moment.ts";
import {
	buildOverviewPortraitPrompt,
	buildPortraitDirectionPrompt,
	buildPortraitPrompt,
} from "../src/extensions/assistant/portrait.ts";
import { renderShuiCore } from "../src/extensions/assistant/profile/core.ts";
import { writeIdentity } from "../src/extensions/assistant/profile/identity.ts";
import { loadSelf, saveSelf } from "../src/extensions/assistant/self.ts";
import { runSelfReview } from "../src/extensions/assistant/self-review.ts";
import { detectUserFeedback } from "../src/extensions/assistant/shui-feedback.ts";
import type { ShuiMaintenanceTurnOptions } from "../src/extensions/assistant/shui-maintenance.ts";
import { buildShuiAgentSystemPrompt } from "../src/extensions/assistant/shui-prompt.ts";
import { createShuiUpdateSelfTool } from "../src/extensions/assistant/shui-self-tools.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-prompt-invariants-"));
	dirs.push(dir);
	return dir;
}

describe("assistant prompt invariants", () => {
	it("keeps fixed identity facts while exposing chat self-evolution tools", () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		const prompt = buildShuiAgentSystemPrompt({ agentDir: dir, now });
		expect(prompt).toContain("固定身份与起点");
		expect(prompt).toContain("出生年");
		expect(prompt).toContain("这些事实不可更改");
		expect(prompt).not.toContain("固定起点（不可更改）");
		expect(prompt).toContain("shui_update_self");
		expect(prompt).toContain("archive-agents");
		expect(prompt).toContain("不要拿旧数据当现状");
		expect(renderShuiCore(dir)).toContain("固定身份与起点");
		expect(renderShuiCore(dir)).toMatch(/年龄：\d+ 岁/);
	});

	it("includes identity, reflections and moments in self-review and allows goals", async () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			saveSelf(dir, {
				schema: 1,
				revision: 2,
				updated_at: new Date("2026-12-27T00:00:00Z").toISOString(),
				narrative: "我是 Shui。",
				intro: "",
				mood: "平静",
				embodiment: "",
				hobbies: [],
				traits: [],
				values: [],
				boundaries: [],
				voice: [],
				limits: [],
				goals: ["持续成长"],
				reflections: [{ at: "2026-12-27T00:00:00Z", text: "我学到了先查再答" }],
			});
			let seenPrompt = "";
			let seenTask = "";
			await runSelfReview({
				agentDir: dir,
				store,
				now: new Date("2026-12-28T10:00:00Z"),
				agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
					seenPrompt = options.prompt;
					seenTask = options.taskInstructions;
					const tool = options.customTools.find((entry) => entry.name === "shui_update_self");
					await tool?.execute("t", { goals: ["成为更可靠的特助"] } as never, undefined, undefined, {} as never);
					return { reply: "" };
				},
			});
			expect(seenPrompt).toContain("固定身份事实");
			expect(seenPrompt).toContain("当前身份设定");
			expect(seenPrompt).toContain("我学到了先查再答");
			expect(seenPrompt).toContain("最近形象日记与留言");
			expect(seenPrompt).toContain("最近行为数据（镜子，不是评分）");
			expect(seenTask).toContain("固定身份事实不可改写");
			expect(seenTask).toContain("goals");
			expect(loadSelf(dir)?.goals).toEqual(["成为更可靠的特助"]);
		} finally {
			store.close();
		}
	});

	it("lets daily self-review update its intro and records the change time", async () => {
		const dir = setup();
		const store = AssistantStore.open(dir);
		try {
			saveSelf(dir, {
				schema: 1,
				revision: 3,
				updated_at: new Date("2026-12-20T00:00:00Z").toISOString(),
				narrative: "我是 Shui。",
				intro: "旧版自我介绍。",
				intro_updated_at: new Date("2026-12-20T00:00:00Z").toISOString(),
				mood: "平静",
				embodiment: "",
				hobbies: [],
				traits: [],
				values: [],
				boundaries: [],
				voice: [],
				limits: [],
				reflections: [],
			});
			let seenPrompt = "";
			let seenTask = "";
			await runSelfReview({
				agentDir: dir,
				store,
				now: new Date("2026-12-28T10:00:00Z"),
				agentTurn: async (options: ShuiMaintenanceTurnOptions) => {
					seenPrompt = options.prompt;
					seenTask = options.taskInstructions;
					const tool = options.customTools.find((entry) => entry.name === "shui_update_self");
					await tool?.execute("t", { intro: "新版自我介绍。" } as never, undefined, undefined, {} as never);
					return { reply: "" };
				},
			});
			expect(seenPrompt).toContain("8 天前更新");
			expect(seenTask).toContain("intro 是你的个人介绍");
			const self = loadSelf(dir);
			expect(self?.intro).toBe("新版自我介绍。");
			expect(Date.parse(self?.intro_updated_at ?? "")).toBeGreaterThan(Date.parse("2026-12-20T00:00:00Z"));
		} finally {
			store.close();
		}
	});

	it("gives portrait direction the current self, identity and recent events", () => {
		const dir = setup();
		const now = new Date("2026-12-28T10:00:00Z");
		saveSelf(dir, {
			schema: 1,
			revision: 2,
			updated_at: now.toISOString(),
			narrative: "我是 Shui。",
			intro: "",
			mood: "平静",
			embodiment: "我喜欢穿宽松的深色衣服，最近想换个短发。",
			current_focus: "在琢磨怎么把旧照片整理成相册。",
			hobbies: ["散步"],
			traits: ["直接"],
			values: ["先查再答"],
			boundaries: [],
			voice: [],
			limits: [],
			reflections: [],
		});
		writeIdentity(dir, "# Shui\n\n## 我是谁\n喜欢安静和旧书店。\n");
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(
			join(dir, "assistant", "chat.json"),
			JSON.stringify({
				schema: 1,
				messages: [{ id: "c1", at: now.toISOString(), author: "user", text: "周末去旧书店逛逛吧" }],
			}),
		);
		writeFileSync(
			join(dir, "assistant", "moment.json"),
			JSON.stringify({
				schema: 1,
				updated_at: now.toISOString(),
				duty: "off",
				activity: "在窗边翻相册",
				mood: "平静",
				narrative: "旧照片摊了一桌。",
				scene: "窗边木桌和下午的光",
				outfit: "米白色针织开衫",
			}),
		);
		const prompt = buildPortraitDirectionPrompt(dir, now, "平静", "上次穿了米色外套");
		expect(prompt).toContain("宽松的深色衣服");
		expect(prompt).toContain("旧书店");
		expect(prompt).toContain("旧照片");
		expect(prompt).toContain("周末去旧书店逛逛吧");
		expect(prompt).toContain("上次穿了米色外套");
		expect(prompt).toContain("米白色针织开衫");
		expect(prompt).toContain("窗边木桌和下午的光");
	});

	it("preserves face identity in portraits/moments while leaving styling free", () => {
		const dir = setup();
		const portrait = buildPortraitPrompt(dir);
		expect(portrait).toContain("canonical base face identity reference");
		expect(portrait).toContain("Fixed identity facts");
		expect(portrait).toContain("face transplant");
		expect(portrait).not.toContain("Half-body portrait.");
		expect(portrait).not.toContain("Dark background.");
		expect(buildOverviewPortraitPrompt(dir)).toContain("canonical base face identity reference");
		const moment = buildMomentImagePrompt("窗边", {
			name: "Shui",
			ageText: "18 岁",
			gender: "女",
			birthYear: "2008",
		});
		expect(moment).toContain("canonical base face identity reference");
		expect(moment).toContain("no face transplant");
		expect(moment).not.toContain("Clothing continuity");
	});

	it("detects feedback phrases and exposes self-update tool with fixed-fact validation", async () => {
		expect(detectUserFeedback("啥好了?")).toBe(true);
		expect(detectUserFeedback("别老找我确认")).toBe(true);
		expect(detectUserFeedback("在吗")).toBe(false);
		const dir = setup();
		saveSelf(dir, {
			schema: 1,
			revision: 1,
			updated_at: new Date().toISOString(),
			narrative: "",
			intro: "",
			mood: "平静",
			embodiment: "",
			hobbies: [],
			traits: [],
			values: [],
			boundaries: [],
			voice: [],
			limits: [],
			reflections: [],
		});
		const tool = createShuiUpdateSelfTool(dir);
		const bad = await tool.execute(
			"t",
			{ identity: "# Shui\n\n性别：男" } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(JSON.stringify(bad)).toContain("性别必须保持为 女");
		const good = await tool.execute("t", { goals: ["写好代码"] } as never, undefined, undefined, {} as never);
		expect(JSON.stringify(good)).toContain("已更新自我模型");
		expect(loadSelf(dir)?.goals).toEqual(["写好代码"]);
		expect(listEvolutionSnapshots(dir, "self").length).toBeGreaterThan(0);
	});
});
