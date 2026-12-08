/**
 * Match an external repository (a GitHub `owner/name`) to a local checkout.
 *
 * Exact matching is deliberate: a directory called `ton` is not evidence that it is `toninfo/ton`.
 * The remote URL is the only reliable link, so configured roots are walked and each `.git` is asked
 * for its origin. Workspace entries can pre-map a remote to a path without a walk.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { expandTildePath } from "../../config.ts";

export interface WorkspaceConfig {
	name?: string;
	path: string;
	remotes: string[];
	keywords: string[];
}

/** `git@github.com:Owner/Repo.git` / `https://github.com/Owner/Repo` / `owner/repo` → `owner/repo`. */
export function normalizeGitHubRepo(url: string): string {
	let value = url.trim().replace(/\.git$/i, "");
	value = value.replace(/^git@github\.com:/i, "github.com/");
	value = value.replace(/^ssh:\/\/git@github\.com\//i, "github.com/");
	value = value.replace(/^https?:\/\/github\.com\//i, "github.com/");
	const index = value.toLowerCase().indexOf("github.com/");
	if (index >= 0) return value.slice(index + "github.com/".length).toLowerCase();
	// Bare `owner/repo` is how mail payloads and workspace remotes are written.
	return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) ? value.toLowerCase() : "";
}

function originOf(dir: string): string | undefined {
	const result = spawnSync("git", ["remote", "get-url", "origin"], {
		cwd: dir,
		encoding: "utf8",
		timeout: 3000,
		maxBuffer: 1024 * 1024,
	});
	return result.status === 0 ? result.stdout : undefined;
}

/** Walk configured roots (depth 3) and return the checkout whose `origin` is exactly `repo`. */
export function findRepoRoot(roots: readonly string[], repo: string): string | undefined {
	const wanted = repo.toLowerCase();
	const seen = new Set<string>();
	const walk = (dir: string, depth: number): string | undefined => {
		if (depth > 3 || !existsSync(dir)) return undefined;
		let isDir = false;
		try {
			isDir = statSync(dir).isDirectory();
		} catch {
			return undefined;
		}
		if (!isDir || seen.has(dir)) return undefined;
		seen.add(dir);
		if (existsSync(join(dir, ".git"))) {
			const origin = originOf(dir);
			if (origin && normalizeGitHubRepo(origin) === wanted) return dir;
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
		const found = walk(expandTildePath(raw.trim()), 0);
		if (found) return found;
	}
	return undefined;
}

export interface ResolvedWorkspace {
	path: string;
	name?: string;
	/** How it was found, so the prompt can explain the evidence. */
	how: "payload" | "remote" | "root" | "keyword";
}

/**
 * Resolve the checkout an item belongs to. Order: a payload-supplied path, an explicit workspace
 * whose remote matches, a configured root walk, then a keyword match (low confidence, still shown
 * as a hint rather than a hard target).
 */
export function resolveWorkspace(
	settings: { workspaces: readonly WorkspaceConfig[]; repoRoots: readonly string[] },
	payload: Record<string, unknown>,
	text: string,
): ResolvedWorkspace | undefined {
	const payloadRoot = typeof payload.repoRoot === "string" ? payload.repoRoot.trim() : "";
	if (payloadRoot && existsSync(payloadRoot)) return { path: payloadRoot, how: "payload" };
	const repo = typeof payload.repo === "string" ? normalizeGitHubRepo(payload.repo) : "";
	if (!repo) return undefined;
	for (const entry of settings.workspaces) {
		const path = expandTildePath(entry.path);
		if (entry.remotes.some((remote) => normalizeGitHubRepo(remote) === repo) && existsSync(path)) {
			return { path, name: entry.name, how: "remote" };
		}
	}
	const found = findRepoRoot(settings.repoRoots, repo);
	if (found) return { path: found, how: "root" };
	const haystack = text.toLowerCase();
	let best: { entry: WorkspaceConfig; score: number } | undefined;
	for (const entry of settings.workspaces) {
		const score = entry.keywords.filter((word) => word.trim() && haystack.includes(word.toLowerCase())).length;
		if (score > 0 && (!best || score > best.score)) best = { entry, score };
	}
	if (best) {
		const path = expandTildePath(best.entry.path);
		if (existsSync(path)) return { path, name: best.entry.name, how: "keyword" };
	}
	return undefined;
}
