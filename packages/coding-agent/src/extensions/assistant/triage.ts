/**
 * One cheap model call per tick decides which candidates are worth interrupting the user for.
 * Policy (quiet hours, caps, cooldown) is code and runs after this; the model cannot bypass it.
 *
 * Candidates are described by the contract's field blocks (reply / doc / due_at / refs), not by
 * a source name, so any server implementing the contract triages the same way.
 */

import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../../core/extensions/types.ts";
import { formatLocalIso, parseDue, relativeZh } from "../time.ts";
import { emailSummaryLines } from "./email-meta.ts";
import { shuiSystem } from "./profile/prompt.ts";
import { runShuiTaskAgent, type ShuiTaskAgentRunner } from "./shui-task-agent.ts";
import { SUGGESTED, type Suggested, URGENCIES, type Urgency } from "./types.ts";
import { clip, isRecord, str } from "./util.ts";

export interface TriageCandidate {
	id: string;
	server: string;
	stream: string;
	title: string;
	context: string;
	urgencyHint: Urgency;
	observedAt: string;
	payload: Record<string, unknown>;
	/** The source's suggestion; the model may choose another. */
	suggested?: Suggested;
}

export type AutoKind = "agent" | "draft" | "none";

export interface TriageItem {
	candidate_id: string;
	urgency: Urgency;
	title: string;
	why: string;
	suggested: Suggested;
	/** What ton may do without a click: draft a reply, take local work, or only report. */
	handle: AutoKind;
}

export interface TriageDecision {
	report: boolean;
	reason: string;
	items: TriageItem[];
}

export type TriageResult =
	| { ok: true; decision: TriageDecision; calls: number; dropped: string[] }
	| { ok: false; error: string; calls: number };

import { DEFAULT_ASSISTANT_NAME } from "./profile/core.ts";

const SYSTEM_TEMPLATE = `你是特助:{{NAME}}，是用户本人的特助。判断哪些候选值得现在打扰用户。
规则：
- 报出值得让用户知道、需要用户本人决策/动手，或者需要交给你（特助）自动处理/准备的事；能由你自主完成或准备的事项（包括自主发低风险内部提醒/同步邮件）也要照常报出来，并把 handle 设为 agent，不要因为「可以自动处理」就丢弃。纯噪音或完全没价值的才不报。
- 已经在处理中的事不重复报。
- reply 表示一段会话：看 last_incoming_at（对方最后一条）、mention（me 是点名用户，all 是 @所有人）和 pending。
  群消息除非 mention 为 me，否则不报；mention 为 all 的通知只在有截止时间或需要用户本人行动时报。
  last_me_at 晚于 last_incoming_at 时，用户已经回过了。
- doc 表示归档文档/邮件：按文档日期陈述，不要声称「刚刚收到」；automated 为 true 的是自动通知，
  同一来源的重复通知最多报一条。
- 来源为 ton-memory、生成者为 judge 的 tasks：如果是群聊，只有明确 @你或标注「紧跟我的发言」才报；
  标题/why 里的“点名/需要说明”只是上游判官摘要，不是点名证据；@ 到别人的昵称不算点名。
- thread 是原始微信上下文（who/text/ts）；判断是否在找你时以 thread 和 context 原文为准。
  title/why/summary 是上游判官加工过的，可能丢上下文或判断错，只能作为提示。
- due_at/remind 表示有截止要求：按给出的本地截止时间陈述紧迫性，不要编造，也不要把 UTC 原文照抄。
  remind.before_hours 是用户要求的提前提醒窗口；条目只有进入窗口或被延后后才会出现在这里。
  不要只因为「距截止还有几小时/一天」就一律不报：需要提前准备、确认或执行的照常报出；
  若确实要等未来事件发生才能核验，可以不报，ton 会在到期时重新送来判断。
- priority 是来源给出的参考优先级，可以调整但要有理由。
- 宁少勿多：纯噪音、广告、自动通知，或你确实不确定有没有价值的才不报；明确需要处理/回复/完成的需求要报，并默认选 handle="agent" 走通用自动处理，只有必须用户本人亲自回复时才选 draft。
- 尊重「用户偏好」里的每一条，但「邮件类默认降级」只适用于营销、自动通知、订阅或重复通知类邮件。明确来自同事/内部发件人、正文提出具体问题或请求（需要回复、确认或处理）的邮件，不得因为泛化的「邮件类默认降级」偏好或经验而静默；此类邮件至少 report=true，默认选 handle="agent" 交给特助通用自动处理流程去查清、执行和回复，只有明确必须用户本人亲自回复时才选 handle="draft"。
- title 不超过 40 字。why 用一句话说明为什么现在找用户（截止、谁在等），不超过 60 字；
  不要写「今天新建 / 昨天 / X 分钟前 / X 小时前 / 刚刚」这类相对时间；why 可能在几天后仍被展示，一律用具体日期或时刻。
- suggested 取值：draft_reply（需要回复消息）、open（需要打开来源处理）、none。
- handle 决定 tick 是否自动处理，所有收到的需求走同一套通用流程：agent=交给通用自动处理代理，先判断有没有把握把这件事办完：能查清、能执行、能回复的直接完成并回复/同步结果（包括内部同事邮件、会话提问、任务、查询、脚本、文档、数据整理、只读排查、可回滚对外操作）；不确定、缺信息或高风险时由代理停下问用户。draft=只起草回复（仅用于确实需要用户本人亲自回复、且无法由代理直接办结的事项）；none=只汇报。
  只读动作（知识库/禅道/Jenkins/CI 查询、git log/status、只读 SQL、SSH 只读排查、curl GET）和可回滚的对外动作直接选 agent；高风险动作（外部或未知收件人、敏感信息、承诺/价格/合同/法律/人事、删除远端数据、force push、支付、生产库写入/迁移、权限/凭证变更）也选 agent，代理会先停下请求用户确认，不会直接执行。
  低风险内部提醒邮件/同步/回复邮件（同事、内部发件人）也选 agent，代理会自行评估风险后直接发送并做防重复，不要默认降级成 draft。
  draft 只用于确实有 reply 会话或 doc 邮件、且能看到对方消息内容、但需要用户本人回复的事项；没有会话/邮件正文的纯任务一律不用 draft。
提交方式：需要提交时调用一次 shui_triage_submit，传入 report、reason、items。
items 每条包含 candidate_id、urgency、title、why、suggested、handle；不要输出 JSON 文本或其它格式。
不报时传 report=false、reason="为什么不报"、items=[]。`;

