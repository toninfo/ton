/**
 * 双机共享配置：`<memory-repo>/fleet/config.json` + `fleet/secrets.enc`。
 * 非敏感来源配置走 JSON；token/邮箱密码用 fleet key 加密后随 Git 同步。
 * `enabled` 和本机路径不共享（启停由职责租约决定）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { expandTildePath } from "../../config.ts";
import { atomicWriteFile } from "../assistant/fs-atomic.ts";
import { loadEmailAccountPassword, setEmailAccountPassword } from "../kb/archive/collector-secrets.ts";
import {
	type CollectorsConfig,
	emailAccounts,
	loadCollectorsConfig,
	saveCollectorsConfig,
} from "../kb/archive/collectors-config.ts";
import { loadMemoryConfig } from "../memory/config.ts";
import { commitAndPush, ensureRepo, pullRepo } from "../memory/git-sync.ts";
import { getMemoryRepoDir } from "../memory/paths.ts";
import { loadOrCreateFleetKey, openJson, sealJson } from "./crypto.ts";

interface FleetConfig {
	schema: 1;
	revision: number;
	updatedAt: string;
	updatedBy: string;
	collectors: {
		email?: Array<Record<string, unknown>>;
		notion?: { pageIds?: string[] };
		"tencent-docs"?: {
			clientId?: string;
			openId?: string;
			folderIds?: string[];
			fileIds?: string[];
		};
		git?: { repos?: Array<{ url?: string; branch?: string }> };
		obsidian?: { vaults?: Array<{ name?: string; paths?: Record<string, string> }> };
	};
	ocr?: Record<string, unknown>;
	judge?: Record<string, unknown>;
}

interface FleetSecrets {
	notionToken?: string;
	tencent?: Record<string, unknown>;
	emailPasswords?: Record<string, string>;
}

interface FleetState {
	revision: number;
	lastPullAt?: number;
}

function readKbJson(agentDir: string, name: string): Record<string, unknown> {
	try {
		const raw = JSON.parse(readFileSync(join(agentDir, "kb", name), "utf8")) as unknown;
		return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function writeKbJson(agentDir: string, name: string, value: Record<string, unknown>): void {
	const file = join(agentDir, "kb", name);
	mkdirSync(dirname(file), { recursive: true });
	atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function statePath(agentDir: string): string {
	return join(agentDir, "fleet", "state.json");
}

function readState(agentDir: string): FleetState {
	try {
		const raw = JSON.parse(readFileSync(statePath(agentDir), "utf8")) as FleetState;
		return { revision: raw.revision ?? 0, lastPullAt: raw.lastPullAt };
	} catch {
		return { revision: 0 };
	}
}

function writeState(agentDir: string, state: FleetState): void {
	mkdirSync(dirname(statePath(agentDir)), { recursive: true });
	writeFileSync(statePath(agentDir), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function repoContext(
	agentDir: string,
): { dir: string; repo: NonNullable<ReturnType<typeof loadMemoryConfig>["repo"]> } | undefined {
	const config = loadMemoryConfig(agentDir);
	if (!config.repo) return undefined;
	return { dir: getMemoryRepoDir(agentDir), repo: config.repo };
}

function readToken(path: string | undefined): string {
	if (!path?.trim()) return "";
	try {
		return readFileSync(join(expandTildePath(path.trim())), "utf8").trim();
	} catch {
		return "";
	}
}

function readJson(path: string | undefined): Record<string, unknown> {
	const text = readToken(path);
	if (!text) return {};
	try {
		const raw = JSON.parse(text) as unknown;
		return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function writeSecretFile(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, { mode: 0o600 });
}

function defaultTokenPath(name: string): string {
	return join(homedir(), ".config", "ton", name);
}

/** 取本机配置中可共享的部分；obsidian 按节点记录各自路径。 */
function shareableCollectors(
	agentDir: string,
	previous?: FleetConfig["collectors"],
): Pick<FleetConfig, "collectors" | "ocr" | "judge"> {
	const cfg = loadCollectorsConfig(agentDir);
	const tencentFile = readJson(cfg["tencent-docs"]?.tokenFile);
	const node = hostname();
	const obsidianMap = new Map<string, Record<string, string>>();
	for (const vault of previous?.obsidian?.vaults ?? []) {
		const name = vault.name?.trim() || "";
		if (name) obsidianMap.set(name, { ...vault.paths });
	}
	const localVaults = (cfg.obsidian?.vaults ?? [])
		.map((vault) => ({
			name: vault.name?.trim() || (vault.path ? vault.path.split(/[\\/]/).filter(Boolean).pop() || "" : ""),
			path: vault.path?.trim() || "",
		}))
		.filter((vault) => vault.name && vault.path);
	for (const vault of localVaults) {
		obsidianMap.set(vault.name, { ...(obsidianMap.get(vault.name) ?? {}), [node]: vault.path });
	}
	const base: FleetConfig["collectors"] = {
		email: emailAccounts(cfg).map((account) => {
			const { ...rest } = account as Record<string, unknown>;
			delete rest.password;
			return rest;
		}),
		notion: { pageIds: cfg.notion?.pageIds ?? [] },
		"tencent-docs": {
			clientId:
				cfg["tencent-docs"]?.clientId?.trim() ||
				(typeof tencentFile.client_id === "string" ? tencentFile.client_id : ""),
			openId:
				cfg["tencent-docs"]?.openId?.trim() || (typeof tencentFile.open_id === "string" ? tencentFile.open_id : ""),
			folderIds: cfg["tencent-docs"]?.folderIds ?? [],
			fileIds: cfg["tencent-docs"]?.fileIds ?? [],
		},
		git: {
			repos: (cfg.git?.repos ?? [])
				.filter((repo) => repo.url?.trim())
				.map((repo) => ({ url: repo.url, branch: repo.branch })),
		},
		obsidian: {
			vaults: [...obsidianMap.entries()].map(([name, paths]) => ({ name, paths })),
		},
	};
	const ocr = readKbJson(agentDir, "ocr.json");
	const judge = readKbJson(agentDir, "judge.json");
	delete judge.apiKeyEnv;
	delete judge.apiKeyFile;
	return { collectors: base, ocr, judge };
}

