/**
 * 采集器凭据与路径配置。落在 agentDir/kb/collectors.json（密码只存环境变量名）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expandTildePath } from "../../../config.ts";
import { getKbDir } from "../paths.ts";
import type { ArchiveSlot } from "./layout.ts";

export interface EmailAccountConfig {
	/** 账号备注名；也用作归档子目录名 */
	name?: string;
	host?: string;
	port?: number;
	user?: string;
	/** 密码所在环境变量名，例如 TON_EMAIL_PASSWORD */
	passwordEnv?: string;
	folders?: string[];
	tls?: boolean;
	/** 发信 SMTP 主机；留空时由 IMAP host 推导（imap.example.com → smtp.example.com） */
	smtpHost?: string;
	smtpPort?: number;
	/** true=SSL/TLS 直连（默认 465）；false=明文/STARTTLS（默认 587） */
	smtpSecure?: boolean;
	/** 发件人显示名 */
	fromName?: string;
	/** 多个邮箱时优先用此账号发信 */
	defaultSend?: boolean;
}

/** 邮件账号数组；数组顺序决定设置页顺序 */
export type EmailCollectorConfig = EmailAccountConfig[];

export interface NotionCollectorConfig {
	/** 或环境变量 TON_NOTION_TOKEN */
	tokenEnv?: string;
	token?: string;
	/** 600 权限文件；优先于 token 字段 */
	tokenFile?: string;
	pageIds?: string[];
	maxPages?: number;
	/** 列表翻页上限（页，page_size=100）；默认 20 */
	maxListPages?: number;
	/** 列表结果上限（条）；默认 2000 */
	maxListItems?: number;
	/** 单次同步 API 调用上限（列表 + markdown）；默认 500 */
	maxApiCalls?: number;
}

export interface ObsidianVaultEntry {
	/** 本机 vault 绝对路径（含 .obsidian） */
	path?: string;
	/** 归档子目录名；默认取文件夹名 */
	name?: string;
}

export interface ObsidianCollectorConfig {
	vaults?: ObsidianVaultEntry[];
}

export interface TencentDocsCollectorConfig {
	/** 600 权限 JSON（access_token/open_id/client_id），字段缺失时回退到下面的显式配置 */
	tokenFile?: string;
	clientId?: string;
	clientSecret?: string;
	openId?: string;
	accessToken?: string;
	refreshToken?: string;
	/** 也可用环境变量 TON_TENCENT_DOCS_* */
	folderIds?: string[];
	fileIds?: string[];
}

export interface GitRepoEntry {
	/** 远程仓库 URL */
	url?: string;
	/** 本机已有仓库路径 */
	path?: string;
	/** 落在 <归档根>/git/<name>/；默认从 url/path 推 */
	name?: string;
	branch?: string;
}

export interface GitCollectorConfig {
	repos?: GitRepoEntry[];
}

/** WeChat archive filters. IDs are exact peer ids; names are display names/aliases. */
export interface WechatCollectorConfig {
	blacklist?: string[];
	blacklistIds?: string[];
	blacklistNameMode?: "contains" | "exact";
}

/** 用户在 Settings 启用的采集来源；未启用的不挂 KB、不在列表里占一行 */
export type CollectorEnabledMap = Partial<Record<ArchiveSlot, boolean>>;

export interface CollectorsConfig {
	enabled?: CollectorEnabledMap;
	email?: EmailCollectorConfig;
	notion?: NotionCollectorConfig;
	obsidian?: ObsidianCollectorConfig;
	"tencent-docs"?: TencentDocsCollectorConfig;
	git?: GitCollectorConfig;
	wechat?: WechatCollectorConfig;
}

export function archiveSlotRootId(slot: ArchiveSlot): string {
	return slot === "wechat" ? "archive-wechat" : `archive-${slot}`;
}

/** 是否启用该采集器（仅 collectors.json 里 enabled[slot]===true） */
export function isCollectorEnabled(cfg: CollectorsConfig, slot: ArchiveSlot): boolean {
	return cfg.enabled?.[slot] === true;
}

/** 用户显式启用的采集器，按配置顺序 */
export function enabledCollectorSlots(cfg: CollectorsConfig): ArchiveSlot[] {
	return (Object.keys(cfg.enabled ?? {}) as ArchiveSlot[]).filter((slot) => isCollectorEnabled(cfg, slot));
}

function configPath(agentDir: string): string {
	return join(getKbDir(agentDir), "collectors.json");
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadCollectorsConfig(agentDir: string): CollectorsConfig {
	const file = configPath(agentDir);
	if (!existsSync(file)) return {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!isObject(raw)) return {};
		return raw as CollectorsConfig;
	} catch {
		return {};
	}
}

export function saveCollectorsConfig(agentDir: string, config: CollectorsConfig): void {
	mkdirSync(getKbDir(agentDir), { recursive: true });
	writeFileSync(configPath(agentDir), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export function patchCollectorsConfig(agentDir: string, patch: CollectorsConfig): CollectorsConfig {
	const current = loadCollectorsConfig(agentDir);
	const next = { ...current, ...patch };
	for (const key of Object.keys(patch) as Array<keyof CollectorsConfig>) {
		const value = patch[key];
		if (value === null) {
			delete next[key];
			continue;
		}
		// 必须和 patch 之前的配置合并；否则 enabled 这类 map 会被单个 key 覆盖。
		if (isObject(value) && isObject(current[key])) {
			next[key] = { ...(current[key] as object), ...value } as never;
		}
	}
	saveCollectorsConfig(agentDir, next);
	return next;
}

/** 配置里的邮箱账号（过滤掉非对象项）。 */
export function emailAccounts(cfg: CollectorsConfig | undefined): EmailAccountConfig[] {
	return (cfg?.email || []).filter((entry): entry is EmailAccountConfig => isObject(entry));
}

/** 账号显示名：name > 邮箱地址 > 账号序号 */
export function emailAccountLabel(account: EmailAccountConfig, index: number): string {
	return account.name?.trim() || account.user?.trim() || `账号 ${index + 1}`;
}

/** 配置里的 vault（只保留有 path 的项）。 */
export function obsidianVaults(cfg: ObsidianCollectorConfig | undefined): ObsidianVaultEntry[] {
	return (cfg?.vaults || []).filter(
		(entry): entry is ObsidianVaultEntry =>
			isObject(entry) && typeof entry.path === "string" && Boolean(entry.path.trim()),
	);
}

export function resolveObsidianVaults(cfg: ObsidianCollectorConfig | undefined): string[] {
	return obsidianVaults(cfg)
		.map((entry) => entry.path?.trim() || "")
		.filter(Boolean)
		.map((path) => resolve(expandTildePath(path)));
}

export type RunnableCollectorId = ArchiveSlot;