export function buildTriageSystemPrompt(name?: string): string {
	return SYSTEM_TEMPLATE.replaceAll("{{NAME}}", name?.trim() || DEFAULT_ASSISTANT_NAME);
}

export const SYSTEM_PROMPT = buildTriageSystemPrompt();

const RETRY_HINT = "上一次没有提交有效的 triage 结果。请调用一次 shui_triage_submit 提交 report、reason、items。";
const MAX_ITEMS = 8;

function replyLines(reply: Record<string, unknown>): string[] {
	const parts: string[] = [];
	const pending = Array.isArray(reply.pending) ? reply.pending : [];
	const last = isRecord(reply) && reply.text ? `${str(reply.sender)}: ${clip(str(reply.text), 120)}` : "";
	const recent = pending
		.filter(isRecord)
		.slice(-3)
		.map((message) => `${str(message.sender)}: ${clip(str(message.text), 120)}`);
	parts.push(pending.length > 0 ? `未回 ${pending.length} 条` : "会话");
	if (reply.mention) parts.push(`@${String(reply.mention)}`);
	parts.push(recent.length > 0 ? recent.join(" / ") : last);
	if (reply.last_me_at) parts.push(`我最后回复 ${str(reply.last_me_at)}`);
	return parts.filter(Boolean);
}

