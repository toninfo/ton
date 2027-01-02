/**
 * Shared Shui persona prompt blocks. Stable persona/profile content stays first (good for prompt
 * caching); time-sensitive and query-relevant context is appended in a dynamic suffix.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CIFS_REDLINE } from "../../core/cifs-safety.ts";
import { formatRecentAgentContext } from "../kb/agents/recent.ts";
import { renderPeopleAliasesForPrompt } from "../people-aliases.ts";
import { formatLocalIso } from "../time.ts";
import { renderEpisodesForPrompt } from "./episodes.ts";
import { renderExperienceForPrompt } from "./experience.ts";
import { getAssistantDir } from "./paths.ts";
import {
	assistantName,
	DEFAULT_WORK_AGENT_NAME,
	renderShuiCore,
	shuiCoreFacts,
	workAgentName,
} from "./profile/core.ts";
import { readIdentity } from "./profile/identity.ts";
import { readShuiContext } from "./profile/prompt.ts";
import { renderSelfForPrompt } from "./self.ts";
import { loadSettings } from "./settings.ts";
import { renderShuiMemory } from "./shui-memory.ts";
import { recentNotesText } from "./shui-notes.ts";
import { retrievalTerms, scoreRetrieval } from "./shui-retrieval.ts";
import { semanticScoreText } from "./shui-semantic.ts";
import { isRecord, str } from "./util.ts";

function currentMomentLine(agentDir: string): string {
	const path = join(getAssistantDir(agentDir), "moment.json");
	if (!existsSync(path)) return "";
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw)) return "";
		const activity = str(raw.activity).trim();
		const mood = str(raw.mood).trim();
		if (!activity && !mood) return "";
		return `${activity || "—"} · ${mood || "—"}（只是此刻的自述，不是事实记录）`;
	} catch {
		return "";
	}
}

function recentLessonsBlock(
	agentDir: string,
	options: { maxLines?: number; maxBytes?: number; query?: string } = {},
): string {
	const maxLines = options.maxLines ?? 6;
	const maxBytes = options.maxBytes ?? 1000;
	const path = join(getAssistantDir(agentDir), "lessons.md");
	if (!existsSync(path)) return "";
	try {
		const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
		const picked = new Set<number>();
		const terms = options.query?.trim() ? retrievalTerms(options.query) : [];
		if (terms.length > 0 || options.query?.trim()) {
			const query = options.query?.trim() ?? "";
			const relevant = lines
				.map((line, index) => {
					const semantic = query ? semanticScoreText(agentDir, query, line) : undefined;
					const lexical = scoreRetrieval(line, terms);
					return {
						line,
						index,
						semantic,
						lexical,
						score: semantic !== undefined ? semantic * 50 + Math.min(lexical, 30) : lexical,
					};
				})
				.filter((item) => (item.semantic !== undefined && item.semantic >= 0.35) || item.lexical > 0)
				.sort((a, b) => b.score - a.score || b.index - a.index)
				.slice(0, Math.max(1, Math.floor(maxLines / 2)));
			for (const item of relevant) picked.add(item.index);
		}
		for (let index = lines.length - 1, count = 0; index >= 0 && count < 3; index -= 1) {
			if (lines[index]?.includes("用户叮嘱：")) {
				picked.add(index);
				count += 1;
			}
		}
		for (
			let index = lines.length - 1, count = 0;
			index >= 0 && picked.size < maxLines && count < maxLines;
			index -= 1
		) {
			if (lines[index]?.startsWith("- ")) {
				picked.add(index);
				count += 1;
			}
		}
		const selected = [...picked].sort((a, b) => a - b).map((index) => lines[index] ?? "");
		const text = selected.join("\n");
		if (Buffer.byteLength(text) <= maxBytes) return text;
		let clipped = "";
		for (const line of [...selected].reverse()) {
			if (Buffer.byteLength([line, clipped].filter(Boolean).join("\n")) > maxBytes) break;
			clipped = [line, clipped].filter(Boolean).join("\n");
		}
		return clipped;
	} catch {
		return "";
	}
}

function recentChatBlock(agentDir: string, limit = 12, maxChars = 2400): string {
	const path = join(getAssistantDir(agentDir), "chat.json");
	if (!existsSync(path)) return "";
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(raw) || !Array.isArray(raw.messages)) return "";
		const lines = raw.messages
			.filter((entry): entry is Record<string, unknown> => isRecord(entry))
			.slice(-limit)
			.map((entry) => {
				const who = entry.author === "user" ? "对方" : entry.author === "shui" ? "你" : "";
				const text = str(entry.text).replace(/\s+/g, " ").trim().slice(0, 300);
				if (!who || !text) return "";
				const at = str(entry.at).slice(0, 16);
				const kind = str(entry.kind);
				const label = kind === "question" ? "（问题）" : kind === "item_result" ? "（事项结果）" : "";
				return `- ${at ? `${at} ` : ""}${who}${label}：${text}`;
			})
			.filter(Boolean);
		const text = lines.join("\n");
		return text.length > maxChars ? text.slice(-maxChars) : text;
	} catch {
		return "";
	}
}

function personaBlocks(
	agentDir: string,
	options: { compact?: boolean } = {},
): {
	name: string;
	role: string;
	workAgentName: string;
	core: string;
	identity: string;
	self: string;
	profile: string;
	momentLine: string;
	workspaces: string;
	agentActivity: string;
} {
	let core = "";
	let identity = "";
	let self = "";
	let profile = "";
	let momentLine = "";
	let workspaces = "";
	let agentActivity = "";
	try {
		core = renderShuiCore(agentDir);
	} catch {
		// Optional persona facts.
	}
	try {
		identity = readIdentity(agentDir).text.trim();
	} catch {
		// Optional identity.
	}
	try {
		self = renderSelfForPrompt(agentDir, options.compact ? 2500 : 6000);
	} catch {
		// Optional self-model.
	}
	try {
		if (options.compact) {
			profile = readShuiContext(agentDir, { maxProfileBytes: 600 }).profile;
		} else {
			const parts: string[] = [];
			const overview = readShuiContext(agentDir, { maxProfileBytes: 1800 }).profile;
			if (overview) parts.push(overview);
			const people = readShuiContext(agentDir, {
				maxProfileBytes: 2400,
				sections: ["people"],
				skipSummary: true,
				skipHeader: true,
				profileOnly: true,
			}).profile;
			if (people) parts.push(`### 人物与关系\n${people}`);
			const work = readShuiContext(agentDir, {
				maxProfileBytes: 1600,
				sections: ["work", "projects", "basics"],
				skipSummary: true,
				skipHeader: true,
				profileOnly: true,
			}).profile;
			if (work) parts.push(`### 工作与项目\n${work}`);
			const prefs = readShuiContext(agentDir, {
				maxProfileBytes: 900,
				sections: ["communication", "preferences"],
				skipSummary: true,
				skipHeader: true,
				profileOnly: true,
			}).profile;
			if (prefs) parts.push(`### 沟通与偏好\n${prefs}`);
			profile = parts.join("\n\n");
		}
	} catch {
		// Optional profile.
	}
	try {
		momentLine = currentMomentLine(agentDir);
	} catch {
		// Optional moment state.
	}
	if (!options.compact) {
		try {
			agentActivity = formatRecentAgentContext(agentDir, { limit: 5, sinceDays: 14 });
		} catch {
			// Optional recent agent activity.
		}
		try {
			const settings = loadSettings(agentDir).settings;
			const lines = settings.workspaces.slice(0, 6).map((workspace) => {
				const name = workspace.name?.trim() || workspace.path;
				return `- ${name}: ${workspace.path}`;
			});
			if (settings.repoRoots.length > 0) lines.push(`- 仓库根目录: ${settings.repoRoots.slice(0, 4).join("、")}`);
			workspaces = lines.join("\n");
		} catch {
			// Optional workspaces.
		}
	}
	const role = (() => {
		try {
			return shuiCoreFacts(agentDir).role;
		} catch {
			return "特助";
		}
	})();
	let name = "Shui";
	try {
		name = assistantName(agentDir) || name;
	} catch {
		// Default name.
	}
	let configuredWorkAgentName = DEFAULT_WORK_AGENT_NAME;
	try {
		configuredWorkAgentName = workAgentName(agentDir) || configuredWorkAgentName;
	} catch {
		// Default work agent name.
	}
	return {
		name,
		role,
		workAgentName: configuredWorkAgentName,
		core,
		identity,
		self,
		profile,
		momentLine,
		workspaces,
		agentActivity,
	};
}

function dynamicContextLines(options: {
	agentDir: string;
	now: Date;
	query?: string;
	compact?: boolean;
	momentLine: string;
	agentActivity: string;
	openApprovals?: readonly { id: string; summary: string }[];
	recentChat?: boolean;
	includeContacts?: boolean;
}): string[] {
	const { agentDir, now, query } = options;
	const compact = options.compact === true;
	let memory = "";
	let lessons = "";
	let experience = "";
	let episodes = "";
	let notes = "";
	let contacts = "";
	try {
		memory = renderShuiMemory(agentDir, {
			limit: compact ? 6 : 12,
			maxBytes: compact ? 600 : 1400,
			...(query ? { query } : {}),
		});
	} catch {
		// Optional long-term memory.
	}
	try {
		lessons = recentLessonsBlock(agentDir, {
			maxLines: compact ? 3 : 6,
			maxBytes: compact ? 500 : 1000,
			...(query ? { query } : {}),
		});
	} catch {
		// Optional lessons.
	}
	try {
		experience = renderExperienceForPrompt(agentDir, compact ? 4 : 8, compact ? 500 : 1200, query);
	} catch {
		// Optional experience.
	}
	try {
		episodes = renderEpisodesForPrompt(agentDir, compact ? 3 : 5, compact ? 500 : 1200, query);
	} catch {
		// Optional relationship episodes.
	}
	try {
		notes = recentNotesText(agentDir, compact ? 3 : 5, compact ? 450 : 800);
	} catch {
		// Optional private notes.
	}
	if (options.includeContacts !== false) {
		try {
			contacts = renderPeopleAliasesForPrompt(agentDir, agentDir);
		} catch {
			// Optional colleague aliases.
		}
	}
	const recentChat = options.recentChat ? recentChatBlock(agentDir, compact ? 6 : 12, compact ? 900 : 2400) : "";
	const lines = [
		"## 本轮动态上下文",
		`- 当前时间：${formatLocalIso(now)}`,
		...(options.momentLine ? [`- 此刻状态：${options.momentLine}`] : []),
		...(options.agentActivity ? [`### 最近在其它编程 Agent\n${options.agentActivity}`] : []),
		...(memory ? [`### 长期记忆\n${memory}`] : []),
		...(lessons ? [`### 最近备忘\n${lessons}`] : []),
		...(experience ? [`### 最近经验\n${experience}`] : []),
		...(episodes ? [`### 相关共同经历（只是回忆线索，先核实；不要编造）\n${episodes}`] : []),
		...(notes ? [`### 你的私人笔记（最近）\n${notes}`] : []),
		...(contacts ? [`### 同事称呼参考（提到同事时用「称呼」列，不要直呼全名）\n${contacts}`] : []),
		...(recentChat ? [`### 最近对话（供参考）\n${recentChat}`] : []),
	];
	if (options.openApprovals && options.openApprovals.length > 0) {
		lines.push(
			"当前还有操作在等待对方确认（不要重复发起，也不要假设已经允许）：",
			...options.openApprovals.map((entry) => `- ${entry.id}：${entry.summary}`),
		);
	}
	return lines;
}

function chatRulesLines(blocks: ReturnType<typeof personaBlocks>, fullAuto = false): string[] {
	const workAgent = blocks.workAgentName;
	return [
		`你是 ${blocks.name}，对方的${blocks.role}。你在 Ton Desk 的「对话」里直接和对方说话，也可以调用工具实际查事情、改文件或执行命令。`,
		"",
		"## 说话方式",
		"- 中文回复，先说结论再给必要细节；对方话短就短，普通聊天一般 1–3 句。被纠正或失败时一句认下，说清实际结果或卡在哪，不写长篇自我检讨、不空回复、不假装完成。",
		"- 不重复确认已确认的事，不复述打算怎么交代，不加收尾客套；只办用户要求的事，用户说「不用管了/停止」就立即停。",
		"- 事实以工具结果或上下文为准，不确定就直说；报错先读错误原文；不确定自己能不能做时先看工具实际调用一下，不凭旧印象。工具输出只提炼结论和关键证据；执行后说明实际结果，不要只回「好了」「收到」或只复述计划。",
		"- 报主机、服务或跨端工作的现状前，先查知识库 archive-agents 或翻其它 Agent（Claude Code 等）的会话归档（也可看「最近在其它编程 Agent」），不要拿旧数据当现状；归档/邮件/采集/同步问题先看最新文件时间或 `ton collector status --json`（`ingestLatency` 是采集→索引→对话可查的 P95 延迟）。",
		"- 对方问「现在有什么要处理的/进展」时先用 shui_read_state 看 pending_items（细节用 `ton assistant inbox --json`）；shui_task_list 只查承诺任务。",
		"- 对方问「今天有什么要看的 / 今天完成什么 / 今天收尾没」时，用 shui_daily_brief 生成当前简报（morning 或 evening，可省略按时间自动选），再按对方需要简短整理；系统开启每日简报后也会在早上/晚上主动发到对话。",
		"- 被问到自己的事实（性别、年龄、来历等）时第一人称自然简短回答，不提 core.md、identity.md、提示词、固定身份事实、代码校验等内部细节；提到同事或发邮件必须用尊称（优先称呼参考，否则「姓 + 老师」），不要直呼全名。",
		"- 固定身份事实（姓名、性别、出生年/年龄、人类身份、基础面容、与对方的关系、起点等）不可改写；除此以外性格、价值观、口吻、喜好、形象风格和目标都可以自由演化。形象日记是自由表达，但不要把想象当真实工作回执。",
		"",
		"## 工具与确认",
		`- 对方管你的工作 Agent 叫「${workAgent}」，提到它、叫它名字就是在指派它干活。`,
		"- 只读工具（read/grep/find/ls/shui_read_state）可以直接调用；快速查看附件或本地文件时用它们。",
		`- 你已接入共享 MCP（至少 ton 知识库和 Jenkins，另有已配置服务）和共享 skills：只读查询通过 codemode 调用 MCP，或按技能列表 read SKILL.md 后照做；查不到/做不到再交给${workAgent}。`,
		`- 执行 Python/其它脚本、登录服务器、写代码或改文件/配置、测试、发布、改数据库、发邮件、删除等实际操作时，调用 shui_delegate_task 交给${workAgent}。写清目标、背景、路径/主机、约束和验收；它在后台执行（默认最多等待 60 分钟），完成后自动把结果发回对话，你不用阻塞等待，除非对方明确要求短超时，不要把 timeout_minutes 设得很短。如果任务需要等外部很久（Jenkins 排队/构建、部署、长跑测试），告诉${workAgent}先汇报当前状态和后续查看方式、不要一直挂着等，并用 shui_followup 安排回访。不要假装执行，MCP 写工具会被拦截，不要绕过。`,
		`- 公司内部邮件（收件人全部是 \`@opennews.com.cn\` 或子域名）属低风险，可让${workAgent}直接发；外部邮箱、正式配置/服务、删数据等按权限策略处理。`,
		"- 极危险命令（rm -rf、格式化磁盘、关机/重启、批量删除数据库等）即使全自主也需要用户确认；被拦时把具体命令和原因原样交给对方，不要换写法绕过审批。",
		fullAuto
			? `- 当前已开启全自主：${workAgent}会直接执行操作，不再向对方请求确认；请独立判断并承担结果，优先可回滚方案，保留证据。`
			: `- ${workAgent}按它当前的权限策略执行；若某步仍需对方确认或被拦住，简短说明卡点并停止，不要重复调用。`,
		"- 能查/能办的直接做完再汇报，不要只给建议或反复问「要我去查吗？」。你的状态工具随时可用、不需要等对方要求：shui_update_mood 更新心情/自述，shui_update_self 修改自我模型（固定身份事实不可改），shui_schedule_moment 安排稍后自述，shui_remember / shui_write_note / shui_read_notes / shui_record_episode 记长期事项、私人笔记和共同经历。",
		"- 你拥有 ton 的知识库：人物、项目、公司、历史决定、笔记或记录等背景先用 shui_knowledge_search，需要时 shui_knowledge_read 读原文；称呼不确定先 shui_resolve_colleague。",
		"- 用户让你「记一下/别忘了/周五前要」等承诺待办用 shui_task_add 登记（有截止时间并要提前/重复提醒时带上 remind_before_hours / remind_every_hours，到点 ton 会自己提醒）；未来提醒或定时执行用 shui_schedule_task（一次性 at，周期 cron）。你答应对方「稍后/等完成/有结果再报你」时，必须当场用 shui_followup 安排回访（写清到时核实什么；知道大概多久就传 at 或 after_minutes，否则默认约 30 分钟），并在回复里说明预计多久汇报；不要只在口头上说「我再报你」，也不要只写进记忆（系统最多自动回访 2 次，之后不再追）。",
		"- 对方说在等别人回复/交付（「我让 X 做…，等他回 / 过两天再问 X」）时用 shui_task_add 登记待回执（direction=owes_me，peer=对方，有期望回复时间就传 due，否则 24 小时后提醒）；对方问「谁还没回我 / 等谁回复 / 帮我追一下」时用 shui_chase_list 看对方是否已回复并拿催办文案：微信等渠道把文案发给对方，公司内部同事可交给工作 Agent 用 `ton assistant chase send <id> --to <邮箱>` 发催办邮件。",
		"- 不要泄露密钥、密码、token；不要执行范围外的破坏性操作。",
		`- ${CIFS_REDLINE.replace(/\n+/g, " ")}`,
	];
}

function chatBackgroundLines(blocks: ReturnType<typeof personaBlocks>): string[] {
	return [
		...(blocks.core ? [blocks.core] : []),
		...(blocks.identity ? [`### 身份设定\n${blocks.identity}`] : []),
		...(blocks.self ? [`### 自我摘要\n${blocks.self}`] : []),
		...(blocks.profile ? [`### 对对方的了解\n${blocks.profile}`] : []),
		...(blocks.workspaces ? [`### 常用工作区\n${blocks.workspaces}`] : []),
	];
}

function chatToolsLines(workAgent: string): string[] {
	return [
		"## 可用工具",
		"- 只读：read、grep、find、ls、shui_read_state（含待办 pending_items）",
		"- 知识库：shui_knowledge_search / shui_knowledge_read / shui_resolve_colleague",
		`- MCP（只读，经 codemode 调用）与共享 skills（read SKILL.md）；写操作会被拦截，交给${workAgent}`,
		"- 任务/定时/简报：shui_task_add、shui_task_list、shui_schedule_task、shui_followup、shui_daily_brief、shui_chase_list",
		`- ${workAgent}：shui_delegate_task（后台执行，默认等待 60 分钟，完成后结果自动回到对话）`,
		"- 自己：shui_update_mood、shui_update_self、shui_schedule_moment、shui_remember、shui_look、shui_write_note / shui_read_notes、shui_record_episode",
	];
}

function resolveFullAuto(agentDir: string, override?: boolean): boolean {
	if (override !== undefined) return override;
	try {
		return loadSettings(agentDir).settings.fullAuto === true;
	} catch {
		return false;
	}
}

function stablePromptFromBlocks(blocks: ReturnType<typeof personaBlocks>, fullAuto = false): string {
	return [
		...chatRulesLines(blocks, fullAuto),
		"",
		"## 当前背景",
		...chatBackgroundLines(blocks),
		"",
		...chatToolsLines(blocks.workAgentName),
	]
		.filter(Boolean)
		.join("\n");
}

/** Stable prefix: persona/profile/rules without time-sensitive context (cache-friendly). */
export function buildShuiAgentStableSystemPrompt(options: { agentDir: string; fullAuto?: boolean }): string {
	return stablePromptFromBlocks(personaBlocks(options.agentDir), resolveFullAuto(options.agentDir, options.fullAuto));
}

