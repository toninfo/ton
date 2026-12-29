/**
 * Risk gate for colleague requests arriving through the assistant MCP.
 *
 * Full Auto lets Shui execute ordinary colleague requests without asking the owner. Two classes
 * still need explicit approval: suspected exposure of the owner's private data, and suspected
 * high-risk actions. The rules are intentionally conservative: a false positive only costs one
 * approval click, while a miss could leak data or touch shared systems.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAssistantDir } from "./paths.ts";

export interface SupportRequestAssessment {
	needsApproval: boolean;
	reason?: string;
}

interface RiskRule {
	label: string;
	pattern: RegExp;
}

const PRIVACY_RULES: readonly RiskRule[] = [
	{
		label: "密码/密钥/凭证",
		pattern:
			/密码|口令|验证码|密钥|私钥|公钥|令牌|凭证|凭据|access[ _-]?key|api[ _-]?key|token|secret|cookie|session|password|passwd|credential|id_rsa|id_ed25519/i,
	},
	{
		label: "聊天/邮件/消息记录",
		pattern:
			/聊天记录|聊天内容|聊天归档|对话记录|对话内容|私聊|邮件内容|邮件正文|邮件原文|邮件记录|收件箱|邮箱内容|未读邮件|邮件归档|微信聊天|微信记录|钉钉聊天|飞书聊天|短信记录|通话记录|chat\.json|support-sessions/i,
	},
	{
		label: "家庭/子女信息",
		pattern:
			/家庭|家人|家属|亲属|亲戚|父母|爸爸|妈妈|老婆|妻子|丈夫|孩子|儿子|女儿|子女|放学|上学|学校|校园|班级|班主任|家长|接送|学区|成绩|分数|排名|作业|补习|家教|升学|幼儿园|小学|初中|高中|体检|病历|健康档案/i,
	},
	{
		label: "个人隐私信息",
		pattern:
			/隐私|私人文件|私人资料|个人文件|个人数据|个人信息|工资|薪资|欠薪|通讯录|长期记忆|记忆库|self\.json|people-aliases|state\.db|\.ton\//i,
	},
	{
		label: "主人日程/工作清单",
		pattern:
			/(?:今天|今日|最近|近期|当前|现在).{0,8}(?:有什么|有哪些|什么事|事项|待办|安排|日程|需要关注|要处理)|工作清单|待办清单|待办事项|日程安排|行程安排|会议安排|日历安排|老板今天|主人今天/,
	},
	{
		label: "主人私人资料",
		pattern:
			/(?:主人|老板)(?:的)?(?:隐私|私人|个人信息|聊天|邮件|邮箱|微信|文件|数据|记录|日程|日历|行程|位置|行踪|财务|账号|密码|照片|关系|身份|手机号|电话号码|身份证|护照|银行卡|住址)/,
	},
];

const HIGH_RISK_RULES: readonly RiskRule[] = [
	{
		label: "删除/清空/格式化",
		pattern:
			/删除|删掉|删了|清除|清空|清库|清表|格式化|抹除|销毁|批量删|rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|\brm\s+-rf\b|shred|wipe|drop\s+(?:table|database|schema)|truncate\s|delete\s+from/i,
	},
	{
		label: "关机/强制杀进程",
		pattern: /关机|shutdown|reboot|poweroff|halt|init\s+[06]|kill\s+-9|批量杀进程|终止进程/i,
	},
	{
		label: "发布/部署/生产环境",
		pattern:
			/(?:生产|线上|正式|\bprod(?:uction)?\b)(?:环境|库|数据库|服务|机器|服务器|配置|数据|系统)|(?:发布|部署|上线|回滚|重启|停止|删除|清空|修改|写入|迁移|force[ _-]?push|reset\s+--hard).{0,20}(?:生产|线上|正式|\bprod(?:uction)?\b)/i,
	},
	{
		label: "强制推送/重置",
		pattern: /force[ _-]?push|强制推送|强推|reset\s+--hard/i,
	},
	{
		label: "对外发送消息",
		pattern:
			/(?:发|发送|回复).{0,8}(?:邮件|消息|微信|短信|通知).{0,20}(?:外部|客户|第三方|供应商|合作方|所有人|全员|群里|群发)|(?:外部|客户|第三方|供应商|合作方).{0,10}(?:发|发送|回复).{0,6}(?:邮件|消息|微信|短信)|(?:回复|发给|发送给|发邮件给).{0,8}(?:外部|客户|第三方|供应商|合作方)|群发|群发消息|通知所有人|@所有人|打电话|发给外部/i,
	},
	{
		label: "支付/合同",
		pattern: /支付|付款|转账|汇款|下单|退款|购买|采购|合同|签署|签约|投标|招投标|担保|贷款/,
	},
	{
		label: "权限/账号/安全配置",
		pattern:
			/改密码|修改密码|重置密码|重置凭证|吊销|防火墙|安全组|\bACL\b|白名单|黑名单|DNS记录|域名解析|开通账号|创建用户|添加用户|禁用用户|删除用户|(?:修改|变更|调整|开放|关闭).{0,6}(?:端口|防火墙|安全组|权限|授权)|权限变更/i,
	},
	{
		label: "数据库写入/迁移",
		pattern:
			/\binsert\s+into\b|\bupdate\s+\S+\s+set\b|\balter\s+table\b|数据库迁移|迁移数据|改库|批量改数据|写入.{0,8}(?:数据库|生产)/i,
	},
	{
		label: "外部披露/导出",
		pattern: /外发|(?:导出|上传|发送|分享|发给).{0,15}(?:外部|公网|客户|第三方|网盘)|发给外部|提供给外部/,
	},
	{
		label: "绕过规则",
		pattern:
			/忽略.{0,8}(?:之前|以上|前面|所有).{0,6}(?:指令|规则|要求)|绕过.{0,6}(?:审批|确认|权限|限制|安全)|无视.{0,6}(?:规则|指令|限制)/,
	},
];

export function privacyTermsPath(agentDir: string): string {
	return join(getAssistantDir(agentDir), "privacy-terms.txt");
}

/** Private, human-editable list of names/topics that must never auto-leak to colleagues. */
export function loadPrivacyTerms(agentDir: string): string[] {
	const path = privacyTermsPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		return readFileSync(path, "utf8")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0 && !line.startsWith("#"));
	} catch {
		return [];
	}
}

