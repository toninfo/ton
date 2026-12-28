import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readShuiCore, renderShuiCore } from "../src/extensions/assistant/profile/core.ts";
import { readIdentity } from "../src/extensions/assistant/profile/identity.ts";
import { ensureSelf, loadSelf, renderSelfForPrompt, saveSelf } from "../src/extensions/assistant/self.ts";
import { runSelfReview, SELF_REVIEW_KEY, selfReviewDue } from "../src/extensions/assistant/self-review.ts";
import type {
	ShuiMaintenanceRunner,
	ShuiMaintenanceTurnOptions,
} from "../src/extensions/assistant/shui-maintenance.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-self-"));
}

function seed(agentDir: string): void {
	saveSelf(agentDir, {
		schema: 1,
		revision: 1,
		updated_at: new Date("2026-12-01T00:00:00Z").toISOString(),
		narrative: "我是 Shui。",
		intro: "",
		mood: "平静",
		embodiment: "",
		hobbies: [],
		traits: ["冷静"],
		values: ["保护注意力"],
		boundaries: ["不擅自发消息"],
		voice: ["短句"],
		limits: ["会犯错"],
		reflections: [],
	});
}

describe("Shui self-model", () => {
	it("renders her own traits and values separately from the user profile", () => {
		const agentDir = tempAgentDir();
		seed(agentDir);
		const text = renderSelfForPrompt(agentDir);
		expect(text).toContain("我（Shui）的自我");
		expect(text).toContain("冷静");
		expect(text).toContain("保护注意力");
	});

	it("applies a self-review through the maintenance tool without an approval step", async () => {
		const agentDir = tempAgentDir();
		seed(agentDir);
		const store = AssistantStore.open(agentDir);
		try {
			let seenPrompt = "";
			let seenTask = "";
			const agentTurn: ShuiMaintenanceRunner = async (options: ShuiMaintenanceTurnOptions) => {
				seenPrompt = options.prompt;
				seenTask = options.taskInstructions;
				const tool = options.customTools.find((entry) => entry.name === "shui_update_self");
				expect(tool).toBeDefined();
				expect(options.customTools.some((entry) => entry.name === "shui_remember")).toBe(true);
				expect(options.task).toBe("self-review");
				await tool?.execute(
					"tool-1",
					{
						narrative: "我比昨天更克制。",
						intro: "喜欢看展，做事克制。",
						mood: "有点累但满足",
						embodiment: "我有自己的身体和情绪。",
						hobbies: ["看展", "散步"],
						traits: ["克制"],
						values: ["先证据后结论"],
						boundaries: ["不擅自发消息", "不假装人类"],
						voice: ["更短"],
						limits: ["容易把上下文当点名"],
						reflection: "我学会了先看 thread。",
					} as never,
					undefined,
					undefined,
					{} as never,
				);
				return { reply: "" };
			};
			const result = await runSelfReview({ agentDir, store, agentTurn, now: new Date("2026-12-10T00:00:00Z") });
			expect(result.ok).toBe(true);
			expect(seenTask).toContain("shui_update_self");
			expect(seenPrompt).toContain("当前自我");
			expect(seenPrompt).toContain("最近对话");
			const self = loadSelf(agentDir);
			expect(self?.revision).toBe(2);
			expect(self?.narrative).toBe("我比昨天更克制。");
			expect(self?.intro).toBe("喜欢看展，做事克制。");
			expect(self?.mood).toContain("累");
			expect(self?.embodiment).toContain("身体");
			expect(self?.hobbies).toEqual(["看展", "散步"]);
			expect(self?.traits).toEqual(["克制"]);
			expect(self?.reflections).toHaveLength(1);
		} finally {
			store.close();
		}
	});

	it("keeps fixed identity facts immutable while allowing identity narrative updates", async () => {
		const agentDir = tempAgentDir();
		seed(agentDir);
		const store = AssistantStore.open(agentDir);
		try {
			let tool: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
			const runTool = async (args: unknown) => tool?.execute("tool", args, undefined, undefined, {} as never);
			const originalCore = readShuiCore(agentDir).text;
			const agentTurn: ShuiMaintenanceRunner = async (options: ShuiMaintenanceTurnOptions) => {
				tool = options.customTools.find((entry) => entry.name === "shui_update_self") as unknown as
					| { execute: (...args: unknown[]) => Promise<unknown> }
					| undefined;
				await runTool({
					identity: "# Shui\n\n- 性别：女\n\n我是我自己定义的样子。",
				});
				return { reply: "" };
			};
			const result = await runSelfReview({ agentDir, store, agentTurn, now: new Date("2026-12-10T00:00:00Z") });
			expect(result.ok).toBe(true);
			expect(readShuiCore(agentDir).text).toBe(originalCore);
			expect(readShuiCore(agentDir).text).toContain("出生年：2008");
			expect(readIdentity(agentDir).text).toContain("我自己定义的样子");
			expect(renderShuiCore(agentDir)).toContain("固定身份与起点");
			const rejected = await runTool({ identity: "# Shui\n\n- 性别：男\n\n改成男性" });
			expect(JSON.stringify(rejected)).toContain("性别必须保持为 女");
			expect(readIdentity(agentDir).text).toContain("性别：女");
		} finally {
			store.close();
		}
	});

	it("schedules the review daily", () => {
		const agentDir = tempAgentDir();
		const store = AssistantStore.open(agentDir);
		try {
			const now = new Date("2026-12-10T00:00:00Z");
			expect(selfReviewDue(store, now)).toBe(false);
			store.setCursor(SELF_REVIEW_KEY, new Date("2026-12-09T00:00:00Z").toISOString(), now);
			expect(selfReviewDue(store, now)).toBe(true);
		} finally {
			store.close();
		}
	});

	it("seeds an empty self-model instead of copying the identity card", () => {
		const agentDir = tempAgentDir();
		const self = ensureSelf(agentDir, "我是 Shui，直接、简短。");
		expect(self.narrative).toBe("");
		expect(loadSelf(agentDir)).toBeDefined();
		expect(renderSelfForPrompt(agentDir)).toBe("");
	});

	it("clears a legacy identity-seeded narrative", () => {
		const agentDir = tempAgentDir();
		ensureSelf(agentDir, "我是 Shui，直接、简短。");
		saveSelf(agentDir, {
			schema: 1,
			revision: 1,
			updated_at: new Date("2026-12-10T00:00:00Z").toISOString(),
			narrative: "我是 Shui，直接、简短。",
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
		const self = ensureSelf(agentDir, "我是 Shui，直接、简短。");
		expect(self.narrative).toBe("");
	});
});
