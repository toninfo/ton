/**
 * 微信内置源：从归档活动的「最后一条是对方」会话生成 wechat stream。
 * 不做回复生成；只报告谁在等我回。
 */

import { join } from "node:path";
import { getKbDir } from "../../kb/paths.ts";
import { resolveWechatArchiveRoot, WechatArchiveIndex } from "../../kb/wechat/archive-index.ts";
import type { Candidate, ScopeEntry, SourceSnapshot } from "../types.ts";
import { clip } from "../util.ts";

export const WECHAT_SERVER = "ton-wechat";
const LOOKBACK_MS = 7 * 24 * 3600_000;
const MAX_SESSIONS = 100;

export function probeWechat(agentDir: string, now: Date): SourceSnapshot {
	const started = Date.now();
	const root = resolveWechatArchiveRoot(agentDir);
	if (!root) {
		return {
			server: WECHAT_SERVER,
			kind: "wechat",
			ok: true,
			skipped: true,
			ms: Date.now() - started,
			scope: [],
			candidates: [],
		};
	}
	const index = new WechatArchiveIndex(root, join(getKbDir(agentDir), "wechat-index.sqlite"));
	try {
		index.sync();
		const sessions = index.recent(new Date(now.getTime() - LOOKBACK_MS).toISOString(), undefined, MAX_SESSIONS);
		const candidates: Candidate[] = sessions.map((session) => ({
			id: "",
			server: WECHAT_SERVER,
			stream: "wechat",
			itemKey: `wechat:${session.kind}:${session.peer}`,
			title: clip(`回复 ${session.session}`, 120),
			context: clip(session.lastIncoming ?? "", 300),
			urgencyHint: session.kind === "group" ? "P1" : "P2",
			observedAt: session.lastIncomingAt ?? now.toISOString(),
			suggested: "none",
			payload: {
				reply: {
					last_incoming_at: session.lastIncomingAt,
					last_me_at: session.lastMeAt,
					text: session.lastIncoming,
					pending: session.incomingSinceMe,
				},
				refs: { session: session.session, peer: session.peer, kind: session.kind, path: session.path },
			},
		}));
		const scope: ScopeEntry[] = [{ stream: "wechat", complete: sessions.length < MAX_SESSIONS, fresh: true }];
		return { server: WECHAT_SERVER, kind: "wechat", ok: true, ms: Date.now() - started, scope, candidates };
	} catch (error) {
		return {
			server: WECHAT_SERVER,
			kind: "wechat",
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			ms: Date.now() - started,
			scope: [],
			candidates: [],
		};
	} finally {
		index.close();
	}
}
