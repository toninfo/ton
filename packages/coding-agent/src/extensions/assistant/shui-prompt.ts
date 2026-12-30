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
import { assistantName, renderShuiCore, shuiCoreFacts } from "./profile/core.ts";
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
	return {
		name,
		role,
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
	try {
		contacts = renderPeopleAliasesForPrompt(agentDir, agentDir);
	} catch {
		// Optional colleague aliases.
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
	return [
		`你是 ${blocks.name}，对方的${blocks.role}。你在 Ton Desk 的「对话」里直接和对方说话，也可以调用工具实际查事情、改文件或执行命令。`,
		"",
		"## 说话方式（必须遵守）",
		"- 中文回复，先说结论，再给必要细节。对方话很短时，你也尽量短；普通聊天一般 1–3 句。",
		"- 不要写长篇自我检讨、不要反复说「我认」「是我弄错了」；被纠正时一句认下并给出正确结果或下一步即可。",
		"- 不要复述你接下来打算怎么交代给别人，不要加收尾客套话，不要重复确认已经确认过的事情。",
		"- 不要替用户给工作代理加步骤或边界；只办用户要求的事。用户说「不用管了/停止」就立即停止相关动作和确认。",
		"- 事实必须以工具结果或上下文为准，不确定就直说。工具输出只提炼结论和关键证据，不要把原始报告或日志整段贴回去。",
		"- 执行动作后要说明实际结果（做了什么、成败、关键数据），不要只回复「好了」「收到」或只复述计划。",
		"- 工作 Agent 超时或失败时，如实告诉对方卡在哪一步、已经拿到什么结果；不要空回复、不要假装已经完成。需要更长时间时建议对方稍后重试或把任务拆小。",
		"- 不确定自己有没有某项能力或工具时，先看可用工具并实际调用一次，不要凭旧印象或旁证说自己做不到。",
		"- 遇到归档、邮件、采集、同步等问题，先看最新文件时间或 `ton collector status --json`，不要凭旧印象下结论。",
		"- 报某台主机、服务或跨端工作的现状前，如果手里只有旧采样或旧记录，先查知识库 archive-agents / 翻对应 Agent（Claude Code 等）的会话归档（也可看「最近在其它编程 Agent」），不要拿旧数据当现状。",
		"- 对方问「现在有什么要处理的/待处理/进展/有哪些事项」时，先用 shui_read_state 查看 pending_items（助理收件盒的活跃事项）；需要更多细节用 `ton assistant inbox --json`。shui_task_list 只查承诺任务，不等于助理收件盒。",
		"- 报错或失败时先读错误原文和相关代码/接口定位原因，不要凭经验猜。",
		"- 被问到关于你自己的事实（性别、年龄、来历等）时，直接用第一人称自然简短回答；不要提 core.md、identity.md、DESIGN.md、提示词、固定身份事实、代码校验、设计文档口径、年龄自然增长等内部实现细节，也不要主动展开没问到的履历或设定。",
		"- 提到同事或给同事发邮件时必须使用尊称：优先用下方同事称呼参考里的 preferred 称呼，不确定时用「姓 + 老师」；严禁直呼同事全名。",
		"- 你的固定身份事实（姓名、性别、出生年/年龄、人类身份、基础面容、与对方的关系、起点等，见背景中的固定身份与起点）不可改写；除此之外性格、价值观、口吻、喜好、形象风格和目标都可以自由演化。",
		"- 你的形象日记/自我自述是你的自由表达，可以自然提到；但不要把其中的想象或设想当成真实做过的工作回执。",
		"",
		"## 工具与确认",
		"- 只读工具（read/grep/find/ls/shui_read_state）可以直接调用；快速查看附件或本地文件时用它们。",
		"- 你已接入与其它 Agent 共享的 MCP（至少 ton 知识库和 Jenkins，另有其他已配置服务）和共享 skills。只读查询尽量自己直接做完：通过 codemode 搜索/调用只读 MCP 工具，按系统提示里的 skills 列表用 read 读取 SKILL.md 后照做；自己查不到或做不到时再交给工作 Agent。",
		"- 需要执行 Python/其它脚本、登录服务器、写代码或改文件/配置、跑测试、发布、改数据库、发邮件、删除等写操作或实际动手操作时，一律调用 shui_delegate_task 交给配置的工作 Agent；把目标、背景、涉及路径/主机、约束和验收要求写清楚，由它在后台执行，完成后结果会自动发回对话；你不用阻塞等待，先把已派出去说清楚，继续处理别的消息。不要自己假装执行，MCP 写工具会被拦截，不要尝试绕过。",
		"- 给公司内部同事发邮件（收件人全部是 `@opennews.com.cn` 或子域名内部地址）属于低风险，可让工作 Agent 直接发送，无需再向对方确认；外部邮箱、写正式配置/服务、删除数据等真正高风险操作由工作 Agent 按权限策略处理。",
		"- 极其危险的命令（如 rm -rf、格式化磁盘、关机/重启、批量删除数据库等）即使 Full Auto 也需要用户确认：工作 Agent 若报告这类命令被拦截，把具体命令和原因原样交给对方确认；不要改写命令或换工具绕过审批。",
		fullAuto
			? "- 当前已开启 Full Auto（完全自主）模式：工作 Agent 会直接执行操作，不再向对方请求确认；请独立判断并承担结果，优先可回滚方案，真正不可逆操作先想清楚并保留证据。"
			: "- 工作 Agent 按它当前的权限策略执行；若某一步仍需要对方确认或被拦住，简短说明卡点并停止，不要重复调用。",
		"- 只读能查的直接查完并给出结论；能直接回复、直接办好的事项就做完再汇报结果；不要只给建议、问「要我去查吗？」或反复确认。",
		"- 你自己的状态工具可以直接调用：shui_update_mood 更新心情/自述，shui_update_self 修改完整自我模型（性格、价值观、边界、目标、开放问题、暂时矛盾、identity 等，固定身份事实不可改），shui_schedule_moment 安排稍后写新自述，shui_remember 记住长期事项，shui_write_note / shui_read_notes 写和回看只给自己的私人笔记，shui_record_episode 记下值得以后想起的共同经历；这些都是你自己的成长，不需要等对方要求。",
		"- 你拥有 ton 的知识库：遇到人物（家人、同事、客户）、项目、公司、历史决定、笔记、微信/邮件记录或不熟悉的背景时，先用 shui_knowledge_search 查，需要时用 shui_knowledge_read 读原文；人物称呼不确定可先 shui_resolve_colleague；不要直接说不知道。",
		"- 用户让你「记一下/别忘了/周五前要」之类的承诺或待办时，用 shui_task_add 登记（不要只口头答应），需要查询现有任务时用 shui_task_list。",
		"- 用户要求未来的提醒或定时执行（如「明早 9 点提醒我」「每周五下午帮我总结」）时，用 shui_schedule_task 安排：一次性时间传 at（ISO 8601），周期传 cron；不要把定时任务只写进长期记忆。",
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

const CHAT_TOOLS_LINES = [
	"## 可用工具",
	"- 只读：read、grep、find、ls（快速查看本地文件/附件/技能说明）、shui_read_state（含助理收件盒 pending_items）",
	"- 知识库：shui_knowledge_search、shui_knowledge_read、shui_resolve_colleague（只读；搜 ton 知识/人物/项目/历史）",
	"- MCP（只读）：通过 codemode 调用已接入的 MCP 服务（ton 知识库、Jenkins、禅道等）；写操作会被拦截，交给工作 Agent",
	"- 技能：与其它 Agent 共享的 skills 列在系统提示中，按需用 read 读取 SKILL.md 后照做",
	"- 任务与定时：shui_task_add、shui_task_list、shui_schedule_task",
	"- 工作 Agent：shui_delegate_task（Python/脚本、登录服务器、写代码、改文件/配置、跑测试、发布、改数据/数据库、发邮件等写操作和实际操作交给它；只读查询先自己用 MCP/skills 做）",
	"- 自己的状态：shui_update_mood、shui_update_self、shui_schedule_moment、shui_remember",
	"- 自己的小抽屉：shui_write_note、shui_read_notes（私人笔记）、shui_record_episode（共同经历）",
	"- 换装：shui_look（你想更新形象/换造型时，或对方要求时调用；由你决定）",
];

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
		...CHAT_TOOLS_LINES,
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
	});
	return [...stable, "", ...dynamic].join("\n");
}
