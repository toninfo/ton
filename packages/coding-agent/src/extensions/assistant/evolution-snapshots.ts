/** Lightweight snapshots for self/identity evolution so changes can be audited or rolled back. */

import { copyFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAssistantDir } from "./paths.ts";

const MAX_SNAPSHOTS_PER_CATEGORY = 40;

export function evolutionSnapshotsDir(agentDir: string): string {
	return join(dirname(getAssistantDir(agentDir)), "self-iteration", "snapshots");
}

function safeLabel(label: string): string {
	return label
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
}

/** Copy an existing file into snapshots/<category>/<timestamp>[-label]<ext>; cap retention. */
export function snapshotAssistantFile(
	agentDir: string,
	category: string,
	sourcePath: string,
	label = "",
): string | undefined {
	try {
		if (!existsSync(sourcePath)) return undefined;
		const dir = join(evolutionSnapshotsDir(agentDir), safeLabel(category) || "misc");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const suffix = label ? `-${safeLabel(label)}` : "";
		const extMatch = /(\.[A-Za-z0-9]+)$/.exec(sourcePath);
		const ext = extMatch?.[1] ?? "";
		let target = join(dir, `${stamp}${suffix}${ext}`);
		let counter = 1;
		while (existsSync(target)) {
			target = join(dir, `${stamp}${suffix}-${counter++}${ext}`);
		}
		copyFileSync(sourcePath, target);
		try {
			const entries = readdirSync(dir).sort();
			for (const name of entries.slice(0, Math.max(0, entries.length - MAX_SNAPSHOTS_PER_CATEGORY))) {
				unlinkSync(join(dir, name));
			}
		} catch {
			// Retention is best effort.
		}
		return target;
	} catch {
		return undefined;
	}
}

export function listEvolutionSnapshots(agentDir: string, category: string): string[] {
	try {
		const dir = join(evolutionSnapshotsDir(agentDir), safeLabel(category) || "misc");
		return readdirSync(dir).sort();
	} catch {
		return [];
	}
}
