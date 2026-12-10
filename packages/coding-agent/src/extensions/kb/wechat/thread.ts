import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getKbDir } from "../paths.ts";

export interface WechatThreadLine {
	who: string;
	text: string;
	ts: string;
}

export interface WechatThreadReader {
	/** Raw archive lines around the message timestamp; undefined when the index or anchor is missing. */
	threadFor(session: string, ts: string): WechatThreadLine[] | undefined;
	close(): void;
}

/**
 * Read the original WeChat archive around a message instead of trusting the judge's snapshot.
 * The index is local and derived; opening it read-only keeps the collector free to write.
 */
export function openWechatThreadReader(agentDir: string, before = 8, after = 4): WechatThreadReader | undefined {
	const path = join(getKbDir(agentDir), "wechat-index.sqlite");
	if (!existsSync(path)) return undefined;
	const db = new DatabaseSync(path);
	const anchor = db.prepare("SELECT id FROM lines WHERE session = ? AND ts <= ? ORDER BY ts DESC LIMIT 1");
	const around = db.prepare(
		"SELECT who, text, ts FROM lines WHERE session = ? AND id BETWEEN ? AND ? ORDER BY id ASC",
	);
	return {
		threadFor(session, ts) {
			if (!session || !ts) return undefined;
			const row = anchor.get(session, ts) as { id: number } | undefined;
			if (!row) return undefined;
			const lines = around.all(session, row.id - before, row.id + after) as unknown as WechatThreadLine[];
			return lines.map((line) => ({ who: line.who, text: line.text.slice(0, 300), ts: line.ts }));
		},
		close() {
			db.close();
		},
	};
}
