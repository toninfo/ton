/**
 * What a human would look up before starting: related memories, notes, procedures and past
 * attempts. The auto handler runs detached and has no chat history, so this is assembled before the
 * prompt: a few matched memory rows, a few KB snippets, matching skill folders, and previous
 * auto-task lessons. Everything here is a hint ("verify before trusting"), never an instruction.
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expandTildePath } from "../../config.ts";
import { formatRecentAgentContext } from "../kb/agents/recent.ts";
import { KbService } from "../kb/service.ts";
import { createMemoryService } from "../memory/service.ts";
import {
	type ConfirmedEntityHit,
	findConfirmedEntitiesInText,
	isOntologyAutoContextEnabled,
} from "../ontology/resolve.ts";
import { loadOntology } from "../ontology/store.ts";
import { ensureAssistantDir, getAssistantDir } from "./paths.ts";
import type { WorkspaceConfig } from "./repo-match.ts";

export interface AutoContextSettings {
	repoRoots: readonly string[];
	workspaces: readonly WorkspaceConfig[];
	skillRoots: readonly string[];
}

export interface AutoContext {
	memories: { title: string; body: string; path: string }[];
	kb: { path: string; snippet: string }[];
	skills: { name: string; path: string }[];
	lessons: string[];
	/** 最近其它编程 Agent 的活动（只读线索） */
	agentActivity?: string;
	/** 仅当 TON_ONTOLOGY_AUTO_CONTEXT=1 且存在已确认别名时填充。 */
	entities?: ConfirmedEntityHit[];
}

const STOP = new Set([
	"the",
	"and",
	"for",
	"with",
	"from",
	"this",
	"that",
	"fix",
	"failed",
	"failure",
	"error",
	"build",
	"test",
	"tests",
	"run",
	"npm",
	"audit",
	"workflow",
	"main",
	"修复",
	"失败",
	"问题",
	"处理",
	"通知",
	"事项",
	"需要",
	"自动",
	"然后",
	"这个",
	"那个",
	"一下",
	"我们",
	"你们",
	"他们",
	"已经",
	"可以",
]);

/** Latin words and CJK runs; long CJK runs also contribute two-character windows. */
export function extractTerms(text: string): string[] {
	const terms = new Set<string>();
	for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9_.@/-]{2,}/g)) {
		const word = match[0].toLowerCase();
		if (!STOP.has(word)) terms.add(word);
	}
	for (const match of text.matchAll(/[一-鿿]{2,}/g)) {
		const run = match[0];
		if (!STOP.has(run)) terms.add(run);
		if (run.length >= 3) {
			for (let index = 0; index + 2 <= run.length; index += 1) {
				const pair = run.slice(index, index + 2);
				if (!STOP.has(pair)) terms.add(pair);
			}
		}
	}
	return [...terms];
}

function scoreText(terms: readonly string[], text: string): number {
	const haystack = text.toLowerCase();
	let score = 0;
	for (const term of terms) {
		let at = haystack.indexOf(term);
		let hits = 0;
		while (at >= 0 && hits < 3) {
			hits += 1;
			at = haystack.indexOf(term, at + term.length);
		}
		score += hits * Math.min(term.length, 6);
	}
	return score;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
	return Promise.race([promise, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

function skillFrontmatter(text: string): { name: string; description: string } {
	const head = text.slice(0, 4096);
	const name = /^name:\s*(.+)$/m.exec(head)?.[1]?.trim() ?? "";
	const description = /^description:\s*(.+)$/m.exec(head)?.[1]?.trim() ?? "";
	return { name, description };
}

function findSkills(roots: readonly string[], terms: readonly string[]): { name: string; path: string }[] {
	const found: { name: string; path: string; score: number }[] = [];
	const walk = (dir: string, depth: number): void => {
		if (depth > 2 || !existsSync(dir)) return;
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		if (entries.includes("SKILL.md")) {
			const path = join(dir, "SKILL.md");
			try {
				const meta = skillFrontmatter(readFileSync(path, "utf8"));
				const score = scoreText(terms, `${meta.name}\n${meta.description}\n${dir}`);
				if (score > 0) found.push({ name: meta.name || dir.split("/").at(-1) || dir, path, score });
			} catch {
				// Unreadable skill: skip.
			}
			return;
		}
		for (const name of entries) {
			if (name.startsWith(".") || name === "node_modules") continue;
			const abs = join(dir, name);
			try {
				if (statSync(abs).isDirectory()) walk(abs, depth + 1);
			} catch {
				// Vanished while walking.
			}
		}
	};
	for (const raw of roots) {
		if (!raw.trim()) continue;
		walk(expandTildePath(raw.trim()), 0);
	}
	found.sort((a, b) => b.score - a.score);
	return found.slice(0, 5).map(({ name, path }) => ({ name, path }));
}

export function lessonsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "lessons.md");
}

/** One line per finished auto task; the next similar task gets it as context. */
export function appendLesson(agentDir: string, line: string): void {
	const clean = line.replace(/\s+/g, " ").trim();
	if (clean) appendLessonLine(agentDir, `- ${new Date().toISOString().slice(0, 10)} ${clean}`);
}

function appendLessonLine(agentDir: string, line: string): void {
	ensureAssistantDir(agentDir);
	const path = lessonsPath(agentDir);
	const current = existsSync(path) ? readFileSync(path, "utf8") : "";
	if (current.split("\n").some((entry) => entry.trim() === line)) return;
	const prefix = current === "" || current.endsWith("\n") ? current : `${current}\n`;
	writeFileSync(path, `${prefix}${line}\n`);
}

export function recentLessons(agentDir: string, terms: readonly string[]): string[] {
	const path = lessonsPath(agentDir);
	if (!existsSync(path)) return [];
	let lines: string[];
	try {
		lines = readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("- "));
	} catch {
		return [];
	}
	const scored = lines.map((line) => ({ line, score: scoreText(terms, line) }));
	scored.sort((a, b) => b.score - a.score);
	const picked: string[] = [];
	// Explicit instructions from the user are durable: keep the newest ones even when the current
	// item shares no keywords with them.
	for (const line of lines.filter((entry) => entry.includes("用户叮嘱：")).slice(-2)) picked.push(line);
	for (const entry of scored) {
		if (picked.length >= 5) break;
		if (entry.score > 0 && !picked.includes(entry.line)) picked.push(entry.line);
	}
	return picked;
}

