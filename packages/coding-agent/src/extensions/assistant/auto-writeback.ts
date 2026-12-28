/** Deterministic memory writeback for auto-handled items (independent of how the agent ends). */

import { appendShuiMemory, loadShuiMemory, type ShuiMemoryKind } from "./shui-memory.ts";

const MAX_TEXT = 550;

function clean(value: string | undefined, max = MAX_TEXT): string {
	return String(value ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

function rememberOnce(agentDir: string, text: string, kind: ShuiMemoryKind, now: Date): { added: boolean } {
	const body = clean(text);
	if (!body) return { added: false };
	const existing = loadShuiMemory(agentDir);
	if (existing.some((entry) => entry.text === body)) return { added: false };
	try {
		const stored = appendShuiMemory(agentDir, { text: body, kind, now });
		return { added: stored.added };
	} catch {
		return { added: false };
	}
}

/** Persist user answers to auto-item questions as durable preference/fact context. */
export function writeAutoAnswerMemories(
	agentDir: string,
	title: string,
	answers: readonly string[],
	now = new Date(),
): number {
	let added = 0;
	for (const answer of answers) {
		const body = clean(answer, 400);
		if (!body) continue;
		const result = rememberOnce(agentDir, `用户对「${clean(title, 80)}」的答复：${body}`, "preference", now);
		if (result.added) added += 1;
	}
	return added;
}

/** Record a terminal or pending auto-handled outcome into Shui's long-term memory. */
export function writeAutoOutcomeMemory(
	agentDir: string,
	input: {
		title: string;
		status: "done" | "failed" | "blocked" | "waiting_user" | "verifying";
		message: string;
		evidence?: string;
	},
	now = new Date(),
): { added: boolean } {
	const title = clean(input.title, 80);
	const message = clean(input.message, 360);
	if (!title || !message) return { added: false };
	if (input.status === "done") {
		const evidence = clean(input.evidence, 120);
		return rememberOnce(
			agentDir,
			`自动完成「${title}」：${message}${evidence ? `（证据：${evidence}）` : ""}`,
			"fact",
			now,
		);
	}
	if (input.status === "waiting_user" || input.status === "blocked") {
		return rememberOnce(agentDir, `待处理「${title}」：${message}`, "followup", now);
	}
	return { added: false };
}
