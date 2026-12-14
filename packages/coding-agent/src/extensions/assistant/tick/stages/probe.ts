/** Probe every source (or use the precomputed `--mock` snapshots) and summarize health. */

import type { SourceSnapshot } from "../../types.ts";
import { clip } from "../../util.ts";
import type { TickContext } from "../context.ts";

export async function runProbe(ctx: TickContext): Promise<SourceSnapshot[]> {
	const { options, probes, degraded } = ctx;
	const snapshots = options.snapshots ?? (await options.probe());
	for (const snapshot of snapshots) {
		probes[snapshot.server] = snapshot.ok
			? {
					ok: true,
					candidates: snapshot.candidates.length,
					ms: snapshot.ms,
					...(snapshot.skipped ? { skipped: true } : {}),
					...(snapshot.warnings && snapshot.warnings.length > 0
						? { warning: clip(snapshot.warnings.join("；"), 300) }
						: {}),
				}
			: { ok: false, error: snapshot.error, ms: snapshot.ms };
		if (!snapshot.ok) degraded.push(snapshot.server);
	}
	return snapshots;
}
