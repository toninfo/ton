/**
 * 本机健康自检：只报告“是否配置/是否快到期”，绝不返回 token、密码或密钥内容。
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expandTildePath } from "../../config.ts";
import { hasEmailAccountPassword } from "../kb/archive/collector-secrets.ts";
import { emailAccounts, loadCollectorsConfig } from "../kb/archive/collectors-config.ts";
import { loadJudgeConfig } from "../kb/wechat/judge-config.ts";
import { loadOcrConfig } from "../kb/wechat/ocr-config.ts";
import { loadMemoryConfig } from "../memory/config.ts";
import { fleetKeyPath } from "./crypto.ts";

export interface DoctorCredential {
	id: string;
	label: string;
	ok: boolean;
	warn?: boolean;
	detail: string;
	expiresAt?: string;
	daysLeft?: number;
}

export interface FleetDoctor {
	fleetKey: { present: boolean; path: string };
	memory: { configured: boolean };
	credentials: DoctorCredential[];
}

function readText(path: string | undefined): string {
	if (!path?.trim()) return "";
	try {
		return readFileSync(expandTildePath(path.trim()), "utf8").trim();
	} catch {
		return "";
	}
}

function readJson(path: string | undefined): Record<string, unknown> {
	const text = readText(path);
	if (!text) return {};
	try {
		const raw = JSON.parse(text) as unknown;
		return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function jwtExpiry(token: string): number | undefined {
	const part = token.split(".")[1];
	if (!part) return undefined;
	try {
		const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown };
		return typeof payload.exp === "number" ? payload.exp : undefined;
	} catch {
		return undefined;
	}
}

function expiryDetail(exp?: number): Pick<DoctorCredential, "ok" | "warn" | "detail" | "expiresAt" | "daysLeft"> {
	if (!exp) return { ok: true, detail: "已配置（未提供到期时间）" };
	const at = new Date(exp * 1000);
	const daysLeft = Math.floor((at.getTime() - Date.now()) / 86_400_000);
	if (daysLeft < 0)
		return { ok: false, detail: `已过期（${at.toLocaleDateString()}）`, expiresAt: at.toISOString(), daysLeft };
	return {
		ok: true,
		warn: daysLeft <= 3,
		detail: daysLeft <= 3 ? `${daysLeft} 天后过期，请重新授权` : `有效期至 ${at.toLocaleDateString()}`,
		expiresAt: at.toISOString(),
		daysLeft,
	};
}

export function collectFleetDoctor(agentDir: string): FleetDoctor {
	const cfg = loadCollectorsConfig(agentDir);
	const credentials: DoctorCredential[] = [];

	for (const account of emailAccounts(cfg)) {
		const user = account.user?.trim();
		if (!user) continue;
		credentials.push({
			id: `email:${user}`,
			label: `邮箱 ${account.name?.trim() || user}`,
			ok: hasEmailAccountPassword(agentDir, account),
			detail: hasEmailAccountPassword(agentDir, account) ? "已配置密码" : "缺少密码",
		});
	}

	const notionToken =
		cfg.notion?.token?.trim() || readText(cfg.notion?.tokenFile) || (process.env.TON_NOTION_TOKEN ?? "").trim() || "";
	credentials.push({
		id: "notion",
		label: "Notion",
		ok: Boolean(notionToken),
		detail: notionToken ? "已配置 token" : "缺少 token",
	});

	const tencentFile = cfg["tencent-docs"]?.tokenFile?.trim();
	const tencent = readJson(tencentFile);
	const tencentToken =
		(typeof tencent.access_token === "string" ? tencent.access_token : "") ||
		cfg["tencent-docs"]?.accessToken?.trim() ||
		(process.env.TON_TENCENT_DOCS_ACCESS_TOKEN ?? "").trim();
	const tencentExp = tencentToken ? jwtExpiry(tencentToken) : undefined;
	const tencentState = tencentToken
		? expiryDetail(tencentExp)
		: { ok: false, detail: "未授权（token 文件不存在或为空）" };
	credentials.push({ id: "tencent-docs", label: "腾讯文档", ...tencentState });

	const ocr = loadOcrConfig(agentDir);
	credentials.push({
		id: "ocr",
		label: "OCR",
		ok: ocr.enabled && Boolean(ocr.baseUrl.trim()),
		detail: ocr.enabled ? (ocr.baseUrl.trim() ? "已配置端点" : "缺少端点") : "未启用",
	});

	const judge = loadJudgeConfig(agentDir);
	const keyPresent = Boolean((judge.apiKeyEnv && process.env[judge.apiKeyEnv]?.trim()) || readText(judge.apiKeyFile));
	credentials.push({
		id: "judge",
		label: "判官",
		ok: judge.enabled && Boolean(judge.baseUrl.trim()) && Boolean(judge.model.trim()),
		detail: judge.enabled ? (keyPresent ? "已配置（含密钥）" : "已配置（无需密钥）") : "未启用",
	});

	const keyPath = fleetKeyPath();
	return {
		fleetKey: { present: existsSync(keyPath), path: keyPath },
		memory: { configured: Boolean(loadMemoryConfig(agentDir).repo) },
		credentials,
	};
}

/** 默认路径便于排障时手工核对。 */
export function defaultCredentialDir(): string {
	return join(homedir(), ".config", "ton");
}
