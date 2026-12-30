/**
 * Decide whether a user chat message is actually answering a pending task question or is just
 * ordinary conversation. Without this gate every chat line (praise, greeting, a new request)
 * gets swallowed as the answer while a question is still open.
 */

import { loadJudgeConfig } from "../kb/wechat/judge-config.ts";

export type PendingReplyRoute = "answer" | "chat";

export interface PendingReplyJudgeResult {
	route: PendingReplyRoute;
	reason?: string;
}

export interface PendingReplyJudgeOptions {
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
}

const SYSTEM_PROMPT = `你是 Shui 的判官。现在有一条发给用户的待办问题还没得到回答，用户又发来了一条消息。判断这条消息是在回答那个待办问题，还是普通聊天/新指令。

判为 answer：消息确实在提供该问题需要的信息——例如验证码/数字、选择 A 或 B、决定/同意/拒绝、补充事实或步骤、直接回答提问。
判为 chat：寒暄、感谢、表扬、抱怨、催问进度、说自己去忙了、开启无关新话题、对 Shui 外貌/情绪的评论，或其他没有回答待办问题本身的普通对话。单纯说“好/好的/收到/知道了/辛苦了/谢谢你”等客套或确认收到、但没有明确回答或决定待确认问题，即使这条消息引用了问题消息，也判 chat。
问题可能已经过时；拿不准或者消息不是针对问题作答时，一律判 chat，让主对话正常接待用户。

只输出 JSON 对象，不要 Markdown：
{"route":"answer|chat","reason":"一句话原因"}`;

function chatEndpoint(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return /\/v1$/.test(trimmed) ? `${trimmed}/chat/completions` : `${trimmed}/v1/chat/completions`;
}

function parseRoute(content: string): PendingReplyJudgeResult | undefined {
	const cleaned = content.replace(/```(?:json)?/gi, "").trim();
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	try {
		const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
		const route = parsed.route;
		if (route !== "answer" && route !== "chat") return undefined;
		const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 200) : "";
		return { route, ...(reason ? { reason } : {}) };
	} catch {
		return undefined;
	}
}

export async function judgePendingReply(
	agentDir: string,
	input: { question: string; itemTitle?: string; reply: string },
	options: PendingReplyJudgeOptions = {},
): Promise<PendingReplyJudgeResult | undefined> {
	const config = loadJudgeConfig(agentDir);
	if (!config.baseUrl.trim() || !config.model.trim()) return undefined;
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
	const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 12_000, 20_000));
	const fetchImpl = options.fetchImpl ?? fetch;
	try {
		const response = await fetchImpl(chatEndpoint(config.baseUrl), {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: config.model,
				temperature: 0,
				messages: [
					{ role: "system", content: SYSTEM_PROMPT },
					{
						role: "user",
						content: JSON.stringify({
							question: input.question,
							...(input.itemTitle ? { itemTitle: input.itemTitle } : {}),
							userMessage: input.reply,
						}),
					},
				],
			}),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) return undefined;
		const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
		return parseRoute(data.choices?.[0]?.message?.content ?? "");
	} catch {
		return undefined;
	}
}
