/**
 * ton's native archive knowledge base as a source. Every configured kb root maps to a stream
 * (its channel), so notes, mail and wechat archives are tracked without any MCP server.
 */

import { basename } from "node:path";
import { cutoffDay } from "../../kb/date.ts";
import { kbRecentDocs } from "../../kb/recent.ts";
import type { KbRoot } from "../../kb/types.ts";
import { loadJudgeConfig } from "../../kb/wechat/judge-config.ts";
import { HOUR } from "../../time.ts";
import { loadInternalEmailDomains, parseEmailMeta } from "../email-meta.ts";
import type { Candidate, ScopeEntry, SourceSnapshot } from "../types.ts";
import { clip } from "../util.ts";

export const KB_SERVER = "ton-kb";
const LOOKBACK_MS = 72 * HOUR;
const MAX_DOCS = 200;
/** 先多取一些再按归档日期过滤，避免旧文件占满 mtime 前 200 把当天文档挤掉。 */
const MAX_SCAN = 2000;
/** memory 仓库里的任务/记忆由 ton-memory 源负责；git 归档里的是重复副本。 */
const GIT_MEMORY_PATH_RE = /(?:^|\/)memory\//;
/**
 * GitHub Actions 失败通知由 ton-mail 源统一处理：它能解析 repo/workflow/branch/sha，
 * 自动任务按 CI 修复路径授权 push。KB 若再建一条通用卡片，会被当成普通邮件处理，
 * 只能本地修改、不会推送，还会和 mail 源重复。
 */
const GITHUB_FAILURE_MAIL_RE = /^\[[^\]]+\]\s*(?:\[Run\]\s*\[failed\]|Run failed)[:_]/i;

/** 归档文档的“消息日期”在路径里（wechat 是 .../text/YYYY-MM-DD.md）。 */
function archiveDay(doc: { path: string; title: string }): string | undefined {
	const name = doc.path.split(/[\\/]/).at(-1) ?? doc.path;
	const dates = doc.path.match(/\d{4}-\d{2}-\d{2}/g);
	return name.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? dates?.at(-1) ?? doc.title.match(/\d{4}-\d{2}-\d{2}/)?.[0];
}

/** Archive slot roots (`archive-email`) carry the slot in their id; other roots use their type. */
function channelOf(root: KbRoot): string {
	if (root.id.startsWith("archive-")) return root.id.slice("archive-".length);
	return root.type && root.type !== "local" ? root.type : "notes";
}

/** Probe the native index: no configured roots is `skipped`, an unreadable index is a failure. */
export function probeKb(agentDir: string, now: Date): SourceSnapshot {
	const started = Date.now();
	const internalEmailDomains = loadInternalEmailDomains(agentDir);
	const result = kbRecentDocs(agentDir, now.getTime() - LOOKBACK_MS, MAX_SCAN, { snippetChars: 1600 });
	if (result.reason === "no_roots") {
		return {
			server: KB_SERVER,
			kind: "kb",
			ok: true,
			skipped: true,
			ms: Date.now() - started,
			scope: [],
			candidates: [],
		};
	}
	if (result.reason === "index_error") {
		return {
			server: KB_SERVER,
			kind: "kb",
			ok: false,
			error: "知识索引读取失败",
			ms: Date.now() - started,
			scope: [],
			candidates: [],
		};
	}

	const rootById = new Map(result.roots.map((root) => [root.id, root]));
	const channels = new Map<string, { root: KbRoot; candidates: Candidate[] }>();
	for (const root of result.roots) {
		const channel = channelOf(root);
		if (!channels.has(channel)) channels.set(channel, { root, candidates: [] });
	}
	const archiveCutoff = cutoffDay(loadJudgeConfig(agentDir).maxAgeDays, now);
	let kept = 0;
	for (const doc of result.docs) {
		if (kept >= MAX_DOCS) break;
		const root = rootById.get(doc.rootId);
		if (!root) continue;
		if (root.id === "archive-git" && GIT_MEMORY_PATH_RE.test(doc.path)) continue;
		if (root.id === "archive-email" && GITHUB_FAILURE_MAIL_RE.test(doc.title || basename(doc.path))) continue;
		// 历史回灌会刷新旧文件的 mtime；归档根按文件路径里的消息日期再挡一层，
		// 否则 2018 年的会话也会被当成“最近变更”送进待办。
		if (archiveCutoff && root.id.startsWith("archive-")) {
			const day = archiveDay(doc);
			if (day && day < archiveCutoff) continue;
		}
		const entry = channels.get(channelOf(root));
		if (!entry) continue;
		const channel = channelOf(root);
		const snippet = (doc.snippet ?? "").trim();
		const email = channel === "email" ? parseEmailMeta(snippet, internalEmailDomains) : undefined;
		// Archive rows without indexed text (often a race between file creation and chunk indexing)
		// otherwise surface as useless "only a date title" cards; wait for the next sync instead.
		if (channel !== "email" && !snippet) continue;
		kept += 1;
		const payload: Candidate["payload"] = {
			channel,
			path: doc.path,
			root_id: doc.rootId,
			root_type: root.type ?? "local",
			root_path: root.path,
			mtime_ms: doc.mtimeMs,
		};
		if (email) {
			payload.email = email;
			payload.doc = { from: email.from || email.fromEmail, automated: !email.human };
		}
		entry.candidates.push({
			id: "",
			server: KB_SERVER,
			stream: channel,
			itemKey: `${doc.rootId}:${doc.path}`,
			title: clip(email?.subject || doc.title || basename(doc.path), 80),
			context: email
				? clip(
						[
							`发件人：${email.from || email.fromEmail || "未知"}`,
							email.to ? `收件人：${email.to}` : "",
							`主题：${email.subject || doc.title}`,
							email.body ? `\n${email.body}` : "",
						]
							.filter(Boolean)
							.join("\n"),
						1600,
					)
				: clip(snippet, 1600),
			urgencyHint: email?.protected ? "P2" : "P3",
			observedAt: new Date(doc.mtimeMs).toISOString(),
			suggested: email ? (email.protected ? "draft_reply" : "open") : "none",
			payload,
		});
	}

	// A truncated read cannot prove a channel is complete, so every channel defers closure.
	const readable = result.reason === null;
	const truncated = result.truncated || (kept >= MAX_DOCS && result.docs.length > kept);
	const scope: ScopeEntry[] = [...channels.entries()].map(([stream]) => ({
		stream,
		complete: !truncated,
		fresh: readable,
		...(readable ? {} : { reason: result.reason === "no_index" ? "索引未建立" : "索引未同步" }),
	}));
	return {
		server: KB_SERVER,
		kind: "kb",
		ok: true,
		ms: Date.now() - started,
		scope,
		candidates: [...channels.values()].flatMap((entry) => entry.candidates),
	};
}
