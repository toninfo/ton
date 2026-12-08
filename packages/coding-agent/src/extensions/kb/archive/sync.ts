/**
 * 采集器统一入口：写入归档根后可选 reindex。
 * Agent 不调用这里；仅 CLI / Settings。
 */

import { createKbService } from "../service.ts";
import type { RunnableCollectorId } from "./collectors-config.ts";
import { enabledCollectorSlots, loadCollectorsConfig, patchCollectorsConfig } from "./collectors-config.ts";
import { syncEmailArchive } from "./email-sync.ts";
import { syncGitArchive } from "./git-sync.ts";
import { type ArchiveLayout, ensureArchiveLayout, mountArchiveSlotKbRoot } from "./layout.ts";
import { syncNotionArchive } from "./notion-sync.ts";
import { syncObsidianArchive } from "./obsidian-sync.ts";
import { syncTencentDocsArchive } from "./tencent-docs-sync.ts";
import { syncWechatArchive } from "./wechat-sync.ts";

/** `enabled` runs only slots the user turned on, so background syncs never activate anything. */
export type CollectorSyncId = RunnableCollectorId | "all" | "enabled";

export interface CollectorRunResult {
	id: string;
	ok: boolean;
	note: string;
	written?: number;
	/** 采集器本次实际发出的 API/HTTP 请求数（目前由 tencent-docs 提供） */
	apiCalls?: number;
	detail?: unknown;
}

async function reindexSlot(agentDir: string, slotId: string): Promise<void> {
	const rootId = slotId === "wechat" ? "archive-wechat" : `archive-${slotId}`;
	await createKbService(agentDir)
		.reindex(rootId, { embed: false })
		.catch(() => []);
}

function activateCollectorSlot(agentDir: string, slot: RunnableCollectorId, rawRoot?: string): ArchiveLayout {
	const layout = ensureArchiveLayout(agentDir, rawRoot);
	patchCollectorsConfig(agentDir, { enabled: { [slot]: true } });
	mountArchiveSlotKbRoot(agentDir, slot, layout);
	return layout;
}

/** 网络抖动/对端临时断开可以安全重试；配置错误、登录失效不重试。 */
export function isTransientCollectorError(note: string): boolean {
	return /(timed?\s*out|timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network error|连接超时)/i.test(note);
}

export async function runCollector(
	agentDir: string,
	id: CollectorSyncId,
	rawRoot?: string,
	options: { skip?: readonly RunnableCollectorId[]; retry?: boolean } = {},
): Promise<CollectorRunResult[]> {
	ensureArchiveLayout(agentDir, rawRoot);
	const skip = new Set(options.skip ?? []);
	const base: RunnableCollectorId[] =
		id === "all"
			? ["wechat", "email", "notion", "obsidian", "tencent-docs", "git"]
			: id === "enabled"
				? enabledCollectorSlots(loadCollectorsConfig(agentDir))
				: [id];
	const targets = base.filter((target) => !skip.has(target));
	const runTarget = async (target: RunnableCollectorId): Promise<CollectorRunResult> => {
		try {
			if (target === "wechat") {
				const r = await syncWechatArchive(agentDir, rawRoot);
				activateCollectorSlot(agentDir, "wechat", rawRoot);
				await reindexSlot(agentDir, "wechat");
				return { id: target, ok: true, note: r.note, written: r.written, detail: r };
			}
			if (target === "email") {
				const r = await syncEmailArchive(agentDir, rawRoot);
				if (r.written > 0 || r.accounts.some((account) => account.ok)) {
					activateCollectorSlot(agentDir, "email", rawRoot);
				}
				await reindexSlot(agentDir, "email");
				return { id: target, ok: r.ok, note: r.note, written: r.written, detail: r };
			}
			if (target === "notion") {
				const r = await syncNotionArchive(agentDir, rawRoot);
				if (r.written > 0) activateCollectorSlot(agentDir, "notion", rawRoot);
				await reindexSlot(agentDir, "notion");
				return { id: target, ok: true, note: r.note, written: r.written, detail: r };
			}
			if (target === "obsidian") {
				const r = await syncObsidianArchive(agentDir, rawRoot);
				if (r.vaults.length > 0 && r.ok) activateCollectorSlot(agentDir, "obsidian", rawRoot);
				await reindexSlot(agentDir, "obsidian");
				return { id: target, ok: r.ok, note: r.note, written: r.written, detail: r };
			}
			if (target === "tencent-docs") {
				const r = await syncTencentDocsArchive(agentDir, rawRoot);
				if (r.written > 0) activateCollectorSlot(agentDir, "tencent-docs", rawRoot);
				await reindexSlot(agentDir, "tencent-docs");
				return {
					id: target,
					ok: true,
					note: `${r.note}（API ${r.apiCalls} 次）`,
					written: r.written,
					apiCalls: r.apiCalls,
					detail: r,
				};
			}
			const r = await syncGitArchive(agentDir, rawRoot);
			if (r.written > 0) activateCollectorSlot(agentDir, "git", rawRoot);
			await reindexSlot(agentDir, "git");
			return { id: target, ok: r.ok, note: r.note, written: r.written, detail: r };
		} catch (err) {
			return {
				id: target,
				ok: false,
				note: err instanceof Error ? err.message : String(err),
			};
		}
	};
	const out: CollectorRunResult[] = [];
	for (const target of targets) {
		let result = await runTarget(target);
		if (!result.ok && options.retry !== false && isTransientCollectorError(result.note)) {
			await new Promise((resolve) => setTimeout(resolve, 1200));
			result = await runTarget(target);
			if (result.ok) result = { ...result, note: `${result.note}（重试后恢复）` };
		}
		out.push(result);
	}
	return out;
}
