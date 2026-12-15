/**
 * 微信判官（异步批处理）：把新归档消息交给可配置的 OpenAI 兼容模型，判断是否需要本人处理；
 * 命中的写成记忆/任务。默认关闭，失败不阻塞归档。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { recordUsage } from "../../../core/usage-ledger.ts";
import { catalogCost } from "../../assistant/agent-usage.ts";
import { renderExperienceForPrompt } from "../../assistant/experience.ts";
import { createMemoryService } from "../../memory/service.ts";
import { cutoffDay } from "../date.ts";
import { getKbDir } from "../paths.ts";
import { loadJudgeConfig, type WechatJudgeConfig } from "./judge-config.ts";
import { loadWechatNames, sessionPeer } from "./names.ts";
import { loadWechatSelfIds } from "./self-ids.ts";

export { loadJudgeConfig, type WechatJudgeConfig } from "./judge-config.ts";

export interface JudgedLine {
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
	/** 测试注入的当前时间；默认取系统时间。 */
	now?: Date;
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
/** 归档里的合成发送者：不是本人消息，也不是别人发来的正文。 */
const SYNTHETIC_WHO = new Set(["我", "图片OCR", "系统"]);

/** 用户本人在微信里的称呼：judge-context 的「用户本人」行 + 本人 wxid 的显示名。 */
export function judgeSelfAliases(
	context: string,
	names: ReadonlyMap<string, string>,
	selfIds: Iterable<string>,
): string[] {
	const aliases = new Set<string>();
	const match = context.match(/用户本人[：:]\s*([^\n；;]+)/);
	if (match?.[1]) {
		for (const alias of match[1].split(/[/、,，\s]+/)) {
			if (alias.trim()) aliases.add(alias.trim());
		}
	}
	// The same line often adds a parent-group alias in quotes: 被称为「高尚爸爸」.
	const called = context.match(/被称为[「"']?([^」"'；;\n]+)[」"']?/);
	if (called?.[1]) aliases.add(called[1].trim());
	for (const id of selfIds) {
		aliases.add(id);
		const name = names.get(id);
		if (name) aliases.add(name);
	}
	return [...aliases];
}

/** 背景里写的孩子姓名（班级群/家长群里老师 @孩子 = 通知家长）。 */
export function judgeChildAliases(context: string): string[] {
	const aliases: string[] = [];
	for (const line of context.split("\n")) {
		const match = line.match(/^-\s*([^：:，,]{1,12})[：:].*学号/);
		if (match?.[1]?.trim()) aliases.push(match[1].trim());
	}
	return aliases;
}

/** 班级/家长/学校群。 */
export function isSchoolChat(sessionLabel: string): boolean {
	return /班|家长|学校|年级/.test(sessionLabel);
}

function mentionsAlias(text: string, alias: string): boolean {
	const needle = `@${alias}`;
	let index = text.indexOf(needle);
	while (index >= 0) {
		const next = text[index + needle.length];
		// @高亮 后面通常是空格/标点；@高亮亮 这种别的昵称不能算。
		if (next === undefined || /[\s，,。.、:：;；!！?？)）\]】]/.test(next)) return true;
		index = text.indexOf(needle, index + 1);
	}
	return false;
}

/**
 * Deterministic backstop for the model: a group message is only "for me" when it follows my own
 * message or explicitly @s one of my names. Private chats stay model-judged.
 */
export function directedAtMe(line: JudgedLine, afterMe: boolean, aliases: readonly string[]): boolean {
	const group = line.kind === "group" || line.session.includes("@chatroom");
	if (!group) return true;
	if (afterMe) return true;
	return aliases.some((alias) => alias.trim() !== "" && mentionsAlias(line.text, alias.trim()));
}