function localSecrets(agentDir: string, cfg: CollectorsConfig): FleetSecrets {
	const notionToken = cfg.notion?.token?.trim() || readToken(cfg.notion?.tokenFile);
	const tencent = readJson(cfg["tencent-docs"]?.tokenFile);
	const emailPasswords: Record<string, string> = {};
	for (const account of emailAccounts(cfg)) {
		const user = account.user?.trim();
		if (!user) continue;
		const password = loadEmailAccountPassword(agentDir, user);
		if (password) emailPasswords[user.toLowerCase()] = password;
	}
	return { notionToken: notionToken || undefined, tencent, emailPasswords };
}

/** 把共享配置写回本机；保留 enabled、tokenFile 和本机路径。 */
function applyShared(agentDir: string, shared: FleetConfig, secrets: FleetSecrets | undefined): void {
	const current = loadCollectorsConfig(agentDir);
	const node = hostname();
	const next: CollectorsConfig = { ...current };
	if (Array.isArray(shared.collectors.email)) next.email = shared.collectors.email as never;
	if (shared.collectors.notion?.pageIds)
		next.notion = { ...current.notion, pageIds: shared.collectors.notion.pageIds };
	if (shared.collectors["tencent-docs"]) {
		next["tencent-docs"] = { ...current["tencent-docs"], ...shared.collectors["tencent-docs"] };
	}
	if (shared.collectors.git?.repos) {
		const localPaths = (current.git?.repos ?? []).filter((repo) => repo.path?.trim());
		next.git = { repos: [...shared.collectors.git.repos.map((repo) => ({ ...repo })), ...localPaths] };
	}
	if (shared.collectors.obsidian?.vaults) {
		const vaults = shared.collectors.obsidian.vaults.flatMap((vault) => {
			const path = vault.paths?.[node] || Object.values(vault.paths ?? {})[0];
			return path ? [{ path }] : [];
		});
		next.obsidian = { vaults };
	}

	if (secrets?.notionToken) {
		const file = current.notion?.tokenFile?.trim() || defaultTokenPath("notion-token");
		writeSecretFile(file, `${secrets.notionToken}\n`);
		next.notion = { ...next.notion, tokenFile: file };
	}
	if (secrets?.tencent && Object.keys(secrets.tencent).length > 0) {
		const file = current["tencent-docs"]?.tokenFile?.trim() || defaultTokenPath("tencent-token.json");
		writeSecretFile(file, `${JSON.stringify(secrets.tencent, null, 2)}\n`);
		next["tencent-docs"] = { ...next["tencent-docs"], tokenFile: file };
	}
	for (const [user, password] of Object.entries(secrets?.emailPasswords ?? {})) {
		if (password) setEmailAccountPassword(agentDir, user, password);
	}
	saveCollectorsConfig(agentDir, next);
	if (shared.ocr) {
		writeKbJson(agentDir, "ocr.json", { ...readKbJson(agentDir, "ocr.json"), ...shared.ocr });
	}
	if (shared.judge) {
		const currentJudge = readKbJson(agentDir, "judge.json");
		writeKbJson(agentDir, "judge.json", {
			...currentJudge,
			...shared.judge,
			apiKey: currentJudge.apiKey,
			apiKeyEnv: currentJudge.apiKeyEnv,
			apiKeyFile: currentJudge.apiKeyFile,
		});
	}
}