/** What the model sees about a candidate: the contract's field blocks, never the raw record. */
function summarize(candidate: TriageCandidate): string {
	const payload = candidate.payload;
	const parts: string[] = [];
	const reply = isRecord(payload.reply) ? payload.reply : undefined;
	if (reply) parts.push(...replyLines(reply));
	if (isRecord(payload.doc) && !isRecord(payload.email)) {
		const doc = payload.doc;
		parts.push(
			`文档${str(doc.from) ? `：${clip(str(doc.from), 60)}` : ""}${doc.automated === true ? "（自动通知）" : ""}`,
		);
	}
	if (isRecord(payload.email)) parts.push(...emailSummaryLines(payload));
	for (const [key, label] of [
		["origin", "来源"],
		["writer", "生成者"],
		["type", "类型"],
		["status", "状态"],
		["pri", "优先级"],
		["severity", "严重"],
		["deadline", "截止"],
	] as const) {
		if (payload[key]) parts.push(`${label} ${str(payload[key])}`);
	}
	for (const key of ["steps", "desc", "body"] as const) {
		if (payload[key]) parts.push(clip(str(payload[key]), 160));
	}
	const due = parseDue(payload.due_at);
	if (due) parts.push(`截止 ${formatLocalIso(due)}（本地时间）`);
	if (isRecord(payload.remind)) {
		const remind = payload.remind;
		const cadence: string[] = [];
		if (typeof remind.before_hours === "number" && remind.before_hours > 0) {
			cadence.push(`提前 ${remind.before_hours} 小时提醒`);
		}
		if (typeof remind.every_hours === "number" && remind.every_hours > 0) {
			cadence.push(`每 ${remind.every_hours} 小时重复`);
		}
		if (cadence.length > 0) parts.push(cadence.join("、"));
	}
	if (payload.kind === "group") parts.push("群聊");
	else if (payload.kind === "dm") parts.push("私聊");
	if (payload.after_me === true) parts.push("紧跟我的发言");
	if (payload.expires_at) parts.push(`过期 ${str(payload.expires_at)}`);
	if (isRecord(payload.refs)) parts.push(`关联 ${Object.keys(payload.refs).join("/")}`);
	if (isRecord(payload.attrs)) parts.push(clip(JSON.stringify(payload.attrs), 160));
	return parts.filter(Boolean).join(" | ");
}

export function buildUserPrompt(
	candidates: readonly TriageCandidate[],
	prefs: string,
	now: Date,
	experience = "",
	assistantName?: string,
): string {
	const lines = candidates.map((candidate) => {
		const observed = new Date(candidate.observedAt);
		const thread = Array.isArray(candidate.payload.thread) ? candidate.payload.thread.slice(-8) : undefined;
		return JSON.stringify({
			id: candidate.id,
			server: candidate.server,
			stream: candidate.stream,
			title: candidate.title,
			context: candidate.context,
			time: `${formatLocalIso(observed)}（${relativeZh(observed, now)}）`,
			urgencyHint: candidate.urgencyHint,
			thread,
			summary: summarize(candidate),
		});
	});
	const experienceBlock = experience.trim()
		? [
				`${assistantName?.trim() || DEFAULT_ASSISTANT_NAME} 的经验（自己学到的判断规则，不是用户画像；优先于画像推测）：`,
				experience.trim(),
				"",
			]
		: [];
	return [
		`现在是 ${formatLocalIso(now)}（${["周日", "周一", "周二", "周三", "周四", "周五", "周六"][now.getDay()]}）。`,
		"",
		"用户画像与提醒偏好：",
		prefs.trim() || "（无）",
		"",
		...experienceBlock,
		`候选（${candidates.length} 条，每行一个 JSON）：`,
		...lines,
	].join("\n");
}

/** The first balanced JSON object in the text, ignoring code fences and prose around it. */
export function extractJson(text: string): unknown {
	const cleaned = text.replace(/```(?:json)?/gi, "").trim();
	const start = cleaned.indexOf("{");
	if (start === -1) throw new Error("no JSON object in model output");
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < cleaned.length; i++) {
		const char = cleaned[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return JSON.parse(cleaned.slice(start, i + 1));
	}
	throw new Error("unterminated JSON object in model output");
}

/** Relative recency in stored text goes stale; keep the fact and drop the clock. */
function withoutRelativeTime(text: string): string {
	return text.replace(/\d+\s*(?:分钟|小时|天)\s*前/g, "此前").replace(/刚刚/g, "此前");
}

function plain(text: string, max: number): string {
	return clip(withoutRelativeTime(text.replace(/[*_`#>[\]]/g, "").replace(/\s+/g, " ")), max);
}

/**
 * Validate the model's answer: unknown candidate ids are dropped, fields are clamped, and a
 * `report: false` with items counts as a report (the model contradicted itself; prefer reporting).
 */
export function validateDecision(
	value: unknown,
	candidates: readonly TriageCandidate[],
): { decision: TriageDecision; dropped: string[] } {
	if (!isRecord(value)) throw new Error("model output is not a JSON object");
	const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
	const rawItems = Array.isArray(value.items) ? value.items : [];
	const items: TriageItem[] = [];
	const dropped: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawItems) {
		if (!isRecord(raw)) continue;
		const id = str(raw.candidate_id);
		const candidate = byId.get(id);
		if (!candidate || seen.has(id)) {
			if (id) dropped.push(id);
			continue;
		}
		seen.add(id);
		const urgency = URGENCIES.includes(raw.urgency as Urgency) ? (raw.urgency as Urgency) : candidate.urgencyHint;
		const suggested = SUGGESTED.includes(raw.suggested as Suggested)
			? (raw.suggested as Suggested)
			: (candidate.suggested ?? "none");
		const handle = raw.handle === "agent" || raw.handle === "draft" ? raw.handle : "none";
		items.push({
			candidate_id: id,
			urgency,
			title: plain(str(raw.title) || candidate.title, 40),
			why: plain(str(raw.why), 60),
			suggested,
			handle,
		});
		if (items.length >= MAX_ITEMS) break;
	}
	const report = items.length > 0;
	const reason = plain(str(value.reason), 80) || (report ? `${items.length} 条值得现在处理` : "没有需要打扰的事");
	return { decision: { report, reason, items }, dropped };
}

