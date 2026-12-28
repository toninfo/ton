/** Assemble Shui memory/experience/lessons candidates and warm semantic scores before prompt build. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { episodeSemanticText, listEpisodes } from "./episodes.ts";
import { experienceSemanticText, listExperience } from "./experience.ts";
import { getAssistantDir } from "./paths.ts";
import { loadShuiMemory, memorySemanticText } from "./shui-memory.ts";
import { type SemanticWarmOptions, warmSemanticScores } from "./shui-semantic.ts";

export function lessonsForSemantic(agentDir: string): string[] {
	const path = join(getAssistantDir(agentDir), "lessons.md");
	if (!existsSync(path)) return [];
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("- "));
	} catch {
		return [];
	}
}

/** Best-effort warm-up; never throws, never delays prompts when no local embedding is configured. */
export async function warmShuiRetrieval(
	agentDir: string,
	query: string,
	options: SemanticWarmOptions = {},
): Promise<void> {
	if (!query.trim()) return;
	try {
		const texts = [
			...loadShuiMemory(agentDir).map(memorySemanticText).slice(-80),
			...listExperience(agentDir).map(experienceSemanticText).slice(-200),
			...listEpisodes(agentDir).map(episodeSemanticText).slice(-100),
			...lessonsForSemantic(agentDir).slice(-120),
		];
		if (texts.length === 0) return;
		await warmSemanticScores(agentDir, query, texts, options);
	} catch {
		// Semantic retrieval is an enhancement; keyword fallback always works.
	}
}
