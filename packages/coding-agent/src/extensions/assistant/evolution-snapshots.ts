/** Lightweight snapshots for self/identity evolution so changes can be audited or rolled back. */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { atomicWriteFile } from "./fs-atomic.ts";
import { getAssistantDir } from "./paths.ts";
import { markPortraitStale } from "./portrait-flags.ts";

const MAX_SNAPSHOTS_PER_CATEGORY = 40;
export const EVOLUTION_SNAPSHOT_CATEGORIES = [
	"self",
	"identity",
	"memory",
	"lessons",
	"experience",
	"goals",
	"notes",
	"episodes",
] as const;
export type EvolutionSnapshotCategory = (typeof EVOLUTION_SNAPSHOT_CATEGORIES)[number];

export interface EvolutionSnapshotEntry {
	category: string;
	name: string;
	path: string;
	size: number;
	modifiedAt: string;
}

export function isEvolutionSnapshotCategory(value: string): value is EvolutionSnapshotCategory {
	return (EVOLUTION_SNAPSHOT_CATEGORIES as readonly string[]).includes(value);
}

/** Current file path managed by snapshots/restore for each evolution category. */
export function evolutionCategoryPath(agentDir: string, category: string): string | undefined {
	const base = join(dirname(getAssistantDir(agentDir)), "self-iteration", "GOALS.md");
	const assistant = getAssistantDir(agentDir);
	switch (category) {
		case "self":
			return join(assistant, "self.json");
		case "identity":
			return join(assistant, "identity.md");
		case "memory":
			return join(assistant, "shui-memory.json");
		case "lessons":
			return join(assistant, "lessons.md");
		case "experience":
			return join(assistant, "experience.json");
		case "goals":
			return base;
		case "notes":
			return join(assistant, "shui-notes.json");
		case "episodes":
			return join(assistant, "episodes.json");
		default:
			return undefined;
	}
}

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
		const body = readFileSync(sourcePath);
		// Repeating a save without changing the file must not fill the retention window.
		try {
			const latest = readdirSync(dir).sort().at(-1);
			if (latest && readFileSync(join(dir, latest)).equals(body)) return join(dir, latest);
		} catch {
			// First snapshot or unreadable directory: continue copying.
		}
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

export function listEvolutionSnapshotsDetailed(agentDir: string, category?: string): EvolutionSnapshotEntry[] {
	const root = evolutionSnapshotsDir(agentDir);
	let categories: string[];
	if (category) categories = [safeLabel(category) || "misc"];
	else {
		try {
			categories = readdirSync(root).sort();
		} catch {
			return [];
		}
	}
	const entries: EvolutionSnapshotEntry[] = [];
	for (const name of categories) {
		const dir = join(root, name);
		let files: string[];
		try {
			files = readdirSync(dir).sort();
		} catch {
			continue;
		}
		for (const file of files) {
			const path = join(dir, file);
			try {
				const info = statSync(path);
				if (!info.isFile()) continue;
				entries.push({
					category: name,
					name: file,
					path,
					size: info.size,
					modifiedAt: info.mtime.toISOString(),
				});
			} catch {
				// File vanished during listing.
			}
		}
	}
	return entries.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

/** Manually snapshot any evolution file (including GOALS.md). */
export function snapshotEvolutionCurrent(
	agentDir: string,
	category: EvolutionSnapshotCategory,
	label = "",
): string | undefined {
	const target = evolutionCategoryPath(agentDir, category);
	if (!target) return undefined;
	return snapshotAssistantFile(agentDir, category, target, label);
}

/**
 * Restore a category from a snapshot name (or "latest"). The current file is snapshotted first
 * with a pre-restore label, so a rollback can itself be rolled back.
 */
export function restoreEvolutionSnapshot(
	agentDir: string,
	category: EvolutionSnapshotCategory,
	snapshot = "latest",
): { category: EvolutionSnapshotCategory; path: string; snapshot: string; restored_from: string } {
	const target = evolutionCategoryPath(agentDir, category);
	if (!target) throw new Error(`unknown snapshot category: ${category}`);
	const entries = listEvolutionSnapshotsDetailed(agentDir, category);
	const chosen =
		snapshot === "latest" ? entries[0] : entries.find((entry) => entry.name === snapshot || entry.path === snapshot);
	if (!chosen) throw new Error(`snapshot not found: ${category}/${snapshot}`);
	if (basename(chosen.name) !== chosen.name) throw new Error("invalid snapshot name");
	const content = readFileSync(chosen.path, "utf8");
	if (category === "self" || category === "memory" || category === "experience") {
		try {
			JSON.parse(content);
		} catch {
			throw new Error(`snapshot is not valid JSON: ${category}/${chosen.name}`);
		}
	}
	if (existsSync(target)) snapshotAssistantFile(agentDir, category, target, "pre-restore");
	atomicWriteFile(target, content.endsWith("\n") || content === "" ? content : `${content}\n`);
	if (category === "identity") {
		try {
			markPortraitStale(agentDir, "identity-restore");
		} catch {
			// Portrait flag is best effort.
		}
	}
	return { category, path: target, snapshot: chosen.path, restored_from: chosen.name };
}
