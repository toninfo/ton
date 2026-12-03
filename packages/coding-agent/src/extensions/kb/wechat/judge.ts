/**
 * 微信判官（异步批处理）：把新归档消息交给可配置的 OpenAI 兼容模型，判断是否需要本人处理；
 * 命中的写成记忆/任务。默认关闭，失败不阻塞归档。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createMemoryService } from "../../memory/service.ts";
import { getKbDir } from "../paths.ts";
import { loadJudgeConfig, type WechatJudgeConfig } from "./judge-config.ts";

export { loadJudgeConfig, type WechatJudgeConfig } from "./judge-config.ts";

interface JudgedLine {
	id: number;
	day: string;
	session: string;
	kind: string;
	peer: string;
	ts: string;
	who: string;
	text: string;
}

interface JudgeResult {
	needs_action?: boolean;
	due?: string;
	kind?: string;
	title?: string;
}

export interface JudgeRunOptions {
	limit?: number;
	fetchImpl?: typeof fetch;
}

export interface JudgeRunResult {
	processed: number;
	memories: number;
	skipped: number;
	failed: number;
	note: string;
}

const NOISE_RE = /^(收到|好的?|嗯+|ok|OK|谢谢|多谢|👍|\[(强|OK|抱拳|玫瑰)\])$/;
const EMOJI_ONLY_RE = /^[\p{Emoji}\p{P}\p{Z}\s]+$/u;

/** 规则预筛：短回复、表情、系统消息不送模型。 */
export function shouldJudge(line: JudgedLine, maxChars: number): boolean {
	const text = line.text.trim();
	if (line.who === "我") return false;
	if (text.length < 6) return false;
	if (NOISE_RE.test(text)) return false;
	if (EMOJI_ONLY_RE.test(text)) return false;
	if (text.length > maxChars) return false;
	return true;
}

function cursorPath(agentDir: string): string {
	return join(getKbDir(agentDir), "judge-cursor.json");
}

function readCursor(agentDir: string): number {
	const path = cursorPath(agentDir);
	if (!existsSync(path)) return 0;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { lastLineId?: unknown };
		return typeof raw.lastLineId === "number" ? raw.lastLineId : 0;
	} catch {
		return 0;
	}
}

