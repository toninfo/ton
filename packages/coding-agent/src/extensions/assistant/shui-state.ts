/** Read-only snapshot tool for Shui's own state (self, moment, portrait, recent lessons). */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { listEpisodes } from "./episodes.ts";
import { renderExperienceForPrompt } from "./experience.ts";
import { getAssistantDir, getStateDbPath } from "./paths.ts";
import { loadSelf } from "./self.ts";
import { loadShuiMemory } from "./shui-memory.ts";
import { loadShuiNotes } from "./shui-notes.ts";
import { AssistantStore } from "./store.ts";
import { isRecord, str } from "./util.ts";

function readJson(path: string): unknown {
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

function recentReplies(agentDir: string, momentId?: string): unknown {
	const raw = readJson(join(getAssistantDir(agentDir), "moment-replies.json"));
	if (!isRecord(raw) || !isRecord(raw.by_moment)) return [];
	const map = raw.by_moment;
	if (momentId && Array.isArray(map[momentId])) return map[momentId];
	const flat: unknown[] = [];
	for (const list of Object.values(map)) {
		if (Array.isArray(list)) flat.push(...list);
	}
	return flat.slice(-8);
}

function recentChat(agentDir: string, limit = 12): Array<Record<string, unknown>> {
	const raw = readJson(join(getAssistantDir(agentDir), "chat.json"));
	if (!isRecord(raw) || !Array.isArray(raw.messages)) return [];
	return raw.messages
		.filter((entry): entry is Record<string, unknown> => isRecord(entry))
		.slice(-limit)
		.map((entry) => ({
			at: str(entry.at),
			author: entry.author === "user" ? "user" : "shui",
			kind: str(entry.kind) || "reply",
			text: str(entry.text).slice(0, 500),
		}))
		.filter((entry) => entry.text.trim().length > 0);
}

function activeItems(agentDir: string): Array<Record<string, unknown>> {
	const dbPath = getStateDbPath(agentDir);
	if (!existsSync(dbPath)) return [];
	let store: AssistantStore | undefined;
	try {
		store = AssistantStore.open(agentDir);
		return store
			.listByStates(["new", "reported", "working", "later", "muted", "ignored"])
			.slice(0, 20)
			.map((item) => ({
				id: item.id,
				state: item.state,
				urgency: item.urgency,
				title: item.title,
				why: item.why.slice(0, 300),
				server: item.server,
				stream: item.stream,
				needs_approval: item.needs_approval === 1,
				needs_answer: item.needs_answer === 1,
				last_seen_at: item.last_seen_at,
			}));
	} catch {
		return [];
	} finally {
		store?.close();
	}
}

function readState(agentDir: string): Record<string, unknown> {
	const self = loadSelf(agentDir);
	const momentRaw = readJson(join(getAssistantDir(agentDir), "moment.json"));
	const moment = isRecord(momentRaw) ? momentRaw : undefined;
	const momentId = str(moment?.id).trim() || undefined;
	const history = Array.isArray(moment?.history) ? moment.history.slice(-5) : [];
	const portraitRaw = readJson(join(getAssistantDir(agentDir), "portrait.json"));
	const portrait = isRecord(portraitRaw) ? portraitRaw : undefined;
	let lessons = "";
	const lessonsFile = join(getAssistantDir(agentDir), "lessons.md");
	if (existsSync(lessonsFile)) {
		try {
			lessons = readFileSync(lessonsFile, "utf8").split("\n").filter(Boolean).slice(-8).join("\n");
		} catch {
			lessons = "";
		}
	}
	return {
		self: self
			? {
					revision: self.revision,
					updated_at: self.updated_at,
					mood: self.mood,
					narrative: self.narrative.slice(0, 8000),
					intro: self.intro.slice(0, 2000),
					embodiment: self.embodiment.slice(0, 4000),
					hobbies: self.hobbies,
					traits: self.traits,
					values: self.values,
					boundaries: self.boundaries,
					voice: self.voice,
					limits: self.limits,
					reflections: self.reflections.slice(-20),
				}
			: null,
		moment: moment
			? {
					id: momentId,
					updated_at: str(moment.updated_at),
					duty: moment.duty,
					phase: moment.phase,
					activity: moment.activity,
					mood: moment.mood,
					narrative: moment.narrative,
					scene: moment.scene,
					outfit: moment.outfit,
					next_at: moment.next_at,
					recent_history: history,
					recent_replies: recentReplies(agentDir, momentId),
				}
			: null,
		portrait: portrait
			? {
					updated_at: portrait.updated_at,
					mood: portrait.mood,
					reason: portrait.reason,
					look: portrait.look,
				}
			: null,
		recent_lessons: lessons,
		memory: loadShuiMemory(agentDir).slice(-12),
		experience: (() => {
			try {
				return renderExperienceForPrompt(agentDir, 10, 1500);
			} catch {
				return "";
			}
		})(),
		recent_chat: recentChat(agentDir),
		pending_items: activeItems(agentDir),
		recent_notes: loadShuiNotes(agentDir).slice(-10),
		recent_episodes: listEpisodes(agentDir).slice(-10),
	};
}

export function shuiReadStateTool(agentDir: string): ToolDefinition {
	return defineTool({
		name: "shui_read_state",
		label: "读取自身状态",
		description:
			"只读查看 Shui 当前的自我、心情、长期记忆、此刻自述、最近自述与留言、最近对话、经验、私人笔记、共同经历、形象状态、最近备忘，以及助理收件盒里的活跃/待处理事项（pending_items）。",
		parameters: Type.Object({}),
		execute: async () => {
			const text = JSON.stringify(readState(agentDir), null, 2).slice(0, 12000);
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	});
}
