/**
 * Git 采集器：把配置的在线仓库 clone/pull 到 <归档根>/git/<name>/。
 * 内容只落在归档根下；.git 保留供增量 pull，KB 索引会跳过 .git。
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { loadCollectorConfig } from "../../collector/config.ts";
import { loadMemoryConfig, resolveMemoryToken } from "../../memory/config.ts";
import { type GitRepoEntry, loadCollectorsConfig } from "./collectors-config.ts";
import { ensureArchiveLayout } from "./layout.ts";

export interface GitSyncResult {
	archiveRoot: string;
	gitDir: string;
	written: number;
	skipped: number;
	ok: boolean;
	repos: string[];
	note: string;
}

function runGit(
	args: string[],
	cwd?: string,
	env?: NodeJS.ProcessEnv,
): { ok: boolean; stdout: string; stderr: string } {
	const result = spawnSync("git", args, {
		cwd,
		env: env ?? process.env,
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	return {
		ok: result.status === 0,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? (result.error ? result.error.message : ""),
	};
}

function safeRepoName(entry: GitRepoEntry): string {
	if (entry.name?.trim()) {
		return entry.name
			.trim()
			.replace(/[\\/:*?"<>|\s]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 80);
	}
	const source = (entry.url || "repo").trim();
	const base = basename(source.replace(/\.git$/i, ""));
	return (
		base
			.replace(/[\\/:*?"<>|\s]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 80) || "repo"
	);
}

function resolveSource(entry: GitRepoEntry): string | undefined {
	// 配置会随 fleet 同步到另一台机器；本地路径在 Windows/Linux 间没有意义。
	// 只接受在线 URL（https/ssh/file 仅测试用），由各节点自行 clone 到归档根。
	const url = entry.url?.trim();
	return url || undefined;
}

/** 同名仓库（例如两个 org 下都叫 notes）分目录，避免互相 fetch 到对方 origin。 */
function uniqueRepoName(base: string, used: Set<string>): string {
	let candidate = base;
	let n = 2;
	while (used.has(candidate.toLowerCase())) {
		candidate = `${base}-${n}`;
		n += 1;
	}
	used.add(candidate.toLowerCase());
	return candidate;
}

function sameSource(existing: string, configured: string): boolean {
	const norm = (value: string) =>
		value
			.trim()
			.replace(/\/+$/, "")
			.replace(/\.git$/i, "");
	return norm(existing) === norm(configured);
}

function gitEnv(agentDir: string, source: string, proxy: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	if (proxy) {
		for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
			env[key] = proxy;
		}
	}
	// GitHub token 只经环境变量注入，不写 URL、不进日志；同 memory 仓库的 token。
	if (/^https:\/\/github\.com\//i.test(source)) {
		const token = resolveMemoryToken(loadMemoryConfig(agentDir).repo);
		if (token) {
			const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
			env.GIT_CONFIG_COUNT = "1";
			env.GIT_CONFIG_KEY_0 = "http.extraheader";
			env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
		}
	}
	return env;
}

function syncOneRepo(
	gitRoot: string,
	entry: GitRepoEntry,
	used: Set<string>,
	agentDir: string,
	proxy: string,
): { ok: boolean; name: string; action: string; error?: string } {
	const source = resolveSource(entry);
	const name = uniqueRepoName(safeRepoName(entry), used);
	if (!source) {
		return { ok: false, name, action: "skip", error: "缺少仓库 URL（本地路径不再支持）" };
	}
	const dest = join(gitRoot, name);
	const branch = entry.branch?.trim();
	const env = gitEnv(agentDir, source, proxy);

	if (existsSync(join(dest, ".git"))) {
		const origin = runGit(["remote", "get-url", "origin"], dest, env);
		if (origin.ok && !sameSource(origin.stdout, source)) {
			return {
				ok: false,
				name,
				action: "remote",
				error: `目标目录已存在其他仓库（origin=${origin.stdout.trim()}），请改名或删除后重试`,
			};
		}
		const fetch = runGit(["fetch", "--all", "--prune"], dest, env);
		if (!fetch.ok) return { ok: false, name, action: "fetch", error: fetch.stderr.slice(0, 300) };
		if (branch) {
			const checkout = runGit(["checkout", branch], dest, env);
			if (!checkout.ok) return { ok: false, name, action: "checkout", error: checkout.stderr.slice(0, 300) };
			const pull = runGit(["pull", "--rebase", "--autostash", "origin", branch], dest, env);
			if (!pull.ok) {
				const pullHead = runGit(["pull", "--rebase", "--autostash"], dest, env);
				if (!pullHead.ok) return { ok: false, name, action: "pull", error: pull.stderr.slice(0, 300) };
			}
		} else {
			const pull = runGit(["pull", "--rebase", "--autostash"], dest, env);
			if (!pull.ok) return { ok: false, name, action: "pull", error: pull.stderr.slice(0, 300) };
		}
		return { ok: true, name, action: "updated" };
	}

	mkdirSync(gitRoot, { recursive: true });
	const clone = runGit(
		["clone", "--depth", "1", ...(branch ? ["--branch", branch] : []), source, dest],
		undefined,
		env,
	);
	if (!clone.ok) return { ok: false, name, action: "clone", error: clone.stderr.slice(0, 300) };
	return { ok: true, name, action: "cloned" };
}

export async function syncGitArchive(agentDir: string, rawRoot?: string): Promise<GitSyncResult> {
	const layout = ensureArchiveLayout(agentDir, rawRoot);
	const gitDir = layout.slots.git;
	mkdirSync(gitDir, { recursive: true });

	const repos = loadCollectorsConfig(agentDir).git?.repos || [];
	if (repos.length === 0) {
		return {
			archiveRoot: layout.root,
			gitDir,
			written: 0,
			skipped: 0,
			ok: true,
			repos: [],
			note: "Git 未配置。在 collectors.json 设 git.repos: [{ url }] 或 [{ path }]。",
		};
	}

	const which = runGit(["--version"]);
	if (!which.ok) {
		return {
			archiveRoot: layout.root,
			gitDir,
			written: 0,
			skipped: repos.length,
			ok: false,
			repos: [],
			note: "本机没有 git，无法同步仓库。",
		};
	}

	let written = 0;
	let skipped = 0;
	const names: string[] = [];
	const errors: string[] = [];
	const used = new Set<string>();
	const proxy = loadCollectorConfig(agentDir).proxy;
	for (const entry of repos) {
		const result = syncOneRepo(gitDir, entry, used, agentDir, proxy);
		names.push(result.name);
		if (result.ok) {
			written += 1; // cloned 与 updated 都算同步成功
		} else {
			skipped += 1;
			errors.push(`${result.name}: ${result.error || result.action}`);
		}
	}

	writeFileSync(
		join(gitDir, ".repos-source.json"),
		`${JSON.stringify({ syncedAt: new Date().toISOString(), repos: names, errors }, null, 2)}\n`,
		"utf8",
	);

	const note =
		errors.length === 0
			? `Git 已同步 ${written} 个仓库到 ${gitDir}`
			: `Git 同步完成 ${written} 个，失败 ${skipped}：${errors.join("；")}`;

	return {
		archiveRoot: layout.root,
		gitDir,
		written,
		skipped,
		ok: errors.length === 0,
		repos: names,
		note,
	};
}
