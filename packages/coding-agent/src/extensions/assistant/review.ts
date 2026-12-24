/**
 * Daily review of existing inbox items by Ton's base agent.
 *
 * One item per model call: the prompt carries only that item's context and the agent may use
 * existing read-only tools (mail/wechat/kb/memory/zentao/git) to verify. No vendor-specific API
 * and no lifecycle engine.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CIFS_REDLINE } from "../../core/cifs-safety.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { runAutoTask } from "../auto-task.ts";
import { toStored } from "../time.ts";
import { acquireNamedLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";
import { resolveWorkspace } from "./repo-match.ts";
import { loadSettings } from "./settings.ts";
import { MEMORY_SERVER, resolveMemoryWriter } from "./sources/memory.ts";
import { AssistantStore } from "./store.ts";
import type { AssistantSettings, ItemRow } from "./types.ts";
import { isRecord } from "./util.ts";
import { isFlowUpdateItem, parsePayload } from "./view.ts";

export type ReviewVerdict = "done" | "obsolete" | "keep" | "needs_user";

export interface ReviewVerdictResult {
	item: ItemRow;
	verdict: ReviewVerdict;
	confidence: number;
	reason: string;
	evidence?: string;
	model?: boolean;
	error?: string;
}

export interface ReviewResult {
	ok: boolean;
	checked: number;
	done: number;
	obsolete: number;
	keep: number;
	needs_user: number;
	failed: number;
	locked?: boolean;
	dry_run?: boolean;
	items: ReviewVerdictResult[];
}

export interface ReviewOptions {
	/** Tick-spawned run: respects `review.enabled` and the daily hour. */
	auto?: boolean;
	limit?: number;
	dryRun?: boolean;
	now?: Date;
}

const REVIEW_LOCK_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const REVIEW_COOLDOWN_MS = 20 * 60 * 60 * 1000;
const REVIEW_TAIL = 8000;