/** 规则预筛：短回复、表情、自己发的/合成消息不送模型。 */
export function shouldJudge(line: JudgedLine, maxChars: number, selfIds: ReadonlySet<string> = new Set()): boolean {
	const text = line.text.trim();
	if (SYNTHETIC_WHO.has(line.who) || selfIds.has(line.who)) return false;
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

interface ContextLine {
	who: string;
	text: string;
	ts: string;
}

interface LineLabel {
	session: string;
	who: string;
	afterMe: boolean;
	before: ContextLine[];
	after: ContextLine[];
	thread: ContextLine[];
}

async function judgeBatch(
	agentDir: string,
	lines: JudgedLine[],
	config: WechatJudgeConfig,
	fetchImpl: typeof fetch,
	labels: Map<number, LineLabel>,
	context: string,
	experience: string,
): Promise<Map<number, JudgeResult>> {
	const results = new Map<number, JudgeResult>();
	const payload = lines.map((line) => ({
		id: line.id,
		time: line.ts,
		kind: line.kind,
		after_me: labels.get(line.id)?.afterMe === true,
		session: labels.get(line.id)?.session ?? line.session,
		from: labels.get(line.id)?.who ?? line.who,
		text: line.text,
		before: labels.get(line.id)?.before ?? [],
		after: labels.get(line.id)?.after ?? [],
	}));
	const headers: Record<string, string> = { "content-type": "application/json" };
	const key = config.apiKey
		? config.apiKey
		: config.apiKeyEnv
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
				content: `你是消息判官。对每条消息判断是否需要我本人处理。

归属规则（先判断是不是在找我）：
- 私聊：按内容判断。
- 群聊：只有明确 @我，或 after_me=true（紧跟在“我”的发言之后），才算找我。
- before/after 是同一会话的上下文（含我自己的发言）；结合上下文判断对方在回复谁、是不是在找我，不要只看单句。
- 只有 @ 到我的昵称/ID（见背景里的本人称呼）才算 @我；@ 到别人的昵称不算，即使它看起来像占位符；@all 只有带明确截止时间或必须我本人行动时才算。
- 不要因为消息提到“你”、项目名或我的职责就推断在找我；没有 @我且 after_me=false，一律 needs_action=false。

家庭/学校规则：
- 如果背景里有学号对照，用它判断班级群消息是否与我的孩子相关；只有背景指定的那个学号才算相关。
- 班级群只报其他学号时，needs_action=false，不要问用户确认。

其它：商家促销、广告、活动通知、群公告、系统消息一律 needs_action=false；只输出 JSON 数组，元素为 {id, needs_action, due, kind, title}；due 用 YYYY-MM-DD 或空字符串；kind 取 todo|commitment|note；不要输出其它文字。${context ? `\n\n用户背景：\n${context}` : ""}${experience ? `\n\nShui 的经验（自己学到的，不是用户画像）：\n${experience}` : ""}`,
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
		usage?: {
			prompt_tokens?: number;
			completion_tokens?: number;
			prompt_cache_hit_tokens?: number;
			total_tokens?: number;
		};
	};
	if (config.model === "deepseek-flash" && data.usage) {
		const input = data.usage.prompt_tokens ?? 0;
		const output = data.usage.completion_tokens ?? 0;
		const cacheRead = data.usage.prompt_cache_hit_tokens ?? 0;
		const totalTokens = data.usage.total_tokens ?? input + output;
		const usage = {
			input,
			output,
			cacheRead,
			cacheWrite: 0,
			totalTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		usage.cost.total = catalogCost("deepseek-flash", usage) ?? 0;
		try {
			recordUsage(agentDir, { provider: "deepseek", model: "deepseek-flash", usage, source: "triage" });
		} catch {
			// Usage accounting must never break the judge.
		}
	}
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
	const cutoff = config.maxAgeDays > 0 ? cutoffDay(config.maxAgeDays, options.now ?? new Date()) : "";
	const selfIds = new Set(loadWechatSelfIds(agentDir));
	const excludedWho = [...new Set(["我", "图片OCR", "系统", ...selfIds])];
	const whoClause = excludedWho.length ? ` AND who NOT IN (${excludedWho.map(() => "?").join(", ")})` : "";
	let cursor = readCursor(agentDir);
	const memoryService = createMemoryService(agentDir);
	const db = new DatabaseSync(dbPath);
	let lines: JudgedLine[] = [];
	const afterMeById = new Map<number, boolean>();
	const contextById = new Map<number, { before: ContextLine[]; after: ContextLine[]; thread: ContextLine[] }>();
	let maxId = 0;
	try {
		const maxRow = db.prepare("SELECT MAX(id) AS id FROM lines").get() as { id: number | null } | undefined;
		maxId = maxRow?.id ?? 0;
		if (cursor > maxId) {
			// 索引重建后行号归零：有日期过滤时从头扫，老消息会被 SQL 挡掉；
			// 没有日期过滤时才只能跳过积压，避免把整段历史重新判一遍。
			if (config.maxAgeDays > 0) {
				writeCursor(agentDir, 0);
				cursor = 0;
			} else {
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
		} else if (config.maxAgeDays <= 0 && cursor > 0 && maxId - cursor > config.backlogLimit) {
			const skippedBacklog = maxId - cursor;
			writeCursor(agentDir, maxId);
			cursor = maxId;
			return {
				processed: 0,
				memories: 0,
				skipped: 0,
				failed: 0,
				note: `索引重建/首次运行，跳过历史积压 ${skippedBacklog} 条；只处理新消息`,
			};
		}
		// 历史回灌会把几年前的会话插到很大的行号上。日期、发送者都在 SQL 里过滤，
		// 否则一批 5 条全是自己/OCR 时，游标仍要一轮轮往前挪，几万条能拖几周。
		const sql = `SELECT id, day, session, kind, peer, ts, who, text FROM lines
			WHERE id > ?${cutoff ? " AND day >= ?" : ""}${whoClause}
			ORDER BY id ASC LIMIT ?`;
		const params: (string | number)[] = cutoff
			? [cursor, cutoff, ...excludedWho, limit]
			: [cursor, ...excludedWho, limit];
		lines = db.prepare(sql).all(...params) as unknown as JudgedLine[];
		const previousWho = db.prepare(
			"SELECT who FROM lines WHERE session = ? AND day = ? AND id < ? ORDER BY id DESC LIMIT 1",
		);
		const contextStmt = db.prepare(
			"SELECT id, who, text, ts FROM lines WHERE session = ? AND day = ? AND id BETWEEN ? AND ? ORDER BY id ASC",
		);
		const clipContext = (value: string): string => value.slice(0, 300);
		for (const line of lines) {
			const previous = previousWho.get(line.session, line.day, line.id) as { who: string } | undefined;
			afterMeById.set(line.id, previous ? previous.who === "我" || selfIds.has(previous.who) : false);
			const rows = contextStmt.all(line.session, line.day, line.id - 5, line.id + 2) as unknown as Array<
				ContextLine & { id: number }
			>;
			const visible = (row: ContextLine & { id: number }): boolean => row.who !== "图片OCR" && row.who !== "系统";
			const before = rows
				.filter((row) => row.id < line.id && visible(row))
				.slice(-5)
				.map((row) => ({ who: row.who, text: clipContext(row.text), ts: row.ts }));
			const after = rows
				.filter((row) => row.id > line.id && visible(row))
				.slice(0, 2)
				.map((row) => ({ who: row.who, text: clipContext(row.text), ts: row.ts }));
			contextById.set(line.id, {
				before,
				after,
				thread: [...before, { who: line.who, text: clipContext(line.text), ts: line.ts }, ...after].slice(-8),
			});
		}
	} finally {
		db.close();
	}
	if (lines.length === 0) {
		if (cutoff && maxId > cursor) {
			// 剩余全部是过期历史消息：直接推到最新，避免每轮重复扫描。
			writeCursor(agentDir, maxId);
			return {
				processed: 0,
				memories: 0,
				skipped: 0,
				failed: 0,
				note: `没有近 ${config.maxAgeDays} 天内的新消息，跳过历史积压 ${maxId - cursor} 条`,
			};
		}
		return { processed: 0, memories: 0, skipped: 0, failed: 0, note: "没有新消息" };
	}
	const candidates = lines.filter((line) => shouldJudge(line, config.maxChars, selfIds));
	const skipped = lines.length - candidates.length;
	const names = loadWechatNames(agentDir);
	const context =
		config.contextFile && existsSync(config.contextFile) ? readFileSync(config.contextFile, "utf8").trim() : "";
	const selfAliases = judgeSelfAliases(context, names, selfIds);
	const childAliases = judgeChildAliases(context);
	const labels = new Map<number, LineLabel>();
	for (const line of candidates) {
		const peerKey = line.peer.trim() || sessionPeer(line.session);
		const rawContext = contextById.get(line.id);
		const mapContext = (entry: ContextLine): ContextLine => ({
			who: names.get(entry.who.trim()) ?? entry.who,
			text: entry.text,
			ts: entry.ts,
		});
		labels.set(line.id, {
			session: names.get(peerKey) ?? names.get(sessionPeer(line.session)) ?? line.session,
			who: names.get(line.who.trim()) ?? line.who,
			afterMe: afterMeById.get(line.id) === true,
			before: rawContext?.before.map(mapContext) ?? [],
			after: rawContext?.after.map(mapContext) ?? [],
			thread: rawContext?.thread.map(mapContext) ?? [],
		});
	}
	if (candidates.length === 0) {
		writeCursor(agentDir, lines[lines.length - 1]!.id);
		return { processed: lines.length, memories: 0, skipped, failed: 0, note: "全部被规则跳过" };
	}
	let judged: Map<number, JudgeResult>;
	try {
		const experience = renderExperienceForPrompt(agentDir);
		judged = await judgeBatch(agentDir, candidates, config, options.fetchImpl ?? fetch, labels, context, experience);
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
		// The model sometimes treats a group request aimed at someone else as mine. Ignore that.
		// In class/parent groups a teacher's @孩子 is addressed to the parent, so include the child.
		const chatLabel = labels.get(line.id)?.session ?? line.session;
		const aliases = isSchoolChat(chatLabel) ? [...selfAliases, ...childAliases] : selfAliases;
		if (!directedAtMe(line, labels.get(line.id)?.afterMe === true, aliases)) continue;
		const wantsAction = result.needs_action === true || result.kind === "todo" || result.kind === "commitment";
		if (!wantsAction) continue;
		// 两台机器的本地行号不同，用内容指纹做跨节点幂等键，避免同一消息各写一份。
		const messageKey = createHash("sha1")
			.update([line.session, line.day, line.ts, line.who, line.text].join("\u0000"))
			.digest("hex");
		const label = labels.get(line.id);
		const sessionLabel = label?.session || line.session;
		const whoLabel = label?.who || line.who;
		await memory.write({
			title: result.title?.trim() || line.text.slice(0, 60),
			body: `${sessionLabel} ${whoLabel}: ${line.text}`,
			kind: "todo",
			due: result.due?.trim() || undefined,
			needsAction: true,
			peer: line.session,
			session: line.session,
			writer: "judge",
			idempotencyKey: `wechat-judge:${messageKey}`,
			meta: {
				msg_id: line.id,
				msg_key: messageKey,
				wechat_day: line.day,
				wechat_ts: line.ts,
				wechat_peer: line.peer,
				wechat_session_name: sessionLabel,
				wechat_who_name: whoLabel,
				wechat_text: line.text,
				wechat_kind: line.kind,
				wechat_after_me: afterMeById.get(line.id) === true,
				wechat_context: labels.get(line.id)?.thread ?? [],
			},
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
