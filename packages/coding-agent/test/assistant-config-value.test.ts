import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { maskConfigValue, maskModels, resolveConfigValue } from "../src/extensions/assistant/config-value.ts";
import { loadKbConfig, saveKbConfig } from "../src/extensions/kb/config.ts";
import { loadJudgeConfig } from "../src/extensions/kb/wechat/judge-config.ts";
import { loadMemoryConfig, resolveMemoryToken, saveMemoryConfig } from "../src/extensions/memory/config.ts";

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
		const masked = maskModels(models as never);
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

describe("kb and memory key references", () => {
	it("resolves the memory token ref and never persists the resolved value", () => {
		const dir = setup();
		process.env.TON_MEM_TOKEN = "mem-secret";
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "memory", "config.json"),
				JSON.stringify({
					repo: {
						url: "https://github.com/example/memory",
						token: "env:TON_MEM_TOKEN",
					},
				}),
			);
			const config = loadMemoryConfig(dir);
			expect(config.repo?.tokenValue).toBe("mem-secret");
			expect(resolveMemoryToken(config.repo)).toBe("mem-secret");
			saveMemoryConfig(dir, config);
			const saved = JSON.parse(readFileSync(join(dir, "memory", "config.json"), "utf8")) as {
				repo: Record<string, unknown>;
			};
			expect(saved.repo.token).toBe("env:TON_MEM_TOKEN");
			expect(saved.repo.tokenValue).toBeUndefined();
		} finally {
			delete process.env.TON_MEM_TOKEN;
		}
	});

	it("resolves the KB embedding key ref and saves only the reference", () => {
		const dir = setup();
		process.env.TON_KB_KEY = "kb-secret";
		try {
			mkdirSync(join(dir, "kb"), { recursive: true });
			writeFileSync(
				join(dir, "kb", "config.json"),
				JSON.stringify({
					roots: [],
					embedding: {
						provider: "openai-compatible",
						model: "embed",
						baseUrl: "http://embed",
						apiKey: "env:TON_KB_KEY",
					},
				}),
			);
			const config = loadKbConfig(dir);
			expect(config.embedding?.apiKey).toBe("kb-secret");
			saveKbConfig(dir, config);
			const saved = JSON.parse(readFileSync(join(dir, "kb", "config.json"), "utf8")) as {
				embedding: Record<string, unknown>;
			};
			expect(saved.embedding.apiKey).toBe("env:TON_KB_KEY");
			expect(saved.embedding.apiKeyRef).toBeUndefined();
		} finally {
			delete process.env.TON_KB_KEY;
		}
	});
});