function createTriageTool(capture: { raw?: unknown }): ToolDefinition {
	return defineTool({
		name: "shui_triage_submit",
		label: "提交 triage 判断",
		description: "提交本轮候选的 triage 结果；只调用一次。",
		parameters: Type.Object({
			report: Type.Optional(Type.Boolean()),
			reason: Type.Optional(Type.String()),
			items: Type.Optional(
				Type.Array(
					Type.Object({
						candidate_id: Type.String(),
						urgency: Type.Optional(Type.String()),
						title: Type.Optional(Type.String()),
						why: Type.Optional(Type.String()),
						suggested: Type.Optional(Type.String()),
						handle: Type.Optional(Type.String()),
					}),
				),
			),
		}),
		execute: async (_toolCallId, params) => {
			if (capture.raw !== undefined) {
				return {
					content: [{ type: "text" as const, text: "本轮已经提交过 triage 结果，不要重复调用。" }],
					details: {},
				};
			}
			capture.raw = params;
			return { content: [{ type: "text" as const, text: "已提交 triage 结果。" }], details: {} };
		},
	});
}

export async function runTriage(options: {
	agentDir: string;
	cwd?: string;
	candidates: readonly TriageCandidate[];
	prefs: string;
	/** Shui's persona (identity.md); empty keeps the built-in prompt only. */
	identity?: string;
	/** Shui's own learned decision rules (experience.json), separate from the user profile. */
	experience?: string;
	/** Display name used in the built-in prompt when no persona overrides it. */
	assistantName?: string;
	now: Date;
	timeoutMs: number;
	/** Optional assistant model catalog ref (settings.triageModel). */
	modelRef?: string;
	/** Tests inject a fake agent turn; production runs a one-shot pi AgentSession. */
	agentRunner?: ShuiTaskAgentRunner;
}): Promise<TriageResult> {
	const { candidates } = options;
	const name = options.assistantName?.trim() || DEFAULT_ASSISTANT_NAME;
	const basePrompt = buildTriageSystemPrompt(name);
	const system = options.identity?.trim() ? shuiSystem(basePrompt, options.identity) : basePrompt;
	const user = buildUserPrompt(candidates, options.prefs, options.now, options.experience, name);
	const agentRunner = options.agentRunner ?? runShuiTaskAgent;
	let calls = 0;
	let lastError = "";
	for (let attempt = 0; attempt < 2; attempt += 1) {
		calls += 1;
		const capture: { raw?: unknown } = {};
		const prompt = attempt === 0 ? user : `${user}\n\n${RETRY_HINT}`;
		try {
			await agentRunner({
				agentDir: options.agentDir,
				...(options.cwd ? { cwd: options.cwd } : {}),
				systemPrompt: system,
				prompt,
				customTools: [createTriageTool(capture)],
				role: "triage",
				task: "triage",
				...(options.modelRef ? { modelRef: options.modelRef } : {}),
				timeoutMs: options.timeoutMs,
			});
		} catch (error) {
			// Transport failures and timeouts are not retried: a second call is unlikely to help.
			return { ok: false, error: error instanceof Error ? error.message : String(error), calls };
		}
		if (capture.raw === undefined) {
			lastError = "没有提交 triage 结果";
			continue;
		}
		try {
			const { decision, dropped } = validateDecision(capture.raw, candidates);
			return { ok: true, decision, calls, dropped };
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
	}
	return { ok: false, error: lastError || `triage timed out after ${options.timeoutMs} ms`, calls };
}
