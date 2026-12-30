/**
 * Lightweight Q&A path for colleague MCP questions that Shui can answer herself without a work
 * agent. Answers run on Shui's own pi AgentSession with read-only MCP/skills and escalate to the
 * work-agent task flow when the answer needs writes, code execution or server access.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool } from "../../core/extensions/types.ts";
import { sessionProfileOptions } from "./models.ts";
import { getAssistantDir } from "./paths.ts";
import { readShuiCore, shuiCoreFacts, workAgentName } from "./profile/core.ts";
import { loadSelf } from "./self.ts";
import { runShuiAgentSession } from "./shui-agent-session.ts";
import { createShuiMcpGuard, shuiSkillRoots } from "./shui-mcp.ts";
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

function loadSupportChatForTrace(agentDir: string, colleagueId: string): SupportChatLine[] {
	const path = join(supportChannelDir(agentDir, colleagueId), "chat.json");
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as { messages?: unknown };
		if (!Array.isArray(raw.messages)) return [];
		return (raw.messages as unknown[])
			.filter(
				(entry): entry is SupportChatLine =>
					Boolean(entry) &&
					typeof entry === "object" &&
					((entry as SupportChatLine).role === "user" || (entry as SupportChatLine).role === "assistant") &&
					typeof (entry as SupportChatLine).text === "string",
			)
			.slice(-100);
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

export function supportQaSystemPrompt(agentDir: string, colleagueName: string): string {
	const facts = shuiCoreFacts(agentDir);
	const core = readShuiCore(agentDir).text.trim();
	const self = loadSelf(agentDir);
	const intro = self?.intro?.trim() ?? "";
	const workAgent = workAgentName(agentDir);
	return `你是 ${facts.name}，用户的${facts.role}，现在通过 Shui Support MCP 直接为 ${colleagueName} 回答一个简单问题。
${intro ? `你的公开简介：${intro}\n` : ""}
你的身份资料（只用于回答关于你自己的问题，不要整段复述，也不要提“固定身份事实”“内部文件”“设计文档”“自然增长”等实现细节）：\n${core}\n
回答规则：
- 中文，第一人称，简洁自然，直接说结论；不要编造不知道的信息。
- 你是和主对话同一个只读 ton agent：可以回答关于你自己的公开介绍/状态（如闲不闲、忙不忙）、自己的资料和形象，以及用只读本地工具、只读 MCP 和共享 skills 能查到的公开资料、通用常识和普通工作/内部只读信息（知识库、产品版本/发布记录、Jenkins 构建状态、禅道查询等）。需要时可以自己查本地文件、调用 shui_support_lookup、用只读 MCP（codemode）或按 skills 说明（read 读取 SKILL.md）操作，不要先丢给${workAgent}。
- 如果只读工具查不到答案，或问题需要写操作、运行代码/Python/脚本、登录服务器、改文件/配置/代码、发消息/发邮件等实际操作，调用 shui_support_escalate 工具交给${workAgent}处理，不要硬答或编造，也不要直接调用 MCP 写工具。
- 问到你是否空闲时，按当前心情自然简短回答，但不要展开或透露主人的日程、待办、工作清单或具体工作内容。
- 不能访问主人的日程、待办清单、工作安排、私人聊天、邮件/微信归档、家庭信息或私人记忆；对方问这些时要说明需要主人确认，不要查询或透露，也不要猜测工作清单内容。
- 只读能查的直接自己查完并给出结论；查不到或需要写操作/实际动手操作再交给${workAgent}。
- 你的本地资料目录是 ${getAssistantDir(agentDir)}，需要查看自己的资料或文件时直接用只读工具。
- 不要提工具名，也不要提“状态视图”“内部数据来源”等实现细节。`;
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
	const prompt = `同事 ${options.colleagueName}：${question}`;
	const profile = sessionProfileOptions(options.agentDir, "chat");
	const skillRoots = shuiSkillRoots(options.agentDir);
	const workAgent = workAgentName(options.agentDir);
	let escalated = false;
	const escalateTool = defineTool({
		name: "shui_support_escalate",
		label: `交给${workAgent}`,
		description: `只读工具查不到答案，或问题需要写操作、运行代码/脚本、登录服务器、改文件或配置、发消息等实际操作时调用，把问题交给${workAgent}继续处理。`,
		parameters: Type.Object({}),
		execute: async () => {
			escalated = true;
			return { content: [{ type: "text" as const, text: `已转交${workAgent}。` }], details: {} };
		},
	});
	const result = await runShuiAgentSession({
		agentDir: options.agentDir,
		cwd: options.cwd,
		systemPrompt: supportQaSystemPrompt(options.agentDir, options.colleagueName),
		prompt,
		inMemory: true,
		tools: ["read", "grep", "find", "ls", "codemode"],
		mcp: true,
		skillPaths: skillRoots,
		customTools: [supportPublicDocsTool(options.agentDir), escalateTool],
		extensionFactories: [
			{
				name: "shui-mcp-guard",
				factory: createShuiMcpGuard({
					reason: `写操作交给${workAgent}：请调用 shui_support_escalate 交给${workAgent}，不要直接调用 MCP 写工具。`,
				}),
				hidden: true,
			},
		],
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
	if (escalated) return undefined;
	const reply = clip(result.assistantText.trim(), 4000);
	if (!reply) return undefined;
	const now = new Date().toISOString();
	const prior = loadSupportChatForTrace(options.agentDir, options.colleagueId);
	saveSupportChat(options.agentDir, options.colleagueId, [
		...prior,
		{ role: "user", at: now, text: question },
		{ role: "assistant", at: now, text: reply },
	]);
	return reply;
}