function writeCursor(agentDir: string, lastLineId: number): void {
	mkdirSync(getKbDir(agentDir), { recursive: true });
	const path = cursorPath(agentDir);
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify({ lastLineId })}\n`, "utf8");
	renameSync(tmp, path);
}

function chatEndpoint(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return /\/v1$/.test(trimmed) ? `${trimmed}/chat/completions` : `${trimmed}/v1/chat/completions`;
}

function extractJsonArray(text: string): unknown[] {
	const start = text.indexOf("[");
	const end = text.lastIndexOf("]");
	if (start === -1 || end <= start) return [];
	try {
		const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

async function judgeBatch(
	lines: JudgedLine[],
	config: WechatJudgeConfig,
	fetchImpl: typeof fetch,
): Promise<Map<number, JudgeResult>> {
	const results = new Map<number, JudgeResult>();
	const payload = lines.map((line) => ({
		id: line.id,
		time: line.ts,
		session: line.session,
		from: line.who,
		text: line.text,
	}));
	const headers: Record<string, string> = { "content-type": "application/json" };
	const key = config.apiKeyEnv
		? process.env[config.apiKeyEnv]
		: config.apiKeyFile
			? readFileSync(config.apiKeyFile, "utf8").trim()
			: undefined;
	if (key) headers.authorization = `Bearer ${key}`;
	const body = JSON.stringify({
		model: config.model,
		temperature: 0,
		messages: [
			{
				role: "system",
				content:
					"你是消息判官。对每条消息判断是否需要我本人处理。只输出 JSON 数组，元素为 {id, needs_action, due, kind, title}；due 用 YYYY-MM-DD 或空字符串；kind 取 todo|commitment|note；不要输出其它文字。",
			},
			{ role: "user", content: JSON.stringify(payload) },
		],
	});
	const response = await fetchImpl(chatEndpoint(config.baseUrl), {
		method: "POST",
		headers,
		body,
		signal: AbortSignal.timeout(config.timeoutSeconds * 1000),
	});
	if (!response.ok) throw new Error(`judge HTTP ${response.status}`);
	const data = (await response.json()) as {
		choices?: Array<{ message?: { content?: string } }>;
	};
	const content = data.choices?.[0]?.message?.content ?? "";
	for (const item of extractJsonArray(content)) {
		if (!item || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		const id = typeof record.id === "number" ? record.id : Number(record.id);
		if (!Number.isFinite(id)) continue;
		results.set(id, {
			needs_action: record.needs_action === true,
			due: typeof record.due === "string" ? record.due : undefined,
			kind: typeof record.kind === "string" ? record.kind : undefined,
			title: typeof record.title === "string" ? record.title : undefined,
		});
	}
	return results;
}

export async function runWechatJudge(agentDir: string, options: JudgeRunOptions = {}): Promise<JudgeRunResult> {
	const config = loadJudgeConfig(agentDir);
	if (!config.enabled)
		return { processed: 0, memories: 0, skipped: 0, failed: 0, note: "判官未启用（kb/judge.json enabled=false）" };
	if (!config.baseUrl.trim() || !config.model.trim()) {
		return { processed: 0, memories: 0, skipped: 0, failed: 0, note: "判官未配置 baseUrl/model" };
	}
	const dbPath = join(getKbDir(agentDir), "wechat-index.sqlite");
	if (!existsSync(dbPath)) return { processed: 0, memories: 0, skipped: 0, failed: 0, note: "微信索引不存在" };
	const limit = Math.max(1, options.limit ?? config.limitPerRun);
	let cursor = readCursor(agentDir);
	const memoryService = createMemoryService(agentDir);
	try {
		const known = await memoryService.list({ status: "all", limit: 100000 });
		let maxMemoryId = cursor;
		for (const item of known) {
			const msgId = typeof item.meta.msg_id === "number" ? item.meta.msg_id : Number(item.meta.msg_id ?? NaN);
			if (Number.isFinite(msgId) && msgId > maxMemoryId) maxMemoryId = msgId;
		}
		if (maxMemoryId > cursor) {
			writeCursor(agentDir, maxMemoryId);
			cursor = maxMemoryId;
		}
	} catch {
		// 读共享记忆失败就沿用本地游标
	}
	const db = new DatabaseSync(dbPath);
	let lines: JudgedLine[] = [];
	try {
		const maxRow = db.prepare("SELECT MAX(id) AS id FROM lines").get() as { id: number | null } | undefined;
		const maxId = maxRow?.id ?? 0;
		if (cursor > 0 && (cursor > maxId || maxId - cursor > config.backlogLimit)) {
			const skippedBacklog = Math.max(0, maxId - cursor);
			writeCursor(agentDir, maxId);
			cursor = maxId;
			if (skippedBacklog > 0) {
				return {
					processed: 0,
					memories: 0,
					skipped: 0,
					failed: 0,
					note: `索引重建/首次运行，跳过历史积压 ${skippedBacklog} 条；只处理新消息`,
				};
			}
		}
		lines = db
			.prepare("SELECT id, day, session, kind, peer, ts, who, text FROM lines WHERE id > ? ORDER BY id ASC LIMIT ?")
			.all(cursor, limit) as unknown as JudgedLine[];
	} finally {
		db.close();
	}
	if (lines.length === 0) return { processed: 0, memories: 0, skipped: 0, failed: 0, note: "没有新消息" };
	const candidates = lines.filter((line) => shouldJudge(line, config.maxChars));
	const skipped = lines.length - candidates.length;
	if (candidates.length === 0) {
		writeCursor(agentDir, lines[lines.length - 1]!.id);
		return { processed: lines.length, memories: 0, skipped, failed: 0, note: "全部被规则跳过" };
	}
	let judged: Map<number, JudgeResult>;
	try {
		judged = await judgeBatch(candidates, config, options.fetchImpl ?? fetch);
	} catch (error) {
		return {
			processed: 0,
			memories: 0,
			skipped,
			failed: candidates.length,
			note: `判官调用失败：${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const memory = memoryService;
	let memories = 0;
	for (const line of candidates) {
		const result = judged.get(line.id);
		if (!result) continue;
		const wantsAction = result.needs_action === true || result.kind === "todo" || result.kind === "commitment";
		if (!wantsAction) continue;
		await memory.write({
			title: result.title?.trim() || line.text.slice(0, 60),
			body: `${line.session} ${line.who}: ${line.text}`,
			kind: "todo",
			due: result.due?.trim() || undefined,
			needsAction: true,
			peer: line.session,
			session: line.session,
			writer: "judge",
			idempotencyKey: `wechat-judge:${line.id}:${result.title?.trim() ?? ""}`,
			meta: { msg_id: line.id, wechat_day: line.day, wechat_peer: line.peer },
		});
		memories += 1;
	}
	writeCursor(agentDir, lines[lines.length - 1]!.id);
	return {
		processed: lines.length,
		memories,
		skipped,
		failed: 0,
		note: `判官完成：检查 ${lines.length}，新建记忆 ${memories}，跳过 ${skipped}`,
	};
}
