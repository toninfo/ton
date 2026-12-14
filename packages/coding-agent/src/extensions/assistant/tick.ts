/**
 * Assistant tick entry. The pipeline lives in ./tick/pipeline.ts; this module keeps the public
 * surface (`runTick`, exit codes, option types, pause helpers) stable for the service and CLI.
 */

import { toStored } from "../time.ts";
import type { AssistantStore } from "./store.ts";
import { PAUSED_KEY, type TickOptions } from "./tick/context.ts";
import { runTickPipeline } from "./tick/pipeline.ts";
import type { TickOutput } from "./types.ts";

export * from "./tick/context.ts";

export async function runTick(options: TickOptions): Promise<TickOutput> {
	return runTickPipeline(options);
}

export function pausedUntil(store: AssistantStore, now: Date): Date | undefined {
	const raw = store.getCursor(PAUSED_KEY);
	return raw && raw > toStored(now) ? new Date(raw) : undefined;
}

export function setPause(store: AssistantStore, until: Date | undefined, now: Date): void {
	if (until) store.setCursor(PAUSED_KEY, toStored(until), now);
	else store.deleteCursor(PAUSED_KEY);
	store.event({
		now,
		actor: "user",
		action: until ? "pause" : "resume",
		detail: until ? { until: toStored(until) } : undefined,
	});
}
