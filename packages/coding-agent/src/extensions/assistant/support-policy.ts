/**
 * Risk gate for colleague requests arriving through the assistant MCP.
 *
 * Full Auto lets Shui execute ordinary colleague requests without asking the owner. Two classes
 * still need explicit approval: suspected exposure of the owner's private data, and suspected
 * high-risk actions. The rules are intentionally conservative: a false positive only costs one
 * approval click, while a miss could leak data or touch shared systems.
 */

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
			/聊天记录|聊天内容|聊天归档|对话记录|对话内容|私聊|邮件内容|邮件正文|邮件原文|邮件记录|收件箱|邮箱内容|未读邮件|邮件归档|微信消息|微信记录|钉钉消息|飞书消息|短信记录|通话记录|chat\.json|support-sessions/i,
	},
	{
		label: "邮箱/微信/钉钉/飞书",
		pattern: /邮箱|收件箱|微信|钉钉|飞书/i,
	},
	{
		label: "个人隐私信息",
		pattern:
			/隐私|私人文件|个人文件|个人数据|个人信息|身份证|护照|银行卡|手机号|电话号码|住址|家庭住址|家庭信息|家人|老婆|妻子|丈夫|孩子|儿子|女儿|工资|薪资|欠薪|收入|病历|体检|健康档案|照片|画像|日记|自述|通讯录|长期记忆|记忆库|self\.json|people-aliases|state\.db|\.ton\//i,
	},
	{
		label: "主人私人资料",
		pattern:
			/(?:主人|老板)(?:的)?(?:隐私|私人|个人信息|聊天|邮件|文件|数据|记录|日程|日历|行程|位置|行踪|财务|账号|密码|照片)/,
	},
];

const HIGH_RISK_RULES: readonly RiskRule[] = [
	{
		label: "删除/清空/格式化",
		pattern:
			/删除|删掉|删了|清除|清空|清理|清库|清表|格式化|抹除|销毁|批量删|rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|\brm\s+-rf\b|shred|wipe|drop\s+(?:table|database|schema)|truncate\s|delete\s+from/i,
	},
	{
		label: "关机/重启/停服",
		pattern:
			/关机|重启|停服|停止服务|停止容器|shutdown|reboot|poweroff|halt|init\s+[06]|kill\s+-9|批量杀进程|终止进程/i,
	},
	{
		label: "发布/部署/生产环境",
		pattern:
			/发布|部署|上线|回滚|force[ _-]?push|强制推送|强推|reset\s+--hard|(?:生产|线上|正式|prod(?:uction)?)(?:环境|库|数据库|服务|机器|服务器|配置|数据|系统)/i,
	},
	{
		label: "对外发送消息",
		pattern: /发邮件|发送邮件|回复邮件|邮件给|发消息|发送消息|发微信|群发|群发消息|发短信|打电话|通知所有人|@所有人/i,
	},
	{
		label: "支付/合同/承诺",
		pattern: /支付|付款|转账|汇款|下单|退款|购买|采购|合同|签署|签约|报价|投标|招投标|担保|承诺|贷款|发票|报销/,
	},
	{
		label: "权限/账号/安全配置",
		pattern:
			/权限|授权|开通账号|创建用户|添加用户|禁用用户|删除用户|改密码|修改密码|重置密码|重置凭证|吊销|证书|防火墙|安全组|\bACL\b|白名单|黑名单|DNS记录|域名解析|修改.{0,6}(?:端口|配置)|(?:改|修改|开放|关闭).{0,6}(?:端口|防火墙|安全组)/i,
	},
	{
		label: "数据库写入/迁移",
		pattern:
			/\binsert\s+into\b|\bupdate\s+\S+\s+set\b|\balter\s+table\b|数据库迁移|迁移数据|改表|改库|批量改数据|写入.{0,8}(?:数据库|生产)/i,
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

/** Decide whether a colleague request needs owner approval even in Full Auto. */
export function assessSupportRequest(title: string, request: string): SupportRequestAssessment {
	const text = `${title}\n${request}`.normalize("NFKC");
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
