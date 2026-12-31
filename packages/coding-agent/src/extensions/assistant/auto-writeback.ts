/** Deterministic memory writeback for auto-handled items (independent of how the agent ends). */

import { appendShuiMemory, loadShuiMemory, removeShuiMemory, type ShuiMemoryKind } from "./shui-memory.ts";

const MAX_TEXT = 200;

function clean(value: string | undefined, max = MAX_TEXT): string {
	const text = String(value ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text;
}

function rememberOnce(
	agentDir: string,
	text: string,
	kind: ShuiMemoryKind,
	now: Date,
	source: string,
): { added: boolean } {
	const body = clean(text);
	if (!body) return { added: false };
	const existing = loadShuiMemory(agentDir);
	if (existing.some((entry) => entry.text === body)) return { added: false };
	try {
		const stored = appendShuiMemory(agentDir, { text: body, kind, now, source });
		return { added: stored.added };
	} catch {
		return { added: false };
	}
}

function clearPendingFollowup(agentDir: string, title: string): void {
	const prefix = `待处理「${clean(title, 80)}」：`;
	for (const entry of loadShuiMemory(agentDir)) {
		if (entry.kind === "followup" && entry.text.startsWith(prefix)) removeShuiMemory(agentDir, entry.id);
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
		const body = clean(answer, 120);
		if (!body) continue;
		clearPendingFollowup(agentDir, title);
		const result = rememberOnce(
			agentDir,
			clean(`用户对「${clean(title, 80)}」的答复：${body}`),
			"preference",
			now,
			`自动答复「${clean(title, 80)}」`,
		);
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
	const message = clean(input.message, 110);
	if (!title || !message) return { added: false };
	if (input.status === "done") {
		clearPendingFollowup(agentDir, title);
		const evidence = clean(input.evidence, 30);
		return rememberOnce(
			agentDir,
			clean(`自动完成「${title}」：${message}${evidence ? `（证据：${evidence}）` : ""}`),
			"fact",
			now,
			`自动任务「${title}」`,
		);
	}
	// Waiting/blocked/verifying are transient states owned by the inbox, not long-term memory.
	return { added: false };
}
