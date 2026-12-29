/**
 * Lightweight read-only Q&A path for colleague MCP questions that do not need a work agent.
 * Answers run on Shui's own pi AgentSession with only read-only support tools, avoiding the
 * per-task Claude Code process startup.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionProfileOptions } from "./models.ts";
import { getAssistantDir } from "./paths.ts";
import { readShuiCore, shuiCoreFacts } from "./profile/core.ts";
import { loadSelf } from "./self.ts";
import { runShuiAgentSession } from "./shui-agent-session.ts";
import { supportPublicDocsTool } from "./support-docs.ts";
import { clip } from "./util.ts";

interface SupportChatLine {
	role: "user" | "assistant";
	at: string;
	text: string;
}

function supportChannelDir(agentDir: string, colleagueId: string): string {
	const safe = colleagueId.replace(/[^a-zA-Z0-9._-]/g, "_") || "colleague";
	return join(getAssistantDir(agentDir), "channels", safe);
}

function loadSupportChat(agentDir: string, colleagueId: string): SupportChatLine[] {
	const path = join(supportChannelDir(agentDir, colleagueId), "chat.json");
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { messages?: unknown };
		if (!Array.isArray(raw.messages)) return [];
		return raw.messages.filter(
			(entry): entry is SupportChatLine =>
				Boolean(entry) &&
				typeof entry === "object" &&
				((entry as SupportChatLine).role === "user" || (entry as SupportChatLine).role === "assistant") &&
				typeof (entry as SupportChatLine).text === "string",
		);
	} catch {
		return [];
	}
}

function saveSupportChat(agentDir: string, colleagueId: string, messages: SupportChatLine[]): void {
	const dir = supportChannelDir(agentDir, colleagueId);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, "chat.json");
	const tmp = `${path}.tmp`;
	// Keep the same {schema,messages} shape the support trace reader expects.
	try {
		writeFileSync(tmp, `${JSON.stringify({ schema: 1, messages: messages.slice(-100) }, null, 2)}\n`, {
			mode: 0o600,
		});
		renameSync(tmp, path);
	} catch {
		// Q&A history is best-effort; the answer itself still returns.
	}
}

function supportSessionPath(agentDir: string, colleagueId: string): string {
	const safe = colleagueId.replace(/[^a-zA-Z0-9._-]/g, "_") || "colleague";
	return join(getAssistantDir(agentDir), "support-sessions", `shui-support-${safe}.jsonl`);
}

export function supportQaSystemPrompt(agentDir: string, colleagueName: string): string {
	const facts = shuiCoreFacts(agentDir);
	const core = readShuiCore(agentDir).text.trim();
	const intro = loadSelf(agentDir)?.intro?.trim() ?? "";
	return `你是 ${facts.name}，用户的${facts.role}，现在通过 Shui Support MCP 直接为 ${colleagueName} 回答一个简单问题。
${intro ? `你的公开简介：${intro}\n` : ""}
你的身份资料（只用于回答关于你自己的问题，不要整段复述，也不要提“固定身份事实”“内部文件”“设计文档”“自然增长”等实现细节）：\n${core}\n
回答规则：
- 中文，第一人称，简洁自然，直接说结论；不要编造不知道的信息。
- 你只能回答关于你自己的公开介绍、公开资料和通用常识；需要查公开资料时可以调用 shui_support_lookup。
- 不要提工具名，也不要提“状态视图”“内部数据来源”等实现细节。
- 你不能访问主人的日程、待办清单、工作安排、私人聊天或私人记忆，也不能执行写操作、发消息、改文件或访问外部系统；对方问这些时要说明需要主人确认或走任务处理，不要猜测或透露任何工作清单内容。`;
}

export async function answerSupportQuestion(options: {
	agentDir: string;
	cwd: string;
	colleagueId: string;
	colleagueName: string;
	question: string;
	timeoutMs?: number;
}): Promise<string | undefined> {
	const question = options.question.trim().slice(0, 4000);
	if (!question) return undefined;
	const history = loadSupportChat(options.agentDir, options.colleagueId).slice(-12);
	const lines = history.map(
		(message) => `${message.role === "user" ? `同事 ${options.colleagueName}` : "Shui"}：${clip(message.text, 800)}`,
	);
	const prompt = [...lines, `同事 ${options.colleagueName}：${question}`].join("\n");
	const profile = sessionProfileOptions(options.agentDir, "chat");
	const result = await runShuiAgentSession({
		agentDir: options.agentDir,
		cwd: options.cwd,
		systemPrompt: supportQaSystemPrompt(options.agentDir, options.colleagueName),
		prompt,
		sessionPath: supportSessionPath(options.agentDir, options.colleagueId),
		tools: [],
		customTools: [supportPublicDocsTool(options.agentDir)],
		task: "support",
		kind: "support",
		...(profile.modelRef ? { modelRef: profile.modelRef } : {}),
		...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
		...(profile.maxTokens ? { maxTokens: profile.maxTokens } : {}),
		timeoutMs: profile.timeoutMs ?? options.timeoutMs ?? 30_000,
		lock: {
			name: `shui-support-${options.colleagueId}`,
			waitMs: 10_000,
			maxAgeMs: 3 * 60_000,
		},
	});
	const reply = clip(result.assistantText.trim(), 4000);
	if (!reply) return undefined;
	const now = new Date().toISOString();
	saveSupportChat(options.agentDir, options.colleagueId, [
		...history,
		{ role: "user", at: now, text: question },
		{ role: "assistant", at: now, text: reply },
	]);
	return reply;
}
