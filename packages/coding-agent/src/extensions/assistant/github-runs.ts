/** Thin `gh run list` wrapper shared by the tick's verifier and the auto runner's staleness gate. */

import { spawnSync } from "node:child_process";

export interface GhRun {
	status?: string;
	conclusion?: string;
	createdAt?: string;
	url?: string;
	headSha?: string;
}

/** Recent runs of one workflow on one branch, newest first; undefined when gh is unavailable. */
export function ghRunList(repo: string, workflow: string, branch: string, limit = 5): GhRun[] | undefined {
	const result = spawnSync(
		"gh",
		[
			"run",
			"list",
			"-R",
			repo,
			"--workflow",
			workflow,
			"--branch",
			branch,
			"--limit",
			String(limit),
			"--json",
			"status,conclusion,createdAt,url,headSha",
		],
		{ encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024 },
	);
	if (result.status !== 0 || !result.stdout) return undefined;
	try {
		const parsed = JSON.parse(result.stdout) as GhRun[];
		return Array.isArray(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}