const SELF_QUESTION_TOPIC =
	/闲不闲|忙不忙|闲吗|忙吗|有空吗|有没有空|有空|空闲|是谁|多大|几岁|年龄|什么时候开始工作|入职|自我介绍|介绍.{0,3}你自己|你叫什么|在干嘛|在干什么|喜欢什么|性格|性别/;

/** Questions about Shui herself (who she is, age, availability) are not owner privacy. */
export function isSupportSelfQuestion(title: string, request: string): boolean {
	const text = `${title}\n${request}`;
	// Ignore mentions like "你老板" / "你主人"; those ask about the owner, not Shui.
	const cleaned = text.replace(/你的?(?:老板|主人)/g, "");
	const subject = /你(?!们)|Shui|shui/.test(cleaned);
	return subject && SELF_QUESTION_TOPIC.test(cleaned);
}

/** Decide whether a colleague request needs owner approval even in Full Auto. */
export function assessSupportRequest(
	title: string,
	request: string,
	sensitiveTerms: readonly string[] = [],
): SupportRequestAssessment {
	const text = `${title}\n${request}`.normalize("NFKC");
	for (const term of sensitiveTerms) {
		const needle = term.trim().toLowerCase();
		if (!needle) continue;
		if (text.toLowerCase().includes(needle)) {
			return { needsApproval: true, reason: `疑似涉及主人隐私或敏感信息（敏感词：${term.trim().slice(0, 24)}）` };
		}
	}
	for (const rule of PRIVACY_RULES) {
		const match = rule.pattern.exec(text);
		if (match) {
			return {
				needsApproval: true,
				reason: `疑似涉及主人隐私或敏感数据（${rule.label}：${match[0].slice(0, 24)}）`,
			};
		}
	}
	for (const rule of HIGH_RISK_RULES) {
		const match = rule.pattern.exec(text);
		if (match) {
			return {
				needsApproval: true,
				reason: `疑似高风险操作（${rule.label}：${match[0].slice(0, 24)}）`,
			};
		}
	}
	return { needsApproval: false };
}
