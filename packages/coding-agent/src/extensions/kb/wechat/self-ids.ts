import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getKbDir } from "../paths.ts";

/**
 * 用户本人的微信账号名。
 *
 * The collector writes the sender's account name (e.g. `self_account`) rather than 「我」. Both the
 * writer and archive analysis need the same answer; keep the lookup in one place.
 */
export function loadWechatSelfIds(agentDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const fromEnv = env.TON_WECHAT_SELF_IDS?.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
	if (fromEnv && fromEnv.length > 0) return fromEnv;
	try {
		const raw = JSON.parse(readFileSync(join(getKbDir(agentDir), "wechat.json"), "utf8")) as {
			selfIds?: unknown;
		};
		return Array.isArray(raw.selfIds)
			? raw.selfIds.filter((value): value is string => typeof value === "string" && value.trim() !== "")
			: [];
	} catch {
		return [];
	}
}