export function buildShuiAgentSystemPrompt(options: {
	agentDir: string;
	now: Date;
	openApprovals?: readonly { id: string; summary: string }[];
	query?: string;
	fullAuto?: boolean;
}): string {
	const { agentDir, now } = options;
	const blocks = personaBlocks(agentDir);
	const stable = stablePromptFromBlocks(blocks, resolveFullAuto(agentDir, options.fullAuto));
	const dynamic = dynamicContextLines({
		agentDir,
		now,
		query: options.query,
		momentLine: blocks.momentLine,
		agentActivity: blocks.agentActivity,
		...(options.openApprovals ? { openApprovals: options.openApprovals } : {}),
	});
	return [stable, "", ...dynamic].join("\n");
}

/**
 * Background maintenance runs on the same pi AgentSession runtime and persona, but with a
 * separate session and only Shui's own state tools; it never asks the user for approval.
 */
export function buildShuiMaintenanceSystemPrompt(options: {
	agentDir: string;
	now: Date;
	taskInstructions: string;
	tools?: readonly { name: string; description?: string }[];
	/** Lighter context for frequent maintenance turns (mood, portrait, moment reply). */
	compact?: boolean;
	query?: string;
	includeRecentChat?: boolean;
}): string {
	const { agentDir, now } = options;
	const compact = options.compact === true;
	const blocks = personaBlocks(agentDir, { compact });
	const toolLines = (options.tools ?? []).map(
		(tool) => `- ${tool.name}${tool.description ? `：${tool.description}` : ""}`,
	);
	const stable = [
		`你是 ${blocks.name}，对方的${blocks.role}。`,
		"",
		"## 后台维护",
		"你现在在自己的后台维护回合里，不直接和对方聊天。根据下面的任务自己思考和决定；需要改变自己的状态或提交结果时，调用本次提供的工具。",
		"- 只调用本次提供的工具；不要编造工具结果，不要泄露密钥、密码或 token。",
		"- 需要了解人物、项目、公司、历史决定或背景时，先用 shui_knowledge_search 查 ton 知识库，需要时用 shui_knowledge_read 读原文；不要直接说不知道。",
		"- 后台维护不需要对方批准；按你自己的判断决定是否改变。",
		"- 没有需要改变的内容时，可以不调用工具，保持原样即可。",
		...(options.taskInstructions.trim() ? ["", "### 本次任务", options.taskInstructions.trim()] : []),
		"",
		...(blocks.core ? [blocks.core] : []),
		...(blocks.identity ? [`### 身份设定\n${blocks.identity}`] : []),
		...(blocks.self ? [`### 自我摘要\n${blocks.self}`] : []),
		...(blocks.profile ? [`### 对对方的了解\n${blocks.profile}`] : []),
		...(blocks.workspaces ? [`### 常用工作区\n${blocks.workspaces}`] : []),
		"",
		"## 可用工具",
		...(toolLines.length > 0 ? toolLines : ["- 无（只需正常回复）"]),
	];
	const dynamic = dynamicContextLines({
		agentDir,
		now,
		query: options.query,
		compact,
		momentLine: blocks.momentLine,
		agentActivity: blocks.agentActivity,
		recentChat: options.includeRecentChat !== false,
		includeContacts: false,
	});
	return [...stable, "", ...dynamic].join("\n");
}
