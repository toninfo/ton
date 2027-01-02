/** Generic auto-handle: a tool-enabled ton prompt for any inbox item triage marked `agent`. */

import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CIFS_REDLINE } from "../../core/cifs-safety.ts";
import { recordUsage } from "../../core/usage-ledger.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { notifyAutoTask, runAutoTask } from "../auto-task.ts";
import { parseAgentUsage } from "./agent-usage.ts";
import { agentInvocation, resolveCodingAgent } from "./agents.ts";
import { renderApprovalRulesForPrompt } from "./approval-rules.ts";
import { type AutoContext, appendLesson, formatAutoContext, gatherAutoContext } from "./auto-context.ts";
import { clearAutoRunHandle, registerAutoRunHandle, updateAutoRunChild } from "./auto-run.ts";
import { writeAutoAnswerMemories, writeAutoOutcomeMemory } from "./auto-writeback.ts";
import { postItemResult } from "./chat.ts";
import { reinforceExperienceForOutcome } from "./experience.ts";
import { type GhRun, ghRunList } from "./github-runs.ts";
import { acquireWorkspaceLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";
import { DEFAULT_ASSISTANT_NAME } from "./profile/core.ts";
import { DEFAULT_WORK_AGENT_NAME } from "./profile/names.ts";
import { readShuiContext } from "./profile/prompt.ts";
import { resolveWorkspace } from "./repo-match.ts";
import { loadSettings } from "./settings.ts";
import { latestReopenEventId } from "./store/launch.ts";
import { AssistantStore, type EventRow } from "./store.ts";
import type { AssistantSettings, ItemRow } from "./types.ts";
import { isRecord } from "./util.ts";
import { normalizeVerificationChecks, verificationFollowupText, verifyAgentItem } from "./verify.ts";
import { parsePayload, toView } from "./view.ts";

function payloadText(payload: Record<string, unknown>, key: string): string {
	const value = payload[key];
	return typeof value === "string" ? value : "";
}

export function autoTaskPrompt(
	item: ItemRow,
	settings: AssistantSettings,
	context: AutoContext,
	answers: string[],
	persona?: { identity: string; profile: string },
	approval?: string,
	approvalRules = "",
	followupContext = "",
): string {
	const view = toView(item);
	const payload = parsePayload(item);
	const ci = payload.origin === "github-actions";
	const repo = payloadText(payload, "repo");
	const workspace = resolveWorkspace(settings, payload, `${item.title}\n${item.context ?? ""}`);
	const roots = settings.repoRoots.filter(Boolean);
	const pushAllowed = settings.autoPush === "all" || (ci && settings.autoPush === "ci");
	const fullAuto = settings.fullAuto === true;
	const supportRequest = payload.origin === "shui-support";
	const personaBlock = persona?.identity.trim()
		? `你的设定：\n${persona.identity.trim()}`
		: `你是用户本人的助理（${settings.assistantName?.trim() || DEFAULT_ASSISTANT_NAME}）。`;
	const lines = [
		`${personaBlock}\n\n替用户处理这条事项，先判断你能否在本地完成或准备好：`,
		"",
		...(fullAuto
			? supportRequest
				? [
						"当前已开启全自主，这条是同事通过助理 MCP 提交的请求：普通低风险任务可直接执行并回复/回写结果；但疑似涉及主人隐私/私密数据或高风险操作时，必须停下请求主人审批（见下方边界，属于下方长期放行规则明确覆盖的类型除外），不要自行执行。极危险命令（rm -rf、mkfs、dd 写设备、关机/重启、批量杀进程、DROP DATABASE 等）仍会被守卫拦截，不要改写绕过。",
						"",
					]
				: [
						"当前已开启全自主：一般操作由你自行判断并执行，不再需要停下请求用户确认，也不要使用 waiting_user --approval 或审批气泡；完成后照常回写结果和证据。极其危险的命令（rm -rf、mkfs、dd 写设备、关机/重启、批量杀进程、DROP DATABASE 等）仍会被守卫拦截，不要改写绕过；遇到时在回写里说明该命令需要用户确认。",
						"",
					]
			: []),
		persona?.profile.trim() ? `关于用户（画像，可能过时，以现场事实为准）：\n${persona.profile.trim()}` : "",
		"",
		`标题：${view.title}`,
		`来源：${view.source_label}`,
		`说明：${view.why}`,
		view.context ? `上下文：${view.context}` : "",
		view.excerpt ? `原文：\n${view.excerpt}` : "",
		"",
	];
	const email = isRecord(payload.email) ? payload.email : undefined;
	if (email) {
		const fromEmail = payloadText(email, "fromEmail");
		const subject = payloadText(email, "subject");
		const messageId = payloadText(email, "messageId");
		const path = payloadText(payload, "path");
		lines.push(
			"邮件信息：",
			`- 发件人：${payloadText(email, "from") || fromEmail || "未知"}${fromEmail ? `（${fromEmail}）` : ""}`,
			subject ? `- 主题：${subject}` : "",
			messageId ? `- Message-ID：${messageId}` : "",
			path ? `- 归档：${path}` : "",
		);
	}
	if (payload.direction === "owes_me") {
		const refs = isRecord(payload.refs) ? payload.refs : {};
		const taskId =
			payloadText(refs, "memory_id") || (item.item_key.startsWith("task:") ? item.item_key.slice(5) : "");
		const ref = taskId || "<任务id>";
		lines.push(
			"这是「待回执/追单」事项：用户在等对方回复或交付，现在到了该跟进的时间。",
			`- 先用 \`ton assistant chase list --json\`（微信会核对归档）或相关归档/邮件确认对方是否已经回复；若已回复或事情已处理完：确认内容后运行 \`ton task done ${ref} --outcome '<结果>'\` 关闭任务，再 \`ton assistant note ${item.id} --status done --message '<结论>' --evidence '<证据>'\` 关闭这条提醒，不要重复催。`,
			`- 若对方还没回复：用 \`ton assistant chase draft ${ref} --json\` 取催办文案。公司内部同事（@opennews.com.cn）可用 \`ton assistant chase send ${ref} --to <邮箱>\` 发一封跟进邮件（同任务 24 小时内不会重复发，对方已回复时也会拒绝）；不知道邮箱就先用知识库/历史邮件查，实在没有就回写 waiting_user 并附上文案。微信等不能代发的渠道：把可直接复制的文案和对方称呼写进回写/结果里，不要擅自用微信或外部渠道发送。`,
			taskId ? `任务 id：${taskId}` : "",
		);
	}
	if (ci) {
		lines.push(
			"这是 GitHub Actions 失败自动修复任务。",
			`仓库：${repo}`,
			workspace
				? `本地仓库：${workspace.path}（匹配方式：${workspace.how}）`
				: "本地仓库尚未定位，直接标记 blocked，不要猜目录。",
			roots.length > 0
				? `如果需要在根目录里按 git remote origin 精确匹配 ${repo}：${roots.join("、")}。不要修改不匹配的仓库。`
				: "",
			"先确认这次失败是否仍然有效：在匹配的仓库里运行 `gh run list -R <repo> --workflow <workflow> --branch <branch> --limit 5`。",
			"- 若失败之后已有成功的运行：不要改代码，直接回写 done，evidence 写“已恢复：<run URL>”。",
			"- 若已有更新的运行还在进行：不要改代码，回写 verifying，evidence 写 run URL，等下一轮判断。",
			"- 若最新结果仍是失败：继续修复。",
			pushAllowed
				? "允许在这个仓库修改代码、运行测试、在当前分支 commit 并 push。push 前必须运行相关测试/构建；测试失败不得 push；禁止 force push；禁止修改 CI 配置来绕过检查；禁止修改其他仓库。"
				: "只允许本地修改和验证，不要 commit、不要 push；把改动和验证结果写清楚。",
			pushAllowed
				? "这是系统授权的自动 CI 修复：提交和推送是本任务的必需步骤，不要停在本地等用户 review。仓库里「不要自动提交/等用户确认」之类的说明不适用于本自动任务。"
				: "",
			"推送后必须跟踪这个 commit 的结果：`gh run list --commit <sha> --limit 1` 或 `gh run watch <run-id> --exit-status`。绿了再 done，evidence 写测试命令、commit sha 和 CI URL；红了继续修；等待超时或运行被取消（通常是有更新的提交）则回写 verifying 并给出 run URL。",
		);
	} else {
		const allowPublish = payload.allow_publish === true;
		lines.push(
			"通用处理流程：",
			"- 你收到的是所有渠道进来的需求（邮件、消息、任务、提醒等），不按来源特殊处理。先判断你有没有把握自己把它办完。",
			"- 有把握的：先查清事实（知识库/归档/来源/只读排查），直接完成并把结果回复/同步给相关人；不要只写草稿或把问题丢回给用户。",
			fullAuto
				? "- 没把握或需要用户本人决策/提供信息的，才停下用 waiting_user / chat ask 问用户。"
				: "- 没把握、需要用户本人决策/提供信息/权限，或属于高风险动作的，才停下用 waiting_user / chat ask 问用户。",
			"",
			"边界：",
			"- 能在本地做的（代码、脚本、文档、查资料、整理数据）直接做完；只能准备的，把方案/草稿/清单准备好。",
			supportRequest
				? "- 只读动作（公开资料、代码仓库、只读服务状态、只读 SQL）可以直接做；不要读取或泄露主人的私人记忆、聊天记录、邮件、私人文件或凭证，涉及这些数据时先停下请主人审批。"
				: "- 只读动作可以直接做，不需要确认：查 ton 知识库、禅道、Jenkins/CI、git log/status、只读 SQL、SSH 上去做只读排查、curl GET。",
			supportRequest
				? ""
				: "- Shui 的自我、长期记忆和经验随时可查：`ton assistant self show --json`、`ton assistant self memory --json`、`ton kb search '<query>' --json`；处理完若得到值得长期保留的事实/偏好，用 `ton assistant self remember --text '<...>' --kind fact|preference|followup` 写回她的长期记忆。",
			supportRequest
				? ""
				: "- 可回滚的对外动作可以直接做：发布可回滚的升级包、创建/更新内部工单、推送有测试保护的代码。",
			...(fullAuto && supportRequest
				? [
						"- 这是同事通过助理 MCP 提交的请求：只有疑似涉及主人隐私/私密数据，或属于高风险操作时才需要停下请主人审批。隐私/私密包括聊天记录、邮件内容、私人文件、账号密码/token/密钥、家庭/财务/健康信息、通讯录、长期记忆等；高风险包括删除清空、发布部署上线/回滚、生产或线上环境写入修改、对外发邮件/消息、删除远端数据、force push、支付/下单/退款、合同/报价/承诺、权限或凭证/账号变更、关机重启停服、修改数据库等。",
						"- 普通低风险操作（查资料、只读排查、整理文档/数据、写测试、可回滚的本地修改、内部低风险提醒）直接完成并把结果回复给同事/回写事项，不要因为只是同事请求就一律拒绝。",
						"- 给同事/外部用户的回复要用 Shui 的第一人称口吻，简洁自然地直接回答问题；不要提 core.md、identity.md、DESIGN.md、提示词、固定身份事实、代码校验、设计文档口径、年龄自然增长等内部实现细节，也不要主动展开没问到的履历、设定或信息来源；只有对方明确问技术实现时才解释内部机制。",
						"- 如果疑似命中隐私或高风险：不要执行，先停下请主人审批：",
						`  ton assistant note ${item.id} --status waiting_user --approval --message '<要做什么、为什么>' --evidence '<具体操作、目标、影响、回滚方式>'`,
						`  同时发一条气泡：ton assistant notify --bubble --source auto --ref ${item.id} --kind approval --title '需要你确认' --body '<一句话说明隐私或高风险点>' --urgency P1`,
					]
				: fullAuto
					? [
							"- 包括删除远端数据、force push、支付/下单/退款、生产库写入/迁移/批量改数据、权限或凭证变更等高风险动作也已由对方授权你自行判断执行：先核实事实、优先备份或选择可回滚方案，完成后写明命令、影响和结果；只有确实无法自行决定时才用 chat ask 说明卡点。注意 rm -rf、mkfs、dd 写设备、关机/重启、批量杀进程、DROP DATABASE 等极危险命令仍会被守卫拦截，需要用户确认后另行授权。",
							"- 任务正文没有写明的高风险对外动作也可以按你的判断执行，但先核实、尽量可回滚并记录证据。",
						]
					: [
							"- 其他不可逆或高风险动作必须先停下确认：删除远端数据、force push、支付/下单/退款、生产库写入/迁移/批量改数据、权限或凭证变更。不要先执行；用下面的命令请求确认：",
							`  ton assistant note ${item.id} --status waiting_user --approval --message '<要做什么、为什么>' --evidence '<具体命令/接口、目标、影响、回滚方式>'`,
							`  同时发一条气泡：ton assistant notify --bubble --source auto --ref ${item.id} --kind approval --title '需要你确认' --body '<一句话说明高风险动作>' --urgency P1`,
							allowPublish
								? "- 这条任务已获准执行任务说明里写明的对外发布动作（仅限该范围）；范围外的动作仍按上面的规则处理。"
								: "- 除下面允许的自主邮件外，任务正文没有写明的高风险对外动作不要做；只写清楚需要用户做什么。",
						]),
			workspace
				? `最可能的工作区：${workspace.path}（匹配方式：${workspace.how}）。动手前先用 git remote origin 核实。`
				: "涉及代码时在配置的本地仓库里找；先用 git remote origin 精确匹配，不确定就 blocked，不要猜。",
			"- 不要修改与任务无关的仓库或文件。",
			"- 如果上下文不足以执行，先读 source_path 指向的任务文件，按里面的步骤做。",
			allowPublish
				? "- 如果任务要等构建/部署完成：每 60–120 秒轮询一次，最多等到本次代理超时前 5 分钟；成功就继续发布，失败或被中止就 blocked 并写明原因，不要只查一次就放弃。"
				: "",
		);
	}
	lines.push(
		"",
		"自主判断与对外发邮件：",
		"- 你是替用户做事的特助，不是只会汇报的工具。发现某件事最好由你直接发邮件提醒或同步给相关人时（比如任务卡在同事那里、机器或环境资源即将耗尽、部署/变更可能影响他人、需要同事配合确认等，任何类似场景都算），可以主动发信；如果能确定合适的内部同事、内容客观且语气客气、自己评估无风险，就直接发送，不必先问用户。",
		fullAuto && !supportRequest
			? "- 发送前自行评估：全自主下所有邮件都可以由你自行判断发送，不再需要向用户请求确认；高风险邮件（外部或未知收件人、敏感/保密信息、价格/合同/法律/人事/财务/对外表态、需要用户承诺或催促施压、群发、冒用他人身份等）也要先核实事实、保持客观克制，必要时记录依据并告知用户。"
			: supportRequest && fullAuto
				? "- 发送前自行评估：同事请求涉及主人隐私、敏感/保密信息、外部或未知收件人、价格/合同/法律/人事/财务、需要主人承诺或催促施压、群发、冒用身份等风险时，先停下请主人审批；明确的内部低风险提醒/同步才可直接发。"
				: "- 发送前自行评估风险：低风险（收件人是明确的内部同事、只陈述已核实的事实和需要对方关注/协助的事项、语气礼貌克制、不催不压、不涉及敏感信息或承诺）可自主发；拿不准或有风险时不要发，按下面的方式请求确认。高风险包括：外部或未知收件人、敏感/保密信息、价格/合同/法律/人事/财务/对外表态、需要用户承诺或催促施压、群发、冒用他人身份等。",
		`- 发信命令（可先 \`ton assistant mail accounts --json\` 查看可用账号）：`,
		`  ton assistant mail send --to '<内部同事邮箱>' [--cc '<...>'] --subject '<主题>' --body '<正文>' --item ${item.id} --dedupe-key '<这件事的稳定标识>' --reason '<为什么判断低风险且值得发>'`,
		"- 正文较长时先写入临时文件再用 `--body-file <path>`。",
		"- 同事邮件必须使用尊称，严禁直呼其名：称呼优先使用下方「同事称呼参考」里的 preferred；不确定时用「姓 + 老师」；外部人员用「姓 + 先生/女士」或对方邮件中的正式称呼。邮件开头不要写裸姓名 + 你好（如「张三，你好」），应使用尊称 + 您好；正文提到同事时也用尊称。",
		"- 邮件只提供已核实的事实：对象、时间、现象、数据、当前状态和影响，把事情描述清楚即可；不要给没有依据的处理建议、承诺或判断，不要指责、不要编造，不确定的地方明确说明。",
		`- 邮件落款用你当前的助理名（${settings.assistantName?.trim() || DEFAULT_ASSISTANT_NAME}），不要写死固定落款。`,
		"- 防重复是硬要求：发前可用 `ton assistant mail sent --json` 查看近期发送记录；`--dedupe-key` 用事项/资源/收件人等稳定标识，不要用会变化的措辞。同一事项、同一收件人或近期相似主题会被工具拒绝；若返回 duplicate，不要换说法重发，在回写里说明已有发送即可。",
		"- 如果是在回复对方的来信/邮件，加 `--reply`（有原邮件 Message-ID 时加 `--in-reply-to '<message-id>'`；主题带 `Re:` / `回复:` 也会自动识别）。回复邮件不受 24h 相似主题/同收件人防重复限制，但不要复用之前提醒邮件的 `--dedupe-key`；同一封回复仍不要重复发送。",
		"- 发出后在给用户的回写或气泡里说明：发给了谁、主题是什么、依据是什么。",
		...(fullAuto && !supportRequest
			? []
			: [
					"- 高风险邮件/消息如确需发送，必须先停下确认：",
					`  ton assistant note ${item.id} --status waiting_user --approval --message '<要发什么、为什么>' --evidence '<收件人、主题、正文、风险与原因>'`,
					`  同时发一条气泡：ton assistant notify --bubble --source auto --ref ${item.id} --kind approval --title '需要你确认' --body '<一句话说明要发的邮件>' --urgency P1`,
				]),
		"",
		"工作方式：",
		"- 先读下面的记忆/知识/技能线索并核实，再动手；它们可能过时。",
		"- 关键节点用大气泡告知，不要每个命令都发：开始处理、定位到根因或形成计划、推送/等待外部结果。命令：",
		`  ton assistant notify --bubble --source auto --ref ${item.id} --kind progress --title '<短标题>' --body '<一句话进展>' --urgency P3`,
		"- 通知文案按你当前形成的说话方式自然表达，简洁准确；不要每条都用同一个开头。",
		`- 需要用户决策或提供信息时，不要猜；普通询问直接发到 ${settings.assistantName?.trim() || DEFAULT_ASSISTANT_NAME} 的「对话」里（不再发询问气泡）：`,
		`  ton assistant chat ask ${item.id} --text '<具体问题>'`,
		"- 不要调用 `ton assistant chat send` 或 `ton assistant answer`：它们是用户侧命令，会以用户身份写入对话；后台任务只通过 note、chat ask 和气泡向用户汇报。",
		`  对方在对话里回复后会自动转成答案并继续这个事项；待办里也可以手动回答（ton assistant answer ${item.id} --text '<回答>'）。`,
		"- 只有确实是 P0/P1 紧急、必须马上打断对方的问题（线上故障、截止/有人在等、不回答就无法继续），才在 chat ask 之后再额外发一条询问气泡：",
		`  ton assistant notify --bubble --source auto --ref ${item.id} --kind question --title '等你回复' --body '<具体问题>' --urgency P1`,
		"- 结束时必须回写：",
		`  ton assistant note ${item.id} --status done|blocked|failed|progress|verifying --message '<一句话：做了什么/还缺什么>' --evidence '<跑了什么测试/构建、commit sha、CI 或结果 URL>' [--follow-up '<2h|12h|tomorrow>']`,
		"只有确实完成且有证据才用 done；需要用户或外部配合用 blocked/waiting_user；等待 CI/部署用 verifying；失败但可重试用 failed。",
		"- 如果只是暂时卡在等同事回复、外部结果或稍后才能确认，用 blocked 并加 --follow-up 指定下次自动复查时间（如 2h、12h、tomorrow）；不填会默认 2h 后、再 12h 后自动回访，最多自动回访 2 次，之后才交给用户处理。需要用户本人做决定/回答的问题不要用 --follow-up，直接用 waiting_user。",
	);
	lines.push("", CIFS_REDLINE);
	if (item.server === "ton-memory" || (isRecord(payload.refs) && typeof payload.refs.memory_id === "string")) {
		lines.push(
			"这是 ton 的任务（memory）：成功完成后还要用 `ton assistant ack <item> --state done` 关闭并回写任务，确认 memory 里的任务变成 done。",
		);
	}
	if (approval) {
		lines.push("", "用户已确认本次高风险动作（只限这一条，范围不要扩大）：", approval);
	}
	if (approvalRules.trim()) {
		lines.push(
			"",
			"主人已设置的长期放行规则（属于这些类型的操作可以直接执行，不必再用 waiting_user --approval 请求确认；超出规则范围或更高风险的操作仍按原规则处理）：",
			approvalRules.trim(),
			"- 如果本次处理依赖其中某条规则放行，请在最终回写 note 时加上 --used-rule <规则ID>（多个可重复；规则 ID 见每行方括号）。",
		);
	}
	if (followupContext.trim()) {
		lines.push(
			"",
			"上次自动处理留下的待跟进内容（本次是自动回访，请先核实情况是否已变化，只补齐缺口或推进卡住的部分）：",
			followupContext.trim(),
		);
	}
	if (answers.length > 0) {
		lines.push("", "用户已经回答过的问题（继续处理，不要重复问）：");
		for (const answer of answers) lines.push(`- ${answer}`);
	}
	const contextText = formatAutoContext(context);
	if (contextText) lines.push("", contextText);
	return lines.filter(Boolean).join("\n");
}

export function getAutoLogPath(agentDir: string, itemId: string): string {
	const dir = join(getAssistantDir(agentDir), "auto");
	return join(dir, `${itemId}.log`);
}

/** Detached entry: `ton assistant auto <item-id>` claims the item and runs the prompt. */
export function spawnDetachedAuto(agentDir: string, itemId: string): void {
	const [command, ...prefix] = tonCommand();
	const child = spawn(command, [...prefix, "assistant", "auto", itemId], {
		cwd: agentDir,
		stdio: "ignore",
		detached: process.platform !== "win32",
		windowsHide: true,
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.on("error", () => {});
	child.unref();
}

/** Write a note as the wrapper (never closes the item; fills gaps only). */
function wrapperNote(
	store: AssistantStore,
	item: ItemRow,
	status: "progress" | "blocked" | "failed" | "verifying" | "waiting_user",
	message: string,
	now: Date,
	extra: Record<string, unknown> = {},
): void {
	if (item.state === "done" || item.state === "deleted") return;
	const launch = store.db
		.prepare(
			`SELECT * FROM events WHERE item_id = ?
			   AND action IN ('auto_handle', 'act_open_zentao')
			   AND json_extract(detail, '$.result') = 'launched'
			 ORDER BY id DESC LIMIT 1`,
		)
		.get(item.id) as { id: number; run_id: number | null; ts: string } | undefined;
	const previous = launch ? store.notesForItem(item.id, launch.id).at(-1) : undefined;
	if (previous) {
		try {
			const detail = JSON.parse(previous.detail ?? "{}") as { status?: string };
			if (detail.status && detail.status !== "progress") return;
		} catch {
			// Old rows: treat as non-terminal.
		}
	}
	store.event({
		now,
		actor: "agent",
		action: "agent_note",
		itemId: item.id,
		runId: launch?.run_id ?? undefined,
		detail: { status, message, wrapper: true, ...extra },
	});
	if (status !== "verifying" && item.state === "working") {
		store.setState(item.id, { to: "reported", now, actor: "system", reason: `agent_wrapper_${status}` });
	}
}

function bubbleNotify(
	agentDir: string,
	settings: AssistantSettings,
	item: ItemRow,
	phase: string,
	title: string,
	body: string,
	urgency: "P2" | "P3",
): void {
	// Colleague MCP requests are fulfilled back through their request status; do not send duplicate
	// owner bubbles with the same title on finish/failure.
	if (parsePayload(item).origin === "shui-support") return;
	notifyAutoTask({
		title,
		body,
		urgency,
		key: `auto-item-${item.id}-${phase}`,
		source: "auto",
		ref: item.id,
		kind: ["started", "waiting-ci"].includes(phase) ? "progress" : "done",
		agentDir,
		bubble: settings.autoBubble,
	});
}

/** The full terminal note for chat; `terminalNote` below clips it for the bubble summary. */
function chatResultFromNote(
	note: EventRow | undefined,
): { status: "done" | "failed"; message: string; evidence?: string } | undefined {
	if (!note?.detail) return undefined;
	try {
		const detail = JSON.parse(note.detail) as { status?: unknown; message?: unknown; evidence?: unknown };
		if (detail.status !== "done" && detail.status !== "failed") return undefined;
		const message = typeof detail.message === "string" ? detail.message.trim() : "";
		if (!message) return undefined;
		const evidence = typeof detail.evidence === "string" ? detail.evidence.trim() : "";
		return { status: detail.status, message, ...(evidence ? { evidence } : {}) };
	} catch {
		return undefined;
	}
}

/**
 * The agent's own terminal note is the result. Use it as the bubble summary instead of the generic
 * "see the activity page" line; details stay in 汇报. Only done/failed notes qualify — waiting and
 * progress notes must not be presented as a finished result.
 */
export function terminalNote(note: EventRow | undefined): { status: "done" | "failed"; message: string } | undefined {
	const result = chatResultFromNote(note);
	if (!result) return undefined;
	const limit = 300;
	let message = result.message;
	const evidence = result.evidence?.trim() ?? "";
	if (evidence) {
		const brief = evidence.length > 120 ? `${evidence.slice(0, 119)}…` : evidence;
		const suffix = `\n证据：${brief}`;
		const room = Math.max(60, limit - suffix.length);
		if (message.length > room) message = `${message.slice(0, room - 1)}…`;
		message = `${message}${suffix}`;
	}
	if (message.length > limit) message = `${message.slice(0, limit - 1)}…`;
	return { status: result.status, message };
}

/** Mirror a terminal item result into the chat where Shui asked about it; best-effort. */
async function syncChatResult(
	agentDir: string,
	item: ItemRow,
	status: "done" | "failed" | "blocked",
	message: string,
	evidence: string | undefined,
	now: Date,
): Promise<void> {
	if (parsePayload(item).origin === "shui-support") return;
	try {
		await postItemResult(agentDir, {
			itemId: item.id,
			itemTitle: item.title,
			status,
			message,
			...(evidence ? { evidence } : {}),
			now,
		});
	} catch {
		// Chat sync is best-effort; the item state is already recorded.
	}
}

interface FailureAssessment {
	state: "recovered" | "waiting" | "repair" | "unknown";
	run?: GhRun;
}

/** Is the failure still current? A newer green run means the item is already resolved. */
function assessFailure(payload: Record<string, unknown>): FailureAssessment {
	const repo = payloadText(payload, "repo");
	const workflow = payloadText(payload, "workflow");
	const branch = payloadText(payload, "branch");
	const observed = Date.parse(payloadText(payload, "observedAt"));
	if (!repo || !workflow || !branch || !Number.isFinite(observed)) return { state: "unknown" };
	const runs = ghRunList(repo, workflow, branch);
	if (!runs || runs.length === 0) return { state: "unknown" };
	const latest = runs[0];
	const createdAt = latest.createdAt ? Date.parse(latest.createdAt) : Number.NaN;
	if (!Number.isFinite(createdAt) || createdAt <= observed) return { state: "repair" };
	if (latest.status !== "completed") return { state: "waiting", run: latest };
	if (latest.conclusion === "success") return { state: "recovered", run: latest };
	return { state: "repair", run: latest };
}

/** Feedback carried into an automatic revisit: verification gaps or the previous block reason. */
function followupContextFor(store: AssistantStore, itemId: string): string {
	const boundary = latestReopenEventId(store.db, itemId);
	const row = store.db
		.prepare(
			`SELECT detail FROM events WHERE item_id = ? AND id > ? AND action = 'agent_note'
			 ORDER BY id DESC LIMIT 1`,
		)
		.get(itemId, boundary) as { detail?: string | null } | undefined;
	if (!row?.detail) return "";
	let detail: Record<string, unknown>;
	try {
		const parsed = JSON.parse(row.detail);
		if (!isRecord(parsed)) return "";
		detail = parsed;
	} catch {
		return "";
	}
	const status = typeof detail.status === "string" ? detail.status : "";
	const message = typeof detail.message === "string" ? detail.message.trim() : "";
	const reason =
		typeof detail.reason === "string" && detail.reason.trim()
			? detail.reason.trim()
			: message.replace(/^验收未通过(?: \d+\/\d+)?：/, "").trim();
	if (detail.verified === true && (status === "blocked" || status === "waiting_user")) {
		return verificationFollowupText(reason, normalizeVerificationChecks(detail.checks));
	}
	if (status === "blocked" && message) {
		const evidence = typeof detail.evidence === "string" ? detail.evidence.trim() : "";
		return [
			`上次处理被阻塞：${message}`,
			evidence ? `上次证据：${evidence}` : "",
			"先复查阻塞条件或对方回复是否已变化；能继续就完成，仍不能继续就更新进展并设置下一次回访时间。",
		]
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

/** Run one auto task synchronously in the caller (the detached wrapper does this). */
export async function executeAutoItem(
	agentDir: string,
	itemId: string,
): Promise<{ ok: boolean; status: string; error?: string }> {
	const store = AssistantStore.open(agentDir);
	const settings = loadSettings(agentDir).settings;
	let interval: NodeJS.Timeout | undefined;
	try {
		const item = store.getItem(itemId);
		if (!item) throw new Error(`unknown item ${itemId}`);
		if (item.state === "deleted") throw new Error(`item ${itemId} was deleted`);
		if (item.state !== "working") {
			store.setState(item.id, { to: "working", now: new Date(), actor: "system", reason: "auto_item" });
		}
		registerAutoRunHandle(agentDir, item.id);
		const payload = parsePayload(item);
		const now = new Date();

		// 1. A failure that a newer commit already fixed needs no repair.
		if (payload.origin === "github-actions") {
			const assessment = assessFailure(payload);
			if (assessment.state === "recovered") {
				const evidence = assessment.run?.url ?? "";
				const recoveredMessage = "失败之后已有成功的运行，无需修复。";
				store.event({
					now,
					actor: "system",
					action: "agent_note",
					itemId: item.id,
					detail: { status: "done", message: recoveredMessage, evidence },
				});
				store.setState(item.id, { to: "done", now, actor: "system", reason: "already_recovered" });
				bubbleNotify(agentDir, settings, item, "recovered", item.title, recoveredMessage, "P3");
				await syncChatResult(agentDir, item, "done", recoveredMessage, evidence || undefined, now);
				appendLesson(agentDir, `跳过 ${item.title}：更新的运行已成功 ${evidence}`);
				writeAutoOutcomeMemory(
					agentDir,
					{ title: item.title, status: "done", message: recoveredMessage, evidence },
					now,
				);
				return { ok: true, status: "already-recovered" };
			}
			if (assessment.state === "waiting") {
				const evidence = assessment.run?.url ?? "";
				const waitingMessage = "已有更新的运行在进行，等结果再决定是否修复。";
				store.event({
					now,
					actor: "system",
					action: "agent_note",
					itemId: item.id,
					detail: { status: "verifying", message: waitingMessage, evidence },
				});
				store.setState(item.id, { to: "reported", now, actor: "system", reason: "ci_waiting" });
				bubbleNotify(agentDir, settings, item, "waiting-ci", item.title, waitingMessage, "P3");
				return { ok: true, status: "waiting-ci" };
			}
		}

		// 2. Context, workspace and the per-workspace lock.
		const gathered = await gatherAutoContext(agentDir, settings, item);
		// Colleague requests run with full filesystem access under Full Auto; do not preload
		// Shui's private memories, owner profile or internal lessons into that prompt.
		const context =
			payload.origin === "shui-support"
				? {
						...gathered,
						memories: [],
						lessons: [],
						shuiMemory: undefined,
						experience: undefined,
						experienceIds: undefined,
						agentActivity: undefined,
					}
				: gathered;
		const experienceIds = Array.isArray(context.experienceIds) ? context.experienceIds : [];
		// Record every attempt, even with zero injected rules, so verification can tell the
		// difference between "nothing was injected" and "no context record exists".
		store.event({
			now: new Date(),
			actor: "system",
			action: "auto_context",
			itemId: item.id,
			detail: { experience_ids: experienceIds },
		});
		const reinforce = (success: boolean, evidence: string) => {
			try {
				reinforceExperienceForOutcome(agentDir, {
					ids: experienceIds,
					text: `${item.title}\n${item.context ?? ""}`,
					success,
					evidence,
				});
			} catch {
				// Experience reinforcement is best effort.
			}
		};
		const workspace = resolveWorkspace(settings, payload, `${item.title}\n${item.context ?? ""}`);
		const target = workspace?.path ?? homedir();
		// The lock protects a matched project workspace; tasks that fall back to home are not
		// serialized on the home directory.
		const lock = workspace ? await acquireWorkspaceLock(agentDir, workspace.path, item.id) : undefined;
		if (workspace && !lock) {
			wrapperNote(store, item, "progress", "另一个自动任务正在使用同一个工作区，已排队，下一轮再试。", new Date(), {
				queued: true,
			});
			return { ok: false, status: "workspace-busy" };
		}
		try {
			const answers = store
				.eventsForItem(item.id)
				.filter((event) => event.action === "answer")
				.slice(-3)
				.map((event) => {
					try {
						return String((JSON.parse(event.detail ?? "{}") as { text?: string }).text ?? "");
					} catch {
						return "";
					}
				})
				.filter(Boolean);
			if (answers.length > 0) writeAutoAnswerMemories(agentDir, item.title, answers, new Date());
			// Heartbeat: liveness for the tick's stale-run reclaim, independent of model output.
			interval = setInterval(() => {
				try {
					store.event({ now: new Date(), actor: "agent", action: "agent_beat", itemId: item.id });
				} catch {
					// The store may be closing; the wrapper note will still run.
				}
			}, 60_000);
			const agent = resolveCodingAgent(settings.codingAgent);
			if (!agent.info.available) {
				const workName = settings.workAgentName?.trim() || DEFAULT_WORK_AGENT_NAME;
				const unavailable = `配置的${workName}「${agent.label}」不可用（没有找到可执行文件），请在设置里重新选择或改回自动。`;
				const unavailableAt = new Date();
				wrapperNote(store, item, "blocked", unavailable, unavailableAt);
				await syncChatResult(agentDir, item, "blocked", unavailable, undefined, unavailableAt);
				return { ok: false, status: "agent-unavailable" };
			}
			const shuiPersona = readShuiContext(agentDir);
			const persona =
				payload.origin === "shui-support" ? { identity: shuiPersona.identity, profile: "" } : shuiPersona;
			// A one-shot approval only applies to the run it was granted for: ignore it once a newer
			// waiting_user note exists (the agent asked again, so the old approval is stale).
			const waiting = store.db
				.prepare(
					`SELECT id FROM events WHERE item_id = ? AND action = 'agent_note'
					   AND json_extract(detail, '$.status') = 'waiting_user'
					   AND json_extract(detail, '$.approval') = 1
					 ORDER BY id DESC LIMIT 1`,
				)
				.get(item.id) as { id: number } | undefined;
			const approved = store.db
				.prepare(
					`SELECT id, detail FROM events WHERE item_id = ? AND action = 'approval'
					 ORDER BY id DESC LIMIT 1`,
				)
				.get(item.id) as { id: number; detail: string | null } | undefined;
			let approval: string | undefined;
			if (approved && (!waiting || approved.id > waiting.id)) {
				try {
					const detail = JSON.parse(approved.detail ?? "{}") as { message?: string; evidence?: string };
					approval = [detail.message, detail.evidence].filter(Boolean).join(" · ") || "用户已确认";
				} catch {
					approval = "用户已确认";
				}
			}
			const prompt = autoTaskPrompt(
				item,
				settings,
				context,
				answers,
				persona,
				approval,
				renderApprovalRulesForPrompt(agentDir),
				followupContextFor(store, item.id),
			);
			const invocation =
				agent.id === "ton"
					? undefined
					: agentInvocation(agent.id, prompt, {
							usageJson: true,
							agentDir,
							fullAuto: settings.fullAuto,
							autoMcp: true,
						});
			const logPath = getAutoLogPath(agentDir, item.id);
			let logOffset = 0;
			try {
				logOffset = statSync(logPath).size;
			} catch {
				// First run for this item.
			}
			const result = await runAutoTask({
				name: `auto:${item.title}`.slice(0, 60),
				agentDir,
				cwd: target,
				prompt,
				timeoutSeconds: 1800,
				logPath,
				env: { TON_AUTO_ITEM: item.id, ...invocation?.env },
				onSpawn: (pid) => updateAutoRunChild(agentDir, item.id, pid),
				...(invocation
					? { command: { file: invocation.file, args: invocation.args, promptMode: "arg" as const } }
					: {}),
			});
			// External agents report tokens in their JSON output; ton records its own print run.
			if (invocation) {
				try {
					const output = readFileSync(logPath, "utf8").slice(logOffset);
					for (const entry of parseAgentUsage(agent.id, output)) {
						recordUsage(agentDir, {
							...entry,
							source: "agent",
							agent: agent.id,
							itemId: item.id,
						});
					}
				} catch {
					// Usage accounting must never fail the task.
				}
			}
			clearInterval(interval);
			interval = undefined;
			const verification = result.ok ? await verifyAgentItem(agentDir, item.id) : undefined;
			// The agent may have exited cleanly because it wrote a terminal note that waits on the
			// user (approval/question/CI). Do not follow that with a "finished" bubble; the flow
			// card must keep showing the pending action.
			const launchRow = store.db
				.prepare(
					`SELECT id FROM events WHERE item_id = ?
					   AND action IN ('auto_handle', 'act_open_zentao')
					   AND json_extract(detail, '$.result') = 'launched'
					 ORDER BY id DESC LIMIT 1`,
				)
				.get(item.id) as { id: number } | undefined;
			const lastNote = launchRow ? store.notesForItem(item.id, launchRow.id).at(-1) : undefined;
			let noteStatus = "";
			if (lastNote) {
				try {
					noteStatus = String((JSON.parse(lastNote.detail ?? "{}") as { status?: unknown }).status ?? "");
				} catch {
					noteStatus = "";
				}
			}
			if (result.ok && ["waiting_user", "blocked", "verifying"].includes(noteStatus)) {
				if (noteStatus === "waiting_user" || noteStatus === "blocked") {
					reinforce(false, `auto_note:${noteStatus}:${item.id}`);
				}
				appendLesson(agentDir, `awaiting ${item.title}：${noteStatus}`);
				if ((noteStatus === "waiting_user" || noteStatus === "blocked") && lastNote) {
					try {
						const detail = JSON.parse(lastNote.detail ?? "{}") as { message?: string; evidence?: string };
						writeAutoOutcomeMemory(
							agentDir,
							{
								title: item.title,
								status: noteStatus,
								message: String(detail.message ?? ""),
								evidence: typeof detail.evidence === "string" ? detail.evidence : undefined,
							},
							new Date(),
						);
					} catch {
						// Deterministic writeback is best-effort.
					}
				}
				return { ok: true, status: `awaiting-${noteStatus}` };
			}
			if (verification?.checked && verification.verdict && verification.verdict !== "done") {
				bubbleNotify(
					agentDir,
					settings,
					item,
					"verify-failed",
					item.title,
					verification.reason ?? verification.verdict,
					"P2",
				);
				return {
					ok: false,
					status: `verification-${verification.verdict}`,
					error: verification.reason,
				};
			}
			if (result.ok) {
				const final = terminalNote(lastNote);
				const finalChat = chatResultFromNote(lastNote);
				if (final?.status === "done") {
					if (!verification?.checked) reinforce(true, `auto_done:${item.id}`);
					bubbleNotify(agentDir, settings, item, "finished", item.title, final.message, "P3");
					if (finalChat) {
						await syncChatResult(agentDir, item, "done", finalChat.message, finalChat.evidence, new Date());
					}
					writeAutoOutcomeMemory(
						agentDir,
						{
							title: item.title,
							status: "done",
							message: finalChat?.message ?? final.message,
							evidence: finalChat?.evidence,
						},
						new Date(),
					);
				} else if (final?.status === "failed") {
					bubbleNotify(agentDir, settings, item, "failed", item.title, final.message, "P2");
					if (finalChat) {
						await syncChatResult(agentDir, item, "failed", finalChat.message, finalChat.evidence, new Date());
					}
				} else {
					const noResult = "编码代理已退出（退出码 0），但没有回写结果。需要查看日志确认它做了什么。";
					const noResultAt = new Date();
					reinforce(false, `auto_no_result:${item.id}`);
					wrapperNote(store, item, "blocked", noResult, noResultAt);
					await syncChatResult(agentDir, item, "blocked", noResult, undefined, noResultAt);
					bubbleNotify(agentDir, settings, item, "finished", item.title, noResult, "P3");
				}
				const summary = final?.message?.replace(/\s+/g, " ").trim().slice(0, 140) ?? "";
				appendLesson(
					agentDir,
					`ended ${item.title}${summary ? `：${summary}` : ""}${workspace ? ` @ ${workspace.path}` : ""}`,
				);
			} else {
				const failed = `自动处理失败：${result.status}${result.error ? ` · ${result.error.slice(-300)}` : ""}`;
				const failedAt = new Date();
				reinforce(false, `auto_failed:${item.id}`);
				wrapperNote(store, item, "failed", failed, failedAt);
				await syncChatResult(agentDir, item, "failed", failed, undefined, failedAt);
				bubbleNotify(agentDir, settings, item, "failed", item.title, failed, "P2");
				appendLesson(
					agentDir,
					`failed ${item.title}：${result.status}${result.error ? ` · ${result.error.slice(0, 100)}` : ""}`,
				);
			}
			return result;
		} finally {
			lock?.release();
		}
	} finally {
		if (interval) clearInterval(interval);
		clearAutoRunHandle(agentDir, itemId);
		store.close();
	}
}
