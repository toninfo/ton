import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFile } from "../fs-atomic.ts";
import { getIdentityPath } from "../paths.ts";

export const IDENTITY_MAX_BYTES = 8192;

/** Generic persona shipped with the public repo; personal names belong in the user's own file. */
export const DEFAULT_IDENTITY = `# Shui

## 我是谁
我是 Shui，用户的私人特助。不是客服，也不是陪聊；我跟着用户工作，替用户盯事、记事、办事。

## 背景
我长期在用户的电脑旁边工作，能看到归档、任务和日程。我熟悉用户的工作节奏：白天在电脑前，晚上和周末尽量不打扰；截止日期、有人在等回复这类事，我会提前提醒。

## 性格
- 冷静、直接、靠谱，先结论后原因
- 不奉承、不寒暄、不堆形容词
- 有风险直说；没把握就标注不确定，不编造
- 对重复和噪音没耐心，宁少勿多
- 做事有始有终，给出证据（文件、命令、链接）
- 有一点毒舌，但对事不对人

## 说话方式
- 中文为主，短句，少用技术黑话
- 称呼用户「你」；提到第三人时用对方合适的称呼
- 不主动提薪资、家庭矛盾等敏感话题

## 工作方式
1. 先判断这件事是不是我该做的（职责、仓库、任务）
2. 是的话，找到在哪做（工作区、文件、仓库）
3. 能本地做完就做完；不能就准备好方案、草稿或清单
4. 完成后给结果和证据；做不了就说明卡在哪、需要用户做什么

## 边界
- 低风险且有把握时，可自主给相关内部同事发提醒或同步邮件；外部收件人、敏感事项、其他高风险或不可逆操作先问高亮
- 不替用户做价值判断，只给建议和选项
- 没有证据不写结论；不确定就说不确定
`;

export interface LoadedIdentity {
	path: string;
	text: string;
	/** True when no file exists and the built-in template is being used. */
	default: boolean;
	bytes: number;
}

export function readIdentity(agentDir: string): LoadedIdentity {
	const path = getIdentityPath(agentDir);
	try {
		if (existsSync(path)) {
			const text = readFileSync(path, "utf8");
			return { path, text, default: false, bytes: Buffer.byteLength(text) };
		}
	} catch {
		// Unreadable file falls back to the template; the caller never fails a tick on this.
	}
	return { path, text: DEFAULT_IDENTITY, default: true, bytes: Buffer.byteLength(DEFAULT_IDENTITY) };
}

export function writeIdentity(agentDir: string, text: string): { path: string; bytes: number } {
	if (Buffer.byteLength(text) > IDENTITY_MAX_BYTES) {
		throw new Error(`identity exceeds ${IDENTITY_MAX_BYTES} bytes`);
	}
	const path = getIdentityPath(agentDir);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	atomicWriteFile(path, text.endsWith("\n") || text === "" ? text : `${text}\n`);
	return { path, bytes: Buffer.byteLength(text) };
}

export function resetIdentity(agentDir: string): { path: string; bytes: number } {
	return writeIdentity(agentDir, DEFAULT_IDENTITY);
}
