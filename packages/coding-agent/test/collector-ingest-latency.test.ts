import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCollectorCommand } from "../src/extensions/collector/cli.ts";
import { loadCollectorConfig, saveCollectorConfig } from "../src/extensions/collector/config.ts";
import {
	appendIngestLatencySample,
	makeIngestLatencySample,
	newestSourceAtForPaths,
	readIngestLatencySamples,
	summarizeIngestLatency,
} from "../src/extensions/collector/ingest-latency.ts";
import { readCollectorStatus, runCollectorDaemon, runCollectorOnce } from "../src/extensions/collector/service.ts";
import { ensureArchiveLayout, mountArchiveSlotKbRoot } from "../src/extensions/kb/archive/layout.ts";
import { createKbService } from "../src/extensions/kb/service.ts";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ingest latency samples", () => {
	it("computes lag from source time to index time and rejects invalid input", () => {
		const sample = makeIngestLatencySample({
			source: "wechat",
			written: 3,
			newestSourceAt: "2027-01-01T00:00:00.000Z",
			indexedAt: new Date("2027-01-01T00:03:20.000Z"),
		});
		expect(sample).toEqual({
			at: "2027-01-01T00:03:20.000Z",
			source: "wechat",
			written: 3,
			newestSourceAt: "2027-01-01T00:00:00.000Z",
			indexedAt: "2027-01-01T00:03:20.000Z",
			lagMs: 200_000,
		});
		expect(
			makeIngestLatencySample({
				source: "wechat",
				written: 0,
				newestSourceAt: "2027-01-01T00:00:00.000Z",
				indexedAt: new Date("2027-01-01T00:03:20.000Z"),
			}),
		).toBeNull();
		expect(
			makeIngestLatencySample({
				source: "wechat",
				written: 1,
				newestSourceAt: "not-a-date",
				indexedAt: new Date("2027-01-01T00:03:20.000Z"),
			}),
		).toBeNull();
		const future = makeIngestLatencySample({
			source: "email",
			written: 1,
			newestSourceAt: "2027-01-01T00:05:00.000Z",
			indexedAt: new Date("2027-01-01T00:03:20.000Z"),
		});
		expect(future?.lagMs).toBe(0);
	});

	it("summarizes p50/p95/max within the window and groups by source", () => {
		const now = new Date("2027-01-02T00:00:00.000Z");
		const samples = [
			makeIngestLatencySample({
				source: "wechat",
				written: 1,
				newestSourceAt: "2027-01-01T00:00:00.000Z",
				indexedAt: new Date("2027-01-01T00:00:01.000Z"),
			})!,
			makeIngestLatencySample({
				source: "wechat",
				written: 1,
				newestSourceAt: "2027-01-01T00:00:00.000Z",
				indexedAt: new Date("2027-01-01T00:00:02.000Z"),
			})!,
			makeIngestLatencySample({
				source: "email",
				written: 2,
				newestSourceAt: "2027-01-01T00:00:00.000Z",
				indexedAt: new Date("2027-01-01T00:00:03.000Z"),
			})!,
			makeIngestLatencySample({
				source: "email",
				written: 2,
				newestSourceAt: "2027-01-01T00:00:00.000Z",
				indexedAt: new Date("2027-01-01T00:00:04.000Z"),
			})!,
			makeIngestLatencySample({
				source: "wechat",
				written: 1,
				newestSourceAt: "2027-01-01T00:00:00.000Z",
				indexedAt: new Date("2027-01-01T00:10:00.000Z"),
			})!,
			// 超出 7 天窗口，不计入 P95
			makeIngestLatencySample({
				source: "wechat",
				written: 1,
				newestSourceAt: "2026-12-20T00:00:00.000Z",
				indexedAt: new Date("2026-12-20T00:15:00.000Z"),
			})!,
		];
		const summary = summarizeIngestLatency(samples, { now });
		expect(summary.samples).toBe(5);
		expect(summary.p50Ms).toBe(3000);
		expect(summary.p95Ms).toBe(600_000);
		expect(summary.maxMs).toBe(600_000);
		expect(summary.meetsTarget).toBe(false);
		expect(summary.bySource.wechat?.samples).toBe(3);
		expect(summary.bySource.wechat?.maxMs).toBe(600_000);
		expect(summary.bySource.email?.samples).toBe(2);
		expect(summary.latest?.at).toBe("2027-01-01T00:10:00.000Z");
		const okSummary = summarizeIngestLatency(samples.slice(0, 4), { now });
		expect(okSummary.meetsTarget).toBe(true);
		expect(okSummary.p95Ms).toBe(4000);
		expect(summarizeIngestLatency([], { now })).toMatchObject({
			samples: 0,
			p50Ms: null,
			p95Ms: null,
			meetsTarget: null,
			latest: null,
		});
	});

	it("persists samples to collector/ingest-latency.jsonl", () => {
		const agentDir = tempDir("ton-latency-store-");
		const sample = makeIngestLatencySample({
			source: "wechat",
			written: 1,
			newestSourceAt: "2027-01-01T00:00:00.000Z",
			indexedAt: new Date("2027-01-01T00:00:30.000Z"),
		})!;
		appendIngestLatencySample(agentDir, sample);
		expect(readIngestLatencySamples(agentDir)).toEqual([sample]);
	});

	it("reads newest email Date from frontmatter and ignores other roots", () => {
		const dir = tempDir("ton-latency-email-");
		const inbox = join(dir, "INBOX");
		mkdirSync(inbox, { recursive: true });
		const older = join(inbox, "older.md");
		const newer = join(inbox, "newer.md");
		writeFileSync(older, '---\nsubject: "a"\ndate: "2027-01-01T00:00:00.000Z"\n---\nbody\n', "utf8");
		writeFileSync(newer, '---\nsubject: "b"\ndate: "2027-01-01T00:05:00.000Z"\n---\nbody\n', "utf8");
		utimesSync(older, new Date("2027-01-01T02:00:00Z"), new Date("2027-01-01T02:00:00Z"));
		utimesSync(newer, new Date("2027-01-01T02:00:00Z"), new Date("2027-01-01T02:00:00Z"));
		expect(newestSourceAtForPaths("archive-email", [older, newer])).toBe("2027-01-01T00:05:00.000Z");
		expect(newestSourceAtForPaths("archive-git", [older, newer])).toBeNull();
	});

	it("records a queryable email pulled from a peer in the same collector round", async () => {
		const agentDir = tempDir("ton-latency-agent-");
		const root = tempDir("ton-latency-root-");
		const layout = ensureArchiveLayout(agentDir, root);
		mountArchiveSlotKbRoot(agentDir, "email", layout);
		// 模拟对端持有 email 租约：本机不采集 email，但保留镜像索引根
		mkdirSync(join(agentDir, "fleet"), { recursive: true });
		writeFileSync(
			join(agentDir, "fleet", "leases.json"),
			JSON.stringify({
				schema: 1,
				sources: {
					email: { node: "peer-node", epoch: 1, expiresAt: Date.now() + 600_000, updatedAt: Date.now() },
				},
			}),
			"utf8",
		);
		saveCollectorConfig(agentDir, { ...loadCollectorConfig(agentDir), mirror: true });
		const sourceAt = new Date(Date.now() - 120_000).toISOString();
		let mirrorRan = false;
		const result = await runCollectorOnce(agentDir, {
			sync: async () => ({ ok: true }),
			mirror: async () => {
				mirrorRan = true;
				const inbox = join(layout.slots.email, "INBOX");
				mkdirSync(inbox, { recursive: true });
				writeFileSync(
					join(inbox, "fresh.md"),
					`---\nsubject: "freshnessprobe"\ndate: ${JSON.stringify(sourceAt)}\n---\n\nfreshnessprobe body\n`,
					"utf8",
				);
				return { ok: true, note: "节点同步 ok (1)" };
			},
			ocr: async () => ({ note: "ocr ok", failed: 0 }),
		});
		expect(mirrorRan).toBe(true);
		expect(result.ok).toBe(true);
		// Mirror 先拉取，随后同一轮 peer-index 索引并记录延迟（旧顺序要等下一轮才可查）
		expect(result.latencySamples).toHaveLength(1);
		const sample = result.latencySamples[0]!;
		expect(sample.source).toBe("email");
		expect(sample.written).toBeGreaterThanOrEqual(1);
		expect(sample.lagMs).toBeGreaterThanOrEqual(120_000);
		expect(sample.lagMs).toBeLessThan(300_000);
		expect(result.note).toContain("入库延迟 email");
		expect(readIngestLatencySamples(agentDir)).toHaveLength(1);
		const hits = await createKbService(agentDir).search("freshnessprobe");
		expect(hits.some((hit) => hit.path.endsWith("fresh.md"))).toBe(true);
	});

	it("shows ingest latency in collector status CLI even before daemon refreshes status", async () => {
		const agentDir = tempDir("ton-latency-cli-");
		mkdirSync(join(agentDir, "collector"), { recursive: true });
		writeFileSync(
			join(agentDir, "collector", "status.json"),
			JSON.stringify({
				pid: 1,
				startedAt: "2027-01-01T00:00:00.000Z",
				updatedAt: "2027-01-01T00:00:00.000Z",
				lastRunAt: "2027-01-01T00:00:00.000Z",
				lastOk: true,
				lastError: null,
				lastNote: "ok",
				runs: 1,
				config: loadCollectorConfig(agentDir),
			}),
			"utf8",
		);
		appendIngestLatencySample(
			agentDir,
			makeIngestLatencySample({
				source: "wechat",
				written: 1,
				newestSourceAt: "2027-01-01T00:00:00.000Z",
				indexedAt: new Date("2027-01-01T00:00:25.000Z"),
			})!,
		);
		const lines: string[] = [];
		const code = await runCollectorCommand(["status"], {
			agentDir,
			cwd: agentDir,
			log: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		expect(lines.join("\n")).toContain("入库延迟 P50 25s · P95 25s");
		const jsonLines: string[] = [];
		await runCollectorCommand(["status", "--json"], {
			agentDir,
			cwd: agentDir,
			log: (line) => jsonLines.push(line),
		});
		const payload = JSON.parse(jsonLines[0] ?? "{}") as {
			ingestLatency?: { samples?: number; meetsTarget?: boolean };
		};
		expect(payload.ingestLatency?.samples).toBe(1);
		expect(payload.ingestLatency?.meetsTarget).toBe(true);
	});

	it("writes ingestLatency summary into daemon status", async () => {
		const agentDir = tempDir("ton-latency-daemon-");
		appendIngestLatencySample(
			agentDir,
			makeIngestLatencySample({
				source: "wechat",
				written: 2,
				newestSourceAt: "2027-01-01T00:00:00.000Z",
				indexedAt: new Date("2027-01-01T00:00:40.000Z"),
			})!,
		);
		const controller = new AbortController();
		let ticks = 0;
		const status = await runCollectorDaemon(agentDir, {
			signal: controller.signal,
			deps: {
				sync: async () => ({ ok: true }),
				ocr: async () => ({ note: "ocr ok", failed: 0 }),
			},
			sleep: async () => {
				ticks += 1;
				if (ticks >= 1) controller.abort();
			},
		});
		expect(status.ingestLatency?.samples).toBe(1);
		expect(status.ingestLatency?.p95Ms).toBe(40_000);
		expect(status.ingestLatency?.meetsTarget).toBe(true);
		expect(readCollectorStatus(agentDir)?.ingestLatency?.samples).toBe(1);
	});
});
