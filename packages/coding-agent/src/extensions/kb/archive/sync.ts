/**
 * 采集器统一入口：写入归档根后可选 reindex。
 * Agent 不调用这里；仅 CLI / Settings。
 */

import { enabledAgentSources, loadAgentsConfig } from "../agents/config.ts";
import { syncAgentSource } from "../agents/sync.ts";
import { AGENT_KB_ROOT_ID, AGENT_SOURCE_IDS, type AgentSourceId } from "../agents/types.ts";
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

/** `enabled` runs only sources the user turned on, so background syncs never activate anything. */
export type CollectorSyncId = RunnableCollectorId | AgentSourceId | "agents" | "all" | "enabled";

export interface CollectorRunResult {
	id: string;
	ok: boolean;
	note: string;
	written?: number;
	/** 采集器本次实际发出的 API/HTTP 请求数（目前由 tencent-docs 提供） */
	apiCalls?: number;
	detail?: unknown;
}

async function reindexRoot(agentDir: string, rootId: string): Promise<void> {
	await createKbService(agentDir)
		.reindex(rootId, { embed: false })
		.catch(() => []);
}

async function reindexSlot(agentDir: string, slotId: string): Promise<void> {
	const rootId = slotId === "wechat" ? "archive-wechat" : `archive-${slotId}`;
	await reindexRoot(agentDir, rootId);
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

type CollectorTarget = RunnableCollectorId | AgentSourceId;

function isAgentSource(id: string): id is AgentSourceId {
	return (AGENT_SOURCE_IDS as readonly string[]).includes(id);
}

export async function runCollector(
	agentDir: string,
	id: CollectorSyncId,
	rawRoot?: string,
	options: { skip?: readonly string[]; retry?: boolean } = {},
): Promise<CollectorRunResult[]> {
	ensureArchiveLayout(agentDir, rawRoot);
	const skip = new Set<string>(options.skip ?? []);
	const allSlots: RunnableCollectorId[] = ["wechat", "email", "notion", "obsidian", "tencent-docs", "git"];
	const allAgents: AgentSourceId[] = [...AGENT_SOURCE_IDS];
	const base: CollectorTarget[] =
		id === "all"
			? [...allSlots, ...allAgents]
			: id === "enabled"
				? [
						...enabledCollectorSlots(loadCollectorsConfig(agentDir)),
						...enabledAgentSources(loadAgentsConfig(agentDir)),
					]
				: id === "agents"
					? allAgents
					: [id];
	const targets = base.filter((target) => !skip.has(target));
	const runTarget = async (target: CollectorTarget): Promise<CollectorRunResult> => {
		try {
			if (isAgentSource(target)) {
				const r = syncAgentSource(agentDir, target, rawRoot);
				if (r.ok) await reindexRoot(agentDir, AGENT_KB_ROOT_ID);
				return { id: target, ok: r.ok, note: r.note, written: r.written, detail: r };
			}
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
