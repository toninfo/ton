import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expandTildePath } from "../../config.ts";
import { resolveConfigValue } from "../assistant/config-value.ts";
import { atomicWriteFile } from "../assistant/fs-atomic.ts";
import { getMemoryConfigPath, getMemoryDir, getMemoryLocalDir, getMemoryRepoDir } from "./paths.ts";
import type { MemoryConfig, MemoryRepoConfig, MemorySyncConfig } from "./types.ts";

const DEFAULT_SYNC: MemorySyncConfig = {
	pullBeforeWrite: true,
	autoCommit: true,
	push: true,
	failOpen: true,
};

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 只接受 https://github.com/<owner>/<repo>(.git)，拒绝带凭证的 URL。 */
export function validateGithubUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`memory.repo.url 不是合法 URL: ${raw}`);
	}
	if (url.protocol !== "https:") throw new Error("memory.repo.url 必须是 https://");
	if (url.hostname.toLowerCase() !== "github.com") throw new Error("memory.repo.url 只支持 github.com");
	if (url.username || url.password) throw new Error("memory.repo.url 不能包含账号或 token");
	const parts = url.pathname.replace(/^\/+|\/+$/g, "").split("/");
	if (parts.length !== 2 || !parts[0] || !parts[1]) {
		throw new Error("memory.repo.url 必须是 https://github.com/<owner>/<repo>[.git]");
	}
	return url.toString();
}

function parseRepo(raw: unknown, agentDir: string): MemoryRepoConfig | null {
	if (!isObject(raw)) return null;
	if (typeof raw.url !== "string" || !raw.url.trim()) return null;
	const url = validateGithubUrl(raw.url.trim());
	const branch = typeof raw.branch === "string" && raw.branch.trim() ? raw.branch.trim() : "main";
	const subdir = typeof raw.subdir === "string" && raw.subdir.trim() ? raw.subdir.trim() : "memory";
	const token = typeof raw.token === "string" && raw.token.trim() ? raw.token.trim() : undefined;
	return {
		provider: "github",
		url,
		branch,
		subdir,
		token,
		tokenValue: token ? resolveConfigValue(agentDir, token).value : undefined,
		tokenEnv: typeof raw.tokenEnv === "string" && raw.tokenEnv.trim() ? raw.tokenEnv.trim() : undefined,
		tokenFile: typeof raw.tokenFile === "string" && raw.tokenFile.trim() ? raw.tokenFile.trim() : undefined,
	};
}

function parseSync(raw: unknown): MemorySyncConfig {
	if (!isObject(raw)) return { ...DEFAULT_SYNC };
	return {
		pullBeforeWrite: raw.pullBeforeWrite !== false,
		autoCommit: raw.autoCommit !== false,
		push: raw.push !== false,
		failOpen: raw.failOpen !== false,
	};
}

export function loadMemoryConfig(agentDir: string): MemoryConfig {
	const path = getMemoryConfigPath(agentDir);
	if (!existsSync(path)) return { repo: null, sync: { ...DEFAULT_SYNC } };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isObject(raw)) return { repo: null, sync: { ...DEFAULT_SYNC } };
		const root =
			typeof raw.root === "string" && raw.root.trim() ? resolve(expandTildePath(raw.root.trim())) : undefined;
		return { root, repo: parseRepo(raw.repo, agentDir), sync: parseSync(raw.sync) };
	} catch {
		return { repo: null, sync: { ...DEFAULT_SYNC } };
	}
}

export function saveMemoryConfig(agentDir: string, config: MemoryConfig): void {
	mkdirSync(getMemoryDir(agentDir), { recursive: true });
	const { tokenValue: _tokenValue, ...repo } = config.repo ?? {};
	const payload = {
		...(config.root ? { root: config.root } : {}),
		repo: config.repo ? repo : null,
		sync: config.sync,
	};
	atomicWriteFile(getMemoryConfigPath(agentDir), `${JSON.stringify(payload, null, 2)}\n`);
}

/** token 只从环境变量或 600 文件读取；返回空串表示没有配置。 */
export function resolveMemoryToken(repo: MemoryRepoConfig | null): string {
	if (!repo) return "";
	if (repo.tokenValue) return repo.tokenValue;
	if (repo.tokenEnv) {
		const value = process.env[repo.tokenEnv];
		if (value?.trim()) return value.trim();
	}
	if (repo.tokenFile) {
		const path = resolve(expandTildePath(repo.tokenFile));
		try {
			return readFileSync(path, "utf8").trim();
		} catch {
			return "";
		}
	}
	return "";
}

/** 数据根目录：有仓库则 clone 的子目录，否则本地目录。 */
export function resolveMemoryRoot(agentDir: string, config: MemoryConfig): string {
	if (config.repo) return resolve(getMemoryRepoDir(agentDir), config.repo.subdir);
	if (config.root) return resolve(expandTildePath(config.root));
	return getMemoryLocalDir(agentDir);
}
