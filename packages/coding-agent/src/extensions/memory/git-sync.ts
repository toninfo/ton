/**
 * 记忆仓库的 git 同步：写前 pull --rebase --autostash，写后只提交本次触及的路径并 push。
 * token 只经环境变量注入 git 的 http.extraheader，不写进 URL、不打印。
 * 所有失败由调用方按 failOpen 处理。
 */

import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { resolveMemoryToken } from "./config.ts";
import type { MemoryRepoConfig } from "./types.ts";

const exec = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 16 * 1024 * 1024;

function gitEnv(repo: MemoryRepoConfig): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	const token = resolveMemoryToken(repo);
	if (token) {
		const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
		env.GIT_CONFIG_COUNT = "1";
		env.GIT_CONFIG_KEY_0 = "http.extraheader";
		env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
	}
	return env;
}

async function git(args: string[], cwd: string, repo: MemoryRepoConfig): Promise<string> {
	const { stdout } = await exec("git", args, {
		cwd,
		env: gitEnv(repo),
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: MAX_BUFFER,
	});
	return stdout;
}

/**
 * clone 到本地目录（幂等）。MemoryStore 可能在首次 sync 前就建好了空的
 * `{open,doing,done,cancelled}`，直接 clone 会因目录非空失败：先克隆到临时目录再复制进来，
 * 已存在的本地记忆文件保留，克隆内容覆盖同名文件。
 */
export async function ensureRepo(dir: string, repo: MemoryRepoConfig): Promise<void> {
	if (existsSync(`${dir}/.git`)) return;
	mkdirSync(dirname(dir), { recursive: true });
	const tmp = `${dir}.clone-${process.pid}-${Date.now()}`;
	try {
		rmSync(tmp, { recursive: true, force: true });
	} catch {
		// 残留临时目录删不掉就换一个名字
	}
	await git(["clone", "--origin", "origin", "--branch", repo.branch, repo.url, tmp], dirname(dir), repo);
	// Windows 上复制 .git 常被文件锁/杀软拒绝：能 rename 就直接换入。
	let moved = false;
	if (existsSync(dir)) {
		const backup = `${dir}.pre-clone-${process.pid}-${Date.now()}`;
		try {
			renameSync(dir, backup);
			moved = true;
		} catch {
			// 保留原目录，退回复制
		}
	}
	try {
		if (moved) renameSync(tmp, dir);
		else cpSync(tmp, dir, { recursive: true, force: true });
	} finally {
		try {
			rmSync(tmp, { recursive: true, force: true });
		} catch {
			// Windows 偶发 EPERM，临时目录留着不影响使用
		}
	}
}

export async function pullRepo(dir: string, repo: MemoryRepoConfig): Promise<void> {
	await git(["pull", "--rebase", "--autostash", "origin", repo.branch], dir, repo);
}

/** 提交并推送指定路径；没有变更时返回 false。 */
export async function commitAndPush(
	dir: string,
	repo: MemoryRepoConfig,
	paths: string[],
	message: string,
): Promise<boolean> {
	if (paths.length === 0) return false;
	await git(["add", "--", ...paths], dir, repo);
	const status = await git(["diff", "--cached", "--name-only", "--", ...paths], dir, repo);
	if (!status.trim()) return false;
	await git(
		["-c", "user.name=ton", "-c", "user.email=ton@localhost", "commit", "-m", message, "--", ...paths],
		dir,
		repo,
	);
	await git(["push", "origin", `HEAD:${repo.branch}`], dir, repo);
	return true;
}

export function describeGitError(error: unknown): string {
	if (error instanceof Error) {
		const maybe = error as Error & { stderr?: string; stdout?: string };
		return (maybe.stderr || maybe.stdout || error.message).trim().slice(0, 500);
	}
	return String(error).slice(0, 500);
}
