/**
 * 微信内置源：从归档活动的「最后一条是对方」会话生成 wechat stream。
 * 不做回复生成；只报告谁在等我回。
 */

import { join } from "node:path";
import { getKbDir } from "../../kb/paths.ts";
import { resolveWechatArchiveRoot, WechatArchiveIndex } from "../../kb/wechat/archive-index.ts";
import { loadWechatNames, sessionPeer } from "../../kb/wechat/names.ts";
import { loadWechatSelfIds } from "../../kb/wechat/self-ids.ts";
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
	const selfIds = new Set([...loadWechatSelfIds(agentDir), "我"]);
	const index = new WechatArchiveIndex(root, join(getKbDir(agentDir), "wechat-index.sqlite"), { selfIds });
	try {
		index.sync();
		const sessions = index.recent(new Date(now.getTime() - LOOKBACK_MS).toISOString(), undefined, MAX_SESSIONS);
		const names = loadWechatNames(agentDir);
		const candidates: Candidate[] = sessions.map((session) => {
			const rawPeer = sessionPeer(session.session) || session.peer;
			const group = session.kind === "group";
			const peerName = names.get(rawPeer) ?? (group ? "未命名群聊" : rawPeer);
			const lastSender = session.lastSender?.trim() ?? "";
			const senderName = lastSender === "我" ? "我" : (names.get(lastSender) ?? (group ? "群成员" : peerName));
			const lastText = session.lastText ?? "";
			const thread = (session.thread ?? []).map((line) => {
				const who = line.who.trim();
				return {
					ts: line.ts,
					who,
					sender: who === "我" ? "我" : (names.get(who) ?? (group ? "群成员" : peerName)),
					text: line.text,
				};
			});
			// Messages after my last reply are the ones that still need an answer. Include the
			// surrounding thread in the payload so the card and the judge see who said what.
			const pending = thread
				.filter((line) => line.who !== "我" && (!session.lastMeAt || line.ts > session.lastMeAt))
				.slice(-20)
				.map(({ ts, sender, text }) => ({ ts, sender, text }));
			return {
				id: "",
				server: WECHAT_SERVER,
				stream: "wechat",
				itemKey: `wechat:${session.kind}:${session.peer}`,
				title: clip(
					`${group ? `回复群聊「${peerName}」` : `回复 ${peerName}`}${
						lastText ? `：${lastText.replace(/\s+/g, " ").trim()}` : ""
					}`,
					80,
				),
				context: clip(lastText ? `${senderName}: ${lastText}` : "", 300),
				urgencyHint: group ? "P1" : "P2",
				observedAt: session.lastIncomingAt ?? now.toISOString(),
				suggested: "none",
				payload: {
					reply: {
						last_incoming_at: session.lastIncomingAt,
						...(session.lastMeAt ? { last_me_at: session.lastMeAt } : {}),
						sender: senderName,
						text: lastText,
						...(pending.length > 0 ? { pending } : {}),
					},
					refs: {
						session: session.session,
						peer: session.peer,
						kind: session.kind,
						path: session.path,
						session_name: peerName,
						peer_name: peerName,
					},
				},
			} satisfies Candidate;
		});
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

/** Latest message from the user's own WeChat account after `afterIso` in a session. */
export function wechatSelfReplyAfter(agentDir: string, session: string, afterIso: string): string | undefined {
	if (!session || !Number.isFinite(Date.parse(afterIso))) return undefined;
	const root = resolveWechatArchiveRoot(agentDir);
	if (!root) return undefined;
	const selfIds = new Set([...loadWechatSelfIds(agentDir), "我"]);
	const index = new WechatArchiveIndex(root, join(getKbDir(agentDir), "wechat-index.sqlite"), { selfIds });
	try {
		index.sync();
		return index.latestSelfMessageAfter(session, afterIso);
	} catch {
		return undefined;
	} finally {
		index.close();
	}
}
