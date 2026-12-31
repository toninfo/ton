/** Automatic tick cadence: faster while work agents are running, relaxed when idle. */

import type { ItemState } from "./types.ts";

export const IDLE_TICK_MINUTES = 15;
export const ACTIVE_TICK_MINUTES = 5;

export function adaptiveTickMinutes(hasActiveWork: boolean): number {
	return hasActiveWork ? ACTIVE_TICK_MINUTES : IDLE_TICK_MINUTES;
}

interface CountsSource {
	visibleCounts?: () => Record<string, number>;
	listByStates?: (states: readonly ItemState[]) => unknown[];
}

export function adaptiveTickMinutesForStore(store: CountsSource | undefined): number {
	if (!store) return IDLE_TICK_MINUTES;
	try {
		if (typeof store.visibleCounts === "function") {
			const counts = store.visibleCounts();
			if (typeof counts.working === "number") return adaptiveTickMinutes(counts.working > 0);
		}
		if (typeof store.listByStates === "function") {
			return adaptiveTickMinutes(store.listByStates(["working"]).length > 0);
		}
	} catch {
		// Diagnostic/daemon paths keep working even if the store closes mid-read.
	}
	return IDLE_TICK_MINUTES;
}