/** Assemble bounded, fail-open context. A broken KB or memory root must never block the agent. */
export async function gatherAutoContext(
	agentDir: string,
	settings: AutoContextSettings,
	item: { title: string; context: string | null },
): Promise<AutoContext> {
	const text = `${item.title}\n${item.context ?? ""}`;
	const terms = extractTerms(text);
	const context: AutoContext = { memories: [], kb: [], skills: [], lessons: recentLessons(agentDir, terms) };
	try {
		const agentActivity = formatRecentAgentContext(agentDir, { limit: 5, sinceDays: 14 });
		if (agentActivity) context.agentActivity = agentActivity;
	} catch {
		// Agent activity is optional.
	}

	try {
		const memory = createMemoryService(agentDir);
		const items = await memory.list({ status: "all", limit: 400 });
		const scored = items
			.map((entry) => ({ entry, score: scoreText(terms, `${entry.title}\n${entry.body}`) }))
			.filter((row) => row.score >= 2)
			.sort((a, b) => b.score - a.score)
			.slice(0, 3);
		context.memories = scored.map(({ entry }) => ({
			title: entry.title,
			body: entry.body.slice(0, 600),
			path: entry.path,
		}));
	} catch {
		// Memory is optional here.
	}

	if (terms.length > 0) {
		try {
			const kb = new KbService(agentDir);
			const hits = await withTimeout(kb.search(item.title, 5), 8000, []);
			context.kb = hits.map((hit) => ({ path: hit.path, snippet: hit.snippet.slice(0, 400) }));
		} catch {
			// No KB index or embedding endpoint: continue without it.
		}
	}

	try {
		context.skills = findSkills(settings.skillRoots ?? [], terms);
	} catch {
		// Skill roots are optional.
	}
	if (isOntologyAutoContextEnabled()) {
		try {
			const loaded = loadOntology(agentDir);
			if (loaded.ontology) {
				const entities = findConfirmedEntitiesInText(loaded.ontology, text, 3);
				if (entities.length > 0) context.entities = entities;
			}
		} catch {
			// Ontology is optional; never block auto tasks.
		}
	}
	return context;
}

export function formatAutoContext(context: AutoContext): string {
	const lines: string[] = [];
	if (context.memories.length > 0) {
		lines.push("可能相关的记忆（只是线索，先核实）：");
		for (const memory of context.memories) lines.push(`- ${memory.title}\n  ${memory.body.slice(0, 300)}`);
	}
	if (context.kb.length > 0) {
		lines.push("知识库片段（只是线索，先核实）：");
		for (const hit of context.kb) lines.push(`- ${hit.path}\n  ${hit.snippet.slice(0, 300)}`);
	}
	if (context.agentActivity) {
		lines.push(context.agentActivity);
	}
	if (context.entities && context.entities.length > 0) {
		lines.push("可能相关的实体（已确认别名，仅作线索）：");
		for (const entity of context.entities) {
			const alias = entity.matchedAlias !== entity.canonical ? `；命中别名：${entity.matchedAlias}` : "";
			lines.push(`- ${entity.canonical}（${entity.type}${alias}）`);
		}
	}
	if (context.skills.length > 0) {
		lines.push("可能适用的技能（先读 SKILL.md 再照做）：");
		for (const skill of context.skills) lines.push(`- ${skill.name}: ${skill.path}`);
	}
	if (context.lessons.length > 0) {
		lines.push("以前自动处理类似事情的经验：");
		for (const lesson of context.lessons) lines.push(lesson);
	}
	return lines.join("\n");
}
