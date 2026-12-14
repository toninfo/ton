import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { maskConfigValue, maskModels, resolveConfigValue } from "../src/extensions/assistant/config-value.ts";
import { loadJudgeConfig } from "../src/extensions/kb/wechat/judge-config.ts";

const dirs: string[] = [];

/** `${NAME}` without writing the placeholder literally (biome flags that in strings). */
function braced(name: string): string {
	return `\${${name}}`;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-config-value-"));
	dirs.push(dir);
	return dir;
}

describe("config value resolver", () => {
	it("resolves env, file, auth and interpolation", () => {
		const dir = setup();
		process.env.TON_TEST_KEY = "env-secret";
		try {
			expect(resolveConfigValue(dir, "env:TON_TEST_KEY")).toMatchObject({ value: "env-secret", source: "env" });
			writeFileSync(join(dir, "key.txt"), "file-secret\n");
			expect(resolveConfigValue(dir, "file:key.txt")).toMatchObject({ value: "file-secret", source: "file" });
			writeFileSync(join(dir, "auth.json"), JSON.stringify({ deepseek: { key: "auth-secret" } }));
			expect(resolveConfigValue(dir, "auth:deepseek")).toMatchObject({ value: "auth-secret", source: "auth" });
			expect(resolveConfigValue(dir, `Bearer ${braced("TON_TEST_KEY")}`)).toMatchObject({
				value: "Bearer env-secret",
				source: "env",
			});
			expect(resolveConfigValue(dir, "literal-secret")).toMatchObject({
				value: "literal-secret",
				source: "literal",
			});
		} finally {
			delete process.env.TON_TEST_KEY;
		}
	});

	it("reports missing env/file/auth targets instead of returning an empty key", () => {
		const dir = setup();
		expect(resolveConfigValue(dir, "env:TON_TEST_MISSING").error).toContain("TON_TEST_MISSING");
		expect(resolveConfigValue(dir, "file:nope.txt").error).toContain("nope.txt");
		writeFileSync(join(dir, "auth.json"), "{}");
		expect(resolveConfigValue(dir, "auth:missing").error).toContain("missing");
		expect(resolveConfigValue(dir, braced("TON_TEST_MISSING")).error).toContain("TON_TEST_MISSING");
	});

	it("masks literal secrets but keeps references readable", () => {
		expect(maskConfigValue("literal-secret")).toBe("***");
		expect(maskConfigValue("env:KEY")).toBe("env:KEY");
		expect(maskConfigValue("auth:deepseek")).toBe("auth:deepseek");
		expect(maskConfigValue("file:~/key")).toBe("file:~/key");
		const models = {
			triage: "t",
			judge: "j",
			imageGen: "g",
			imageEdit: "e",
			textModels: {
				t: { label: "T", baseUrl: "", model: "", runtime: "openai" as const, apiKey: "literal-secret" },
			},
			imageModels: { g: { label: "G", provider: "agnes" as const, baseUrl: "", model: "", apiKey: "env:KEY" } },
			portrait: { auto: true, maxDays: 1 },
		};
		const masked = maskModels(models);
		expect(masked.textModels.t.apiKey).toBe("***");
		expect(masked.imageModels.g.apiKey).toBe("env:KEY");
		// The original catalog is not mutated.
		expect(models.textModels.t.apiKey).toBe("literal-secret");
	});
});

describe("judge key precedence", () => {
	it("keeps the user's judge.json key when the model entry has none", () => {
		const dir = setup();
		mkdirSync(join(dir, "assistant"), { recursive: true });
		mkdirSync(join(dir, "kb"), { recursive: true });
		writeFileSync(join(dir, "judge-key.txt"), "user-key\n");
		writeFileSync(
			join(dir, "assistant", "models.json"),
			JSON.stringify({
				judge: "qwen",
				textModels: { qwen: { label: "Qwen", baseUrl: "http://judge", model: "qwen3" } },
			}),
		);
		writeFileSync(
			join(dir, "kb", "judge.json"),
			JSON.stringify({
				enabled: true,
				baseUrl: "http://judge",
				model: "judge-model",
				apiKeyFile: join(dir, "judge-key.txt"),
			}),
		);
		expect(loadJudgeConfig(dir).apiKey).toBe("user-key");
	});

	it("prefers the model entry key when both are configured", () => {
		const dir = setup();
		mkdirSync(join(dir, "assistant"), { recursive: true });
		mkdirSync(join(dir, "kb"), { recursive: true });
		writeFileSync(join(dir, "judge-key.txt"), "user-key\n");
		process.env.TON_JUDGE_MODEL_KEY = "model-key";
		try {
			writeFileSync(
				join(dir, "assistant", "models.json"),
				JSON.stringify({
					judge: "qwen",
					textModels: {
						qwen: { label: "Qwen", baseUrl: "http://judge", model: "qwen3", apiKey: "env:TON_JUDGE_MODEL_KEY" },
					},
				}),
			);
			writeFileSync(
				join(dir, "kb", "judge.json"),
				JSON.stringify({
					enabled: true,
					baseUrl: "http://judge",
					model: "judge-model",
					apiKeyFile: join(dir, "judge-key.txt"),
				}),
			);
			expect(loadJudgeConfig(dir).apiKey).toBe("model-key");
		} finally {
			delete process.env.TON_JUDGE_MODEL_KEY;
		}
	});
});
