/** Drains the server-side chat queue one message at a time, waiting for any active turn. */

import { homedir } from "node:os";
import { chatTurnActive } from "./chat.ts";
import {
	CHAT_QUEUE_RUNNER_LOCK,
	CHAT_QUEUE_RUNNER_MAX_AGE_MS,
	type ChatQueueItem,
	loadChatQueue,
	requeueChatQueueFront,
	takeNextChatQueueItem,
} from "./chat-queue.ts";
import { submitUserChatMessage } from "./chat-submit.ts";
import { acquireNamedLock } from "./locks.ts";

const TURN_WAIT_POLL_MS = 1_000;
const TURN_WAIT_MAX_MS = 35 * 60_000;
const FAILED_RETRY_DELAY_MS = 60_000;
const MAX_FAILED_RETRIES = 2;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ChatQueueRunnerOptions {
	/** Tests inject the per-item sender and retry delay. */
	submit?: (item: ChatQueueItem) => Promise<unknown>;
	sleep?: (ms: number) => Promise<void>;
}

export async function runChatQueue(
	agentDir: string,
	cwd = homedir(),
	options: ChatQueueRunnerOptions = {},
): Promise<{ processed: number; stopped?: string }> {
	const lock = await acquireNamedLock(
		agentDir,
		CHAT_QUEUE_RUNNER_LOCK,
		{ kind: "assistant-chat" },
		0,
		CHAT_QUEUE_RUNNER_MAX_AGE_MS,
	);
	if (!lock) return { processed: 0, stopped: "another queue runner is active" };
	const retrySleep = options.sleep ?? sleep;
	let processed = 0;
	let failedRetries = 0;
	try {
		for (;;) {
			let waited = 0;
			while (chatTurnActive(agentDir) && waited < TURN_WAIT_MAX_MS) {
				if (loadChatQueue(agentDir).length === 0) return { processed };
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
							queueWhenBusy: false,
						});
				processed += 1;
				if ((response as { failed?: unknown }).failed === true) {
					if (loadChatQueue(agentDir).length === 0 || failedRetries >= MAX_FAILED_RETRIES) {
						return { processed, stopped: "turn failed" };
					}
					failedRetries += 1;
					await retrySleep(FAILED_RETRY_DELAY_MS);
					continue;
				}
				failedRetries = 0;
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