export interface FleetPullResult {
	status: "disabled" | "skipped" | "applied" | "error";
	revision?: number;
	error?: string;
}

/** 从共享仓库拉取配置；30 秒内不重复 pull。 */
export async function pullFleet(agentDir: string, options: { minIntervalMs?: number } = {}): Promise<FleetPullResult> {
	const context = repoContext(agentDir);
	if (!context) return { status: "disabled" };
	const state = readState(agentDir);
	const minInterval = options.minIntervalMs ?? 30_000;
	if (state.lastPullAt && Date.now() - state.lastPullAt < minInterval) {
		return { status: "skipped", revision: state.revision };
	}
	try {
		await ensureRepo(context.dir, context.repo);
		await pullRepo(context.dir, context.repo);
		const file = join(context.dir, "fleet", "config.json");
		if (!existsSync(file)) {
			writeState(agentDir, { ...state, lastPullAt: Date.now() });
			return { status: "skipped" };
		}
		const shared = JSON.parse(readFileSync(file, "utf8")) as FleetConfig;
		if ((shared.revision ?? 0) <= state.revision) {
			writeState(agentDir, { ...state, lastPullAt: Date.now() });
			return { status: "skipped", revision: shared.revision };
		}
		const secretsFile = join(context.dir, "fleet", "secrets.enc");
		const secrets = existsSync(secretsFile)
			? openJson<FleetSecrets>(loadOrCreateFleetKey(), readFileSync(secretsFile, "utf8"))
			: undefined;
		applyShared(agentDir, shared, secrets);
		writeState(agentDir, { revision: shared.revision, lastPullAt: Date.now() });
		return { status: "applied", revision: shared.revision };
	} catch (error) {
		writeState(agentDir, { ...state, lastPullAt: Date.now() });
		return { status: "error", error: error instanceof Error ? error.message : String(error) };
	}
}

export interface FleetPushResult {
	status: "disabled" | "ok" | "error";
	revision?: number;
	error?: string;
}

/** 保存配置后自动写回共享仓库并推送。 */
export async function pushFleet(agentDir: string): Promise<FleetPushResult> {
	const context = repoContext(agentDir);
	if (!context) return { status: "disabled" };
	try {
		await ensureRepo(context.dir, context.repo);
		try {
			await pullRepo(context.dir, context.repo);
		} catch {
			// 远端不可用也允许本地提交，下次再推
		}
		const fleetDir = join(context.dir, "fleet");
		const file = join(fleetDir, "config.json");
		let previous: FleetConfig | undefined;
		try {
			previous = JSON.parse(readFileSync(file, "utf8")) as FleetConfig;
		} catch {
			previous = undefined;
		}
		const state = readState(agentDir);
		const revision = Math.max(previous?.revision ?? 0, state.revision) + 1;
		const share = shareableCollectors(agentDir, previous?.collectors);
		const shared: FleetConfig = {
			schema: 1,
			revision,
			updatedAt: new Date().toISOString(),
			updatedBy: hostname(),
			collectors: share.collectors,
			ocr: share.ocr,
			judge: share.judge,
		};
		const cfg = loadCollectorsConfig(agentDir);
		const secrets = localSecrets(agentDir, cfg);
		mkdirSync(fleetDir, { recursive: true });
		writeFileSync(file, `${JSON.stringify(shared, null, 2)}\n`, "utf8");
		writeFileSync(join(fleetDir, "secrets.enc"), sealJson(loadOrCreateFleetKey(), secrets), "utf8");
		const pushed = await commitAndPush(
			context.dir,
			context.repo,
			["fleet/config.json", "fleet/secrets.enc"],
			`fleet: config r${revision} (${hostname()})`,
		);
		if (!pushed) {
			// 内容相同也要推进本地 revision
		}
		writeState(agentDir, { revision, lastPullAt: Date.now() });
		return { status: "ok", revision };
	} catch (error) {
		return { status: "error", error: error instanceof Error ? error.message : String(error) };
	}
}
