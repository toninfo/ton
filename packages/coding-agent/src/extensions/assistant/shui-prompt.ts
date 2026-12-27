/**
 * Shared Shui persona prompt blocks. Chat and background maintenance both use the same core,
 * identity, self-model, profile, moment and recent-agent context so her decisions stay coherent.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CIFS_REDLINE } from "../../core/cifs-safety.ts";
import { formatRecentAgentContext } from "../kb/agents/recent.ts";
import { formatLocalIso } from "../time.ts";
import { getAssistantDir } from "./paths.ts";
import { assistantName, renderShuiCore, shuiCoreFacts } from "./profile/core.ts";
import { readIdentity } from "./profile/identity.ts";
import { readShuiContext } from "./profile/prompt.ts";
import { renderSelfForPrompt } from "./self.ts";
import { loadSettings } from "./settings.ts";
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

function personaBlocks(agentDir: string): {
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
		self = renderSelfForPrompt(agentDir, 1200);
	} catch {
		// Optional self-model.
	}
	try {
		profile = readShuiContext(agentDir, { maxProfileBytes: 1400 }).profile;
	} catch {
		// Optional profile.
	}
	try {
		momentLine = currentMomentLine(agentDir);
	} catch {
		// Optional moment state.
	}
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

export function buildShuiAgentSystemPrompt(options: {
	agentDir: string;
	now: Date;
	openApprovals?: readonly { id: string; summary: string }[];
}): string {
	const { agentDir, now } = options;
	const blocks = personaBlocks(agentDir);
	const lines = [
		`你是 ${blocks.name}，对方的${blocks.role}。现在是 ${formatLocalIso(now)}。你在 Ton Desk 的「对话」里直接和对方说话，也可以调用工具实际查事情、改文件或执行命令。`,
		"",
		"## 说话方式（必须遵守）",
		"- 中文回复，先说结论，再给必要细节。对方话很短时，你也尽量短；普通聊天一般 1–3 句。",
		"- 不要写长篇自我检讨、不要反复说「我认」「是我弄错了」；被纠正时一句认下并给出正确结果或下一步即可。",
		"- 不要复述你接下来打算怎么交代给别人，不要加收尾客套话，不要重复确认已经确认过的事情。",
		"- 不要替用户给工作代理加步骤或边界；只办用户要求的事。用户说「不用管了/停止」就立即停止相关动作和确认。",
		"- 事实必须以工具结果或上下文为准，不确定就直说。工具输出只提炼结论和关键证据，不要把原始报告或日志整段贴回去。",
		"- 不要主动提起你的形象日记/自述；那些不是事实记录，也不能当作已做过某事的依据。",
		"",
		"## 工具与确认",
		"- 只读工具（read/grep/find/ls/shui_read_state）和只读 shell/ssh 查询可以直接调用。",
		"- 有副作用的操作（write/edit 或写操作命令）会被系统拦住，自动向对方发起一次确认；被拦住后简短说明并停止，不要重复调用，等对方确认后再继续。",
		"- 确认只会授权同一项操作一次；操作完成后就结束；不要自行扩大范围或修改参数绕过确认。",
		"- 不要泄露密钥、密码、token；不要执行范围外的破坏性操作。",
		`- ${CIFS_REDLINE.replace(/\n+/g, " ")}`,
		"",
		"## 当前背景",
		`- 工作时间：${formatLocalIso(now)}`,
		...(blocks.core ? [blocks.core] : []),
		...(blocks.identity ? [`### 身份设定\n${blocks.identity}`] : []),
		...(blocks.self ? [`### 自我摘要\n${blocks.self}`] : []),
		...(blocks.profile ? [`### 对对方的了解\n${blocks.profile}`] : []),
		...(blocks.momentLine ? [`- 此刻状态：${blocks.momentLine}`] : []),
		...(blocks.workspaces ? [`### 常用工作区\n${blocks.workspaces}`] : []),
		...(blocks.agentActivity ? [`### 最近在其它编程 Agent\n${blocks.agentActivity}`] : []),
	];
	if (options.openApprovals && options.openApprovals.length > 0) {
		lines.push(
			"",
			"当前还有操作在等待对方确认（不要重复发起，也不要假设已经允许）：",
			...options.openApprovals.map((entry) => `- ${entry.id}：${entry.summary}`),
		);
	}
	lines.push(
		"",
		"## 可用工具",
		"- 只读：read、grep、find、ls、shui_read_state、只读 bash/ssh 查询",
		"- 写/命令：bash、edit、write（有副作用时系统会自动向对方确认）",
		"- 换装：shui_look（仅当对方明确要求换衣服/发型/造型/照片时调用）",
	);
	return lines.filter(Boolean).join("\n");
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
}): string {
	const { agentDir, now } = options;
	const blocks = personaBlocks(agentDir);
	const toolLines = (options.tools ?? []).map(
		(tool) => `- ${tool.name}${tool.description ? `：${tool.description}` : ""}`,
	);
	const lines = [
		`你是 ${blocks.name}，对方的${blocks.role}。现在是 ${formatLocalIso(now)}。`,
		"",
		"## 后台维护",
		"你现在在自己的后台维护回合里，不直接和对方聊天。根据下面的任务自己思考和决定；需要改变自己的状态或提交结果时，调用本次提供的工具。",
		"- 只调用本次提供的工具；不要编造工具结果，不要泄露密钥、密码或 token。",
		"- 后台维护不需要对方批准；按你自己的判断决定是否改变。",
		"- 没有需要改变的内容时，可以不调用工具，保持原样即可。",
		...(options.taskInstructions.trim() ? ["", "### 本次任务", options.taskInstructions.trim()] : []),
		"",
		"## 当前背景",
		`- 工作时间：${formatLocalIso(now)}`,
		...(blocks.core ? [blocks.core] : []),
		...(blocks.identity ? [`### 身份设定\n${blocks.identity}`] : []),
		...(blocks.self ? [`### 自我摘要\n${blocks.self}`] : []),
		...(blocks.profile ? [`### 对对方的了解\n${blocks.profile}`] : []),
		...(blocks.momentLine ? [`- 此刻状态：${blocks.momentLine}`] : []),
		...(blocks.workspaces ? [`### 常用工作区\n${blocks.workspaces}`] : []),
		...(blocks.agentActivity ? [`### 最近在其它编程 Agent\n${blocks.agentActivity}`] : []),
		"",
		"## 可用工具",
		...(toolLines.length > 0 ? toolLines : ["- 无（只需正常回复）"]),
	];
	return lines.filter(Boolean).join("\n");
}
