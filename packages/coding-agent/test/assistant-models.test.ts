import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agnesKeyConfigured, DEFAULT_MODELS, loadModels, saveModels } from "../src/extensions/assistant/models.ts";
import {
	loadPortraitState,
	portraitDue,
	portraitMoodCooldownDue,
	savePortraitState,
} from "../src/extensions/assistant/portrait.ts";

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-models-"));
}

afterEach(() => {
	delete process.env.AGNES_API_KEY;
});

describe("assistant models", () => {
	it("uses Agnes defaults for the image models", () => {
		const agentDir = tempAgentDir();
		const models = loadModels(agentDir);
		expect(models.imageGen).toBe("agnes-image-2.1-flash");
		expect(models.imageEdit).toBe("agnes-image-2.0-flash");
		expect(models.portrait.maxDays).toBe(1);
	});

	it("saves and reloads triage/judge choices", () => {
		const agentDir = tempAgentDir();
		const models = loadModels(agentDir);
		models.triage = "qwen";
		models.judge = "deepseek-flash";
		saveModels(agentDir, models);
		const loaded = loadModels(agentDir);
		expect(loaded.triage).toBe("qwen");
		expect(loaded.judge).toBe("deepseek-flash");
	});

	it("reports a configured Agnes key without exposing it", () => {
		process.env.AGNES_API_KEY = "sk-test";
		expect(agnesKeyConfigured(tempAgentDir())).toBe(true);
	});

	it("cooldowns mood-triggered portrait refreshes without blocking the daily schedule", () => {
		const agentDir = tempAgentDir();
		savePortraitState(agentDir, {
			schema: 1,
			updated_at: "2026-12-28T00:00:00.000Z",
			latest_url: "https://example.com/a.png",
			mood: "平静",
			reason: "mood",
			look: "",
		});
		expect(portraitMoodCooldownDue(agentDir, new Date("2026-12-28T06:00:00.000Z"))).toBe(false);
		expect(portraitMoodCooldownDue(agentDir, new Date("2026-12-28T12:00:00.000Z"))).toBe(true);
		expect(portraitDue(agentDir, new Date("2026-12-29T00:01:00.000Z"))).toBe(true);
	});

	it("refreshes the fallback portrait on the next local day", () => {
		const agentDir = tempAgentDir();
		savePortraitState(agentDir, {
			schema: 1,
			updated_at: new Date(2026, 11, 9, 23, 30).toISOString(),
			latest_url: "https://example.com/a.png",
			mood: "平静",
			reason: "daily",
			look: "",
		});
		expect(portraitDue(agentDir, new Date(2026, 11, 9, 23, 59))).toBe(false);
		expect(portraitDue(agentDir, new Date(2026, 11, 10, 0, 1))).toBe(true);
	});

	it("never refreshes a portrait twice in the same day", () => {
		const agentDir = tempAgentDir();
		savePortraitState(agentDir, {
			schema: 1,
			updated_at: new Date(2026, 11, 10, 8, 0).toISOString(),
			latest_url: "https://example.com/a.png",
			mood: "平静",
			reason: "daily",
			look: "",
		});
		expect(portraitDue(agentDir, new Date(2026, 11, 10, 22, 0))).toBe(false);
	});

	it("refreshes a portrait after the maximum interval", () => {
		const agentDir = tempAgentDir();
		savePortraitState(agentDir, {
			schema: 1,
			updated_at: new Date("2026-12-01T00:00:00Z").toISOString(),
			latest_url: "https://example.com/a.png",
			mood: "平静",
			reason: "manual",
			look: "",
		});
		expect(portraitDue(agentDir, new Date("2026-12-09T00:00:00Z"))).toBe(true);
		expect(loadPortraitState(agentDir)?.mood).toBe("平静");
		expect(DEFAULT_MODELS.portrait.auto).toBe(true);
	});
});