function localDay(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function detailOf(detail: string | null): Record<string, unknown> {
	try {
		const parsed = JSON.parse(detail ?? "{}");
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function readTail(path: string): string {
	try {
		return readFileSync(path, "utf8").slice(-REVIEW_TAIL);
	} catch {
		return "";
	}
}

export function parseReview(
	text: string,
): { verdict: ReviewVerdict; confidence: number; reason: string; evidence?: string } | undefined {
	const matches = [...text.matchAll(/\{[\s\S]*?\}/g)];
	for (const match of matches.reverse()) {
		try {
			const parsed = JSON.parse(match[0]) as Record<string, unknown>;
			const verdict = parsed.verdict;
			if (verdict !== "done" && verdict !== "obsolete" && verdict !== "keep" && verdict !== "needs_user") continue;
			const confidence = typeof parsed.confidence === "number" ? Math.max(0, Math.min(1, parsed.confidence)) : 0.5;
			return {
				verdict,
				confidence,
				reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 500) : "",
				evidence: typeof parsed.evidence === "string" ? parsed.evidence.slice(0, 1000) : undefined,
			};
		} catch {
			// Keep scanning older JSON-looking fragments.
		}
	}
	return undefined;
}

/** Exported for the unit tests; the prompt is deliberately vendor-neutral. */
export function reviewPrompt(item: ItemRow, settings: AssistantSettings, notes: string): string {
	const payload = parsePayload(item);
	const sourcePath = typeof payload.path === "string" ? payload.path : "";
	const refs = isRecord(payload.refs) ? payload.refs : {};
	const payloadSummary = JSON.stringify(
		{
			channel: payload.channel,
			path: sourcePath,
			url: payload.url,
			due_at: payload.due_at,
			priority: payload.priority,
			refs,
			attrs: isRecord(payload.attrs) ? payload.attrs : undefined,
		},
		null,
		2,
	).slice(0, 2500);
	const workspace = resolveWorkspace(settings, payload, `${item.title}\n${item.context ?? ""}`);
	return [
		"你是 ton 的待办复查员。只读核验，不要修改文件、不要改外部系统、不要发送消息。",
		"判断这一条现在是否还需要用户处理。不要为了清空待办而勉强关闭。",
		"",
		`标题：${item.title}`,
		`状态：${item.state} · 优先级：${item.urgency} · 来源：${item.server}/${item.stream}`,
		`首次出现：${item.first_seen_at}`,
		item.context ? `上下文：${item.context}` : "",
		item.why ? `说明：${item.why}` : "",
		sourcePath ? `来源文件：${sourcePath}` : "",
		workspace ? `工作区：${workspace.path}` : "",
		"",
		"来源摘要：",
		payloadSummary,
		"",
		"最近的处理记录：",
		notes || "（无）",
		"",
		"判定标准：",
		"- done：已有证据表明这项工作已经完成；",
		"- obsolete：通知已过期、问题已恢复、已经不需要用户处理（例如日额度通知过了当天）；",
		"- keep：仍然需要用户，但没有理由关闭；",
		"- needs_user：需要用户本人决定，不要替用户做价值判断。",
		"必须有可复核的证据：引用消息日期、文件、commit、CI、禅道/任务状态或数据库结果。",
		"没有证据就判 keep 或 needs_user，不要猜。",
		CIFS_REDLINE,
		'只输出一个 JSON 对象，不要 Markdown：{"verdict":"done|obsolete|keep|needs_user","confidence":0.0,"reason":"...","evidence":"..."}',
	]
		.filter(Boolean)
		.join("\n");
}

function notesForPrompt(store: AssistantStore, item: ItemRow): string {
	return store
		.notesForItem(item.id, 0)
		.slice(-8)
		.map((event) => {
			const detail = detailOf(event.detail);
			return `- ${event.ts} [${String(detail.status ?? event.action)}] ${String(detail.message ?? "")}${detail.evidence ? ` · 证据：${String(detail.evidence)}` : ""}`;
		})
		.join("\n");
}

async function reviewOne(
	agentDir: string,
	store: AssistantStore,
	item: ItemRow,
	settings: AssistantSettings,
	dryRun: boolean,
): Promise<ReviewVerdictResult> {
	const notes = notesForPrompt(store, item);
	const prompt = reviewPrompt(item, settings, notes);
	const logPath = join(getAssistantDir(agentDir), "review", `${item.id}.log`);
	const payload = parsePayload(item);
	const workspace = resolveWorkspace(settings, payload, `${item.title}\n${item.context ?? ""}`);
	const result = await runAutoTask({
		name: `review:${item.title}`.slice(0, 60),
		agentDir,
		cwd: workspace?.path ?? homedir(),
		prompt,
		timeoutSeconds: Math.max(30, Math.min(900, settings.review.timeoutSeconds)),
		logPath,
		env: { TON_REVIEW_ITEM: item.id },
	});
	const parsed = parseReview(readTail(logPath));
	if (!parsed) {
		return {
			item,
			verdict: "needs_user",
			confidence: 0,
			reason: result.ok ? "复查 Agent 没有给出可解析的结论" : `复查 Agent 运行失败：${result.status}`,
			model: true,
			error: result.error,
		};
	}
	if ((parsed.verdict === "done" || parsed.verdict === "obsolete") && !parsed.evidence?.trim()) {
		parsed.verdict = "needs_user";
		parsed.reason = `复查结论缺少证据，未自动关闭：${parsed.reason}`;
		parsed.confidence = 0;
	}
	if (!dryRun) {
		store.event({
			now: new Date(),
			actor: "system",
			action: "reviewed",
			itemId: item.id,
			detail: {
				verdict: parsed.verdict,
				confidence: parsed.confidence,
				reason: parsed.reason,
				...(parsed.evidence ? { evidence: parsed.evidence } : {}),
				model: true,
			},
		});
		if (settings.review.autoClose && (parsed.verdict === "done" || parsed.verdict === "obsolete")) {
			if (item.server === MEMORY_SERVER) {
				await resolveMemoryWriter(agentDir).write(
					item.stream,
					item.item_key,
					parsed.verdict === "done" ? "done" : "cancel",
				);
			}
			store.setState(item.id, {
				to: "done",
				now: new Date(),
				actor: "system",
				reason: `review_${parsed.verdict}`,
			});
		}
	}
	return { item, ...parsed, model: true };
}

/**
 * Items eligible for daily review: visible inbox rows not reviewed in the last cooldown window,
 * oldest first. Flow updates are hidden rows attached to a task card, so they are skipped here.
 */
export function reviewCandidates(store: AssistantStore, recent: ReadonlySet<string>, limit: number): ItemRow[] {
	return store
		.listByStates(["new", "reported", "later", "ignored"])
		.filter((item) => !isFlowUpdateItem(item) && !recent.has(item.id))
		.sort((a, b) => a.first_seen_at.localeCompare(b.first_seen_at))
		.slice(0, Math.max(1, limit));
}

/** Run the daily review synchronously; the tick only spawns a detached child. */
export async function runReview(agentDir: string, options: ReviewOptions = {}): Promise<ReviewResult> {
	const settings = loadSettings(agentDir).settings;
	if (options.auto && !settings.review.enabled) {
		return { ok: true, checked: 0, done: 0, obsolete: 0, keep: 0, needs_user: 0, failed: 0, items: [] };
	}
	const now = options.now ?? new Date();
	const lock = await acquireNamedLock(
		agentDir,
		"review",
		{ mode: options.auto ? "auto" : "manual" },
		0,
		REVIEW_LOCK_MAX_AGE_MS,
	);
	if (!lock) {
		return { ok: true, checked: 0, done: 0, obsolete: 0, keep: 0, needs_user: 0, failed: 0, locked: true, items: [] };
	}
	const store = AssistantStore.open(agentDir);
	try {
		const recent = new Set(
			(
				store.db
					.prepare("SELECT item_id FROM events WHERE action = 'reviewed' AND ts > ?")
					.all(toStored(new Date(now.getTime() - REVIEW_COOLDOWN_MS))) as Array<{ item_id: string }>
			).map((row) => row.item_id),
		);
		const candidates = reviewCandidates(store, recent, options.limit ?? settings.review.maxItems);
		const items: ReviewVerdictResult[] = [];
		for (const item of candidates) {
			try {
				items.push(await reviewOne(agentDir, store, item, settings, options.dryRun === true));
			} catch (error) {
				items.push({
					item,
					verdict: "needs_user",
					confidence: 0,
					reason: `复查失败：${error instanceof Error ? error.message : String(error)}`,
					error: String(error),
				});
			}
		}
		const count = (verdict: ReviewVerdict) => items.filter((entry) => entry.verdict === verdict).length;
		return {
			ok: true,
			checked: items.length,
			done: count("done"),
			obsolete: count("obsolete"),
			keep: count("keep"),
			needs_user: count("needs_user"),
			failed: items.filter((entry) => entry.error).length,
			...(options.dryRun ? { dry_run: true } : {}),
			items,
		};
	} finally {
		store.close();
		lock.release();
	}
}

/** Tick hook: spawn `ton assistant review --auto --json` once per local day. */
export function maybeRequestReview(options: {
	agentDir: string;
	settings: AssistantSettings;
	store: AssistantStore;
	now: Date;
}): boolean {
	const { agentDir, settings, store, now } = options;
	if (!settings.review.enabled || now.getHours() < settings.review.hour) return false;
	const today = localDay(now);
	if (store.getCursor("review_date") === today) return false;
	if (!store.listByStates(["new", "reported", "later", "ignored"]).some((item) => !isFlowUpdateItem(item)))
		return false;
	store.setCursor("review_date", today, now);
	const [command, ...prefix] = tonCommand();
	const child = spawn(command, [...prefix, "assistant", "review", "--auto", "--json"], {
		cwd: agentDir,
		stdio: "ignore",
		detached: process.platform !== "win32",
		windowsHide: true,
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.on("error", () => {});
	child.unref();
	return true;
}
