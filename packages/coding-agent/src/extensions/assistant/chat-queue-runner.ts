/** Drains the server-side chat queue one message at a time, waiting for any active turn. */

import { homedir } from "node:os";
import { chatTurnActive } from "./chat.ts";
import { type ChatQueueItem, requeueChatQueueFront, takeNextChatQueueItem } from "./chat-queue.ts";
import { submitUserChatMessage } from "./chat-submit.ts";
import { acquireNamedLock } from "./locks.ts";

const RUNNER_LOCK = "chat-queue-runner";
const RUNNER_MAX_AGE_MS = 2 * 60 * 60_000;
const TURN_WAIT_POLL_MS = 1_000;
const TURN_WAIT_MAX_MS = 35 * 60_000;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ChatQueueRunnerOptions {
	/** Tests inject the per-item sender. */
	submit?: (item: ChatQueueItem) => Promise<unknown>;
}

export async function runChatQueue(
	agentDir: string,
	cwd = homedir(),
	options: ChatQueueRunnerOptions = {},
): Promise<{ processed: number; stopped?: string }> {
	const lock = await acquireNamedLock(agentDir, RUNNER_LOCK, { kind: "assistant-chat" }, 0, RUNNER_MAX_AGE_MS);
	if (!lock) return { processed: 0, stopped: "another queue runner is active" };
	let processed = 0;
	try {
		for (;;) {
			let waited = 0;
			while (chatTurnActive(agentDir) && waited < TURN_WAIT_MAX_MS) {
				await sleep(TURN_WAIT_POLL_MS);
				waited += TURN_WAIT_POLL_MS;
			}
			const item: ChatQueueItem | undefined = await takeNextChatQueueItem(agentDir);
			if (!item) break;
			try {
				const response = options.submit
					? await options.submit(item)
					: await submitUserChatMessage({
							agentDir,
							cwd,
							text: item.text,
							...(item.attachments?.length ? { attachments: item.attachments } : {}),
							...(item.quote ? { quote: item.quote } : {}),
							...(item.questionId ? { questionId: item.questionId } : {}),
							now: new Date(),
						});
				processed += 1;
				if ((response as { failed?: unknown }).failed === true) {
					return { processed, stopped: "turn failed" };
				}
			} catch (error) {
				await requeueChatQueueFront(agentDir, item);
				return { processed, stopped: error instanceof Error ? error.message : String(error) };
			}
		}
		return { processed };
	} finally {
		lock.release();
	}
}
