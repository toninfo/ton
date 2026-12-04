/**
 * GitHub Actions failure mail source: turn recent "Run failed" notifications into P1 items.
 * The mail archive is already collected by the KB collector; this source only reads its Markdown.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expandTildePath } from "../../../config.ts";
import { loadArchiveRoot } from "../../kb/archive/layout.ts";
import type { AssistantSettings, Candidate, ScopeEntry, SourceSnapshot } from "../types.ts";
import { clip } from "../util.ts";

export const MAIL_SERVER = "ton-mail";
const LOOKBACK_MS = 48 * 3600_000;

interface MailRow {
	path: string;
	subject: string;
	date: Date;
	body: string;
}

function listMarkdownFiles(root: string, depth = 0): string[] {
	if (depth > 4 || !existsSync(root)) return [];
	const out: string[] = [];
	let entries: string[];
	try {
		entries = readdirSync(root);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (name === ".state" || name === "node_modules" || name === ".git") continue;
		const abs = join(root, name);
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(abs);
		} catch {
			continue;
		}
		if (st.isDirectory()) out.push(...listMarkdownFiles(abs, depth + 1));
		else if (st.isFile() && name.endsWith(".md")) out.push(abs);
	}
	return out;
}

function parseMail(path: string): MailRow | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	const subject = /^subject:\s*"?(.*?)"?\s*$/m.exec(text)?.[1]?.trim() ?? "";
	const dateRaw = /^date:\s*"?(.*?)"?\s*$/m.exec(text)?.[1]?.trim() ?? "";
	const date = new Date(dateRaw);
	if (!subject || Number.isNaN(date.getTime())) return undefined;
	const body = text.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
	return { path, subject, date, body };
}

function normalizeGitHubRepo(url: string): string {
	let value = url.trim().replace(/\.git$/i, "");
	value = value.replace(/^git@github\.com:/i, "github.com/");
	value = value.replace(/^ssh:\/\/git@github\.com\//i, "github.com/");
	value = value.replace(/^https?:\/\/github\.com\//i, "github.com/");
	const index = value.toLowerCase().indexOf("github.com/");
	return index >= 0 ? value.slice(index + "github.com/".length).toLowerCase() : "";
}

function findRepoRoot(roots: readonly string[], repo: string): string | undefined {
	const wanted = repo.toLowerCase();
	const seen = new Set<string>();
	const walk = (dir: string, depth: number): string | undefined => {
		if (depth > 3 || !existsSync(dir)) return undefined;
		let real = dir;
		try {
			real = statSync(dir).isDirectory() ? dir : "";
		} catch {
			return undefined;
		}
		if (!real || seen.has(real)) return undefined;
		seen.add(real);
		if (existsSync(join(dir, ".git"))) {
			const result = spawnSync("git", ["remote", "get-url", "origin"], {
				cwd: dir,
				encoding: "utf8",
				timeout: 3000,
				maxBuffer: 1024 * 1024,
			});
			if (result.status === 0 && normalizeGitHubRepo(result.stdout) === wanted) return dir;
		}
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return undefined;
		}
		for (const name of entries) {
			if (name.startsWith(".") || name === "node_modules") continue;
			const abs = join(dir, name);
			try {
				if (!statSync(abs).isDirectory()) continue;
			} catch {
				continue;
			}
			const found = walk(abs, depth + 1);
			if (found) return found;
		}
		return undefined;
	};
	for (const raw of roots) {
		if (!raw.trim()) continue;
		const root = expandTildePath(raw.trim());
		const found = walk(root, 0);
		if (found) return found;
	}
	return undefined;
}

export function probeMail(agentDir: string, now: Date, settings: AssistantSettings): SourceSnapshot {
	const started = Date.now();
	const archiveRoot = loadArchiveRoot(agentDir);
	if (!archiveRoot) {
		return {
			server: MAIL_SERVER,
			kind: "mail",
			ok: true,
			skipped: true,
			ms: Date.now() - started,
			scope: [],
			candidates: [],
		};
	}
	const emailRoot = join(archiveRoot, "email");
	const since = now.getTime() - LOOKBACK_MS;
	const latest = new Map<string, MailRow>();
	try {
		for (const path of listMarkdownFiles(emailRoot)) {
			const mail = parseMail(path);
			if (!mail || mail.date.getTime() < since) continue;
			const match =
				/^\[([^\]]+\/[^\]]+)\]\s*(?:\[Run\]\s*\[failed\]|Run failed):\s*(.+?)\s*-\s*(\S+)\s*\(([0-9a-f]{7,40})\)/i.exec(
					mail.subject,
				);
			if (!match) continue;
			const [, repo, workflow, branch] = match;
			const key = `${repo!.toLowerCase()}|${workflow}|${branch}`;
			const previous = latest.get(key);
			if (!previous || previous.date < mail.date) latest.set(key, mail);
		}

		const repoRoots = settings.repoRoots ?? [];
		const candidates: Candidate[] = [];
		for (const mail of latest.values()) {
			const match =
				/^\[([^\]]+\/[^\]]+)\]\s*(?:\[Run\]\s*\[failed\]|Run failed):\s*(.+?)\s*-\s*(\S+)\s*\(([0-9a-f]{7,40})\)/i.exec(
					mail.subject,
				);
			if (!match) continue;
			const [, repo, workflow, branch, sha] = match;
			const repoRoot = findRepoRoot(repoRoots, repo!);
			candidates.push({
				id: "",
				server: MAIL_SERVER,
				stream: "mail",
				itemKey: `github-actions:${repo!.toLowerCase()}:${workflow}:${branch}:${sha}`,
				title: clip(`修复 CI：${repo} ${workflow} (${sha!.slice(0, 7)})`, 120),
				context: clip(`${mail.subject}\n\n${mail.body}`, 1000),
				urgencyHint: "P1",
				observedAt: mail.date.toISOString(),
				suggested: "none",
				direct: true,
				payload: {
					origin: "github-actions",
					repo,
					workflow,
					branch,
					sha,
					repoRoot,
					repoRoots,
					path: mail.path,
					observedAt: mail.date.toISOString(),
					why: repoRoot
						? `GitHub Actions ${workflow} 在 ${branch}@${sha!.slice(0, 7)} 失败；仓库 ${repoRoot}`
						: `GitHub Actions ${workflow} 在 ${branch}@${sha!.slice(0, 7)} 失败；未找到匹配的本地仓库`,
				},
			});
		}
		const scope: ScopeEntry[] = [{ stream: "mail", complete: true, fresh: true }];
		return { server: MAIL_SERVER, kind: "mail", ok: true, ms: Date.now() - started, scope, candidates };
	} catch (error) {
		return {
			server: MAIL_SERVER,
			kind: "mail",
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			ms: Date.now() - started,
			scope: [],
			candidates: [],
		};
	}
}
