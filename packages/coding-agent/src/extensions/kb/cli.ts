/**
 * `ton kb`: 挂载/卸载知识库根、查看状态、重建索引、归档采集、embedding。
 * Agent 只读索引；采集器由 settings / CLI 跑，不暴露给 agent 工具。
 */

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import chalk from "chalk";
import { createSettingsWebContext, handleSettingsApi } from "../../cli/settings-web/api.ts";
import { APP_NAME, CONFIG_DIR_NAME, expandTildePath } from "../../config.ts";
import { patchCollectorsConfig } from "./archive/collectors-config.ts";
import { ensureArchiveLayout } from "./archive/layout.ts";
import { type CollectorSyncId, runCollector } from "./archive/sync.ts";
import { scanAndCacheWechatKeys } from "./archive/wechat-sync.ts";
import { createKbService } from "./service.ts";
import type { KbEmbeddingConfig } from "./types.ts";
import { resolveWechatArchiveRoot } from "./wechat/archive-index.ts";
import { runWechatJudge } from "./wechat/judge.ts";
import { runWechatOcr } from "./wechat/ocr.ts";

const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} kb add <path> [--id <name>]
  ${APP_NAME} kb rm <id|path>
  ${APP_NAME} kb status
  ${APP_NAME} kb reindex [id|path]
  ${APP_NAME} kb search <query>
  ${APP_NAME} kb archive set <path>
  ${APP_NAME} kb archive sync [wechat|email|notion|obsidian|tencent-docs|git|claude-code|codex|opencode|agents|all]
  ${APP_NAME} kb archive config <json>
  ${APP_NAME} kb archive keyscan        (sudo; /proc key scan → kb/wechat-keys.json)
  ${APP_NAME} kb archive ocr [--limit <n>]
  ${APP_NAME} kb archive judge [--limit <n>]
  ${APP_NAME} kb embedding set --model <id> --base-url <url> [--api-key-env <NAME>] [--provider <name>] [--dimensions <n>]
  ${APP_NAME} kb embedding local [--model <name>] [--force]
  ${APP_NAME} kb embedding clear
  ${APP_NAME} kb desktop state|patch|archive-root|sync|reindex|root-add|root-rm|embedding  (Ton Desk internal)

Personal knowledge base: collectors write into the archive root; agent only searches the index.
Config/index: ~/${CONFIG_DIR_NAME}/agent/kb/
Project roots (session-only): ./${CONFIG_DIR_NAME}/kb.yml
Extra folders / Notion export: ${APP_NAME} kb add <dir>

Commands:
  add / rm / status / reindex / search
  archive set/sync/config  归档根；采集器同步；写入 collectors.json
  embedding set      Remote OpenAI-compatible /v1/embeddings
  embedding local    Ollama embed when machine can host it
  embedding clear    Back to FTS-only

Local embedding auto-deploys only when resources + Ollama are available.
Vectors prefer LanceDB under kb/lancedb/; SQLite docs_vec is the fallback.`;

const HELP_HINT = chalk.dim(`Use "${APP_NAME} kb --help" for usage.`);

export interface KbCommandOptions {
	cwd: string;
	agentDir: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
}

export async function runKbCommand(args: string[], options: KbCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [cmd, ...rest] = args;

	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		log(HELP);
		return 0;
	}

	const kb = createKbService(options.agentDir, { cwd: options.cwd });

	try {
		switch (cmd) {
			case "add": {
				const { path, id } = parseAddArgs(rest);
				if (!path) {
					error(`Missing path.\n${HELP_HINT}`);
					return 1;
				}
				const abs = resolve(options.cwd, expandTildePath(path));
				if (!existsSync(abs)) {
					error(`Path not found: ${abs}`);
					return 1;
				}
				const st = statSync(abs);
				if (!st.isDirectory() && !st.isFile()) {
					error(`Not a file or directory: ${abs}`);
					return 1;
				}
				const { root, ingest } = await kb.add(abs, id ? { id } : undefined);
				log(formatIngest(`Added ${root.id} → ${root.path}`, ingest));
				return 0;
			}
			case "rm":
			case "remove": {
				const target = rest[0];
				if (!target) {
					error(`Missing id or path.\n${HELP_HINT}`);
					return 1;
				}
				const result = await kb.remove(target);
				if (!result) {
					error(`Unknown KB root: ${target}`);
					return 1;
				}
				log(`Removed ${result.root.id} (${result.removedDocs} docs)`);
				return 0;
			}
			case "status": {
				// status 前 catch-up，保证数字新鲜
				await kb.catchUp();
				const status = await kb.status();
				const backend = status.vectorBackend !== "none" ? `  vec=${status.vectorBackend}` : "";
				log(`mode=${status.mode}  docs=${status.totalDocs}  vectors=${status.vectorDocs}${backend}`);
				if (status.embedding) {
					const key = status.embedding.apiKeyEnv ? ` key=${status.embedding.apiKeyEnv}` : "";
					const base = status.embedding.baseUrl ? ` ${status.embedding.baseUrl}` : "";
					log(`embedding: ${status.embedding.provider}/${status.embedding.model}${base}${key}`);
				}
				if (status.roots.length === 0) {
					log(`(no roots — ${APP_NAME} kb add <path> | ${APP_NAME} kb archive sync)`);
				} else {
					for (const root of status.roots) {
						const flag = root.reachable ? "" : "  [MISSING — re-confirm path]";
						log(`  ${root.id}: ${root.path}  docs=${root.docs}  type=${root.type}  scope=${root.scope}${flag}`);
					}
				}
				log(`config: ${status.configPath}`);
				log(`index:  ${status.indexPath}`);
				if (status.lancePath) log(`lance:  ${status.lancePath}`);
				return 0;
			}
			case "reindex": {
				const target = rest[0];
				const results = await kb.reindex(target);
				for (const r of results) log(formatIngest(r.rootId, r));
				if (results.length === 0) log("(no roots)");
				return 0;
			}
			case "search": {
				const query = rest.join(" ").trim();
				if (!query) {
					error(`Missing query.\n${HELP_HINT}`);
					return 1;
				}
				const hits = await kb.search(query, 10);
				if (hits.length === 0) {
					log(`No hits for: ${query}`);
					return 0;
				}
				for (const [i, hit] of hits.entries()) {
					const src = hit.source ? ` [${hit.source}]` : "";
					log(`${i + 1}. [${hit.rootId}] ${hit.title}${src}\n   ${hit.path}\n   ${hit.snippet}`);
				}
				return 0;
			}
			case "archive": {
				const sub = rest[0];
				if (sub === "sync") {
					const which = (rest[1] || "all") as CollectorSyncId;
					const allowed = new Set([
						"all",
						"enabled",
						"wechat",
						"email",
						"notion",
						"obsidian",
						"tencent-docs",
						"git",
						"claude-code",
						"codex",
						"opencode",
						"agents",
					]);
					if (!allowed.has(which)) {
						error(`Unknown collector: ${which}\n${HELP_HINT}`);
						return 1;
					}
					const results = await runCollector(options.agentDir, which);
					for (const r of results) {
						const api = typeof r.apiCalls === "number" ? ` [API ${r.apiCalls}]` : "";
						log(`${r.ok ? "ok" : "FAIL"} ${r.id}: ${r.note}${api}`);
					}
					return results.every((r) => r.ok) ? 0 : 1;
				}
				if (sub === "config") {
					const raw = rest.slice(1).join(" ").trim();
					if (!raw) {
						error(
							`Missing JSON patch, e.g. '{"email":{"host":"imap.example.com","user":"a@b.c"}}'\n${HELP_HINT}`,
						);
						return 1;
					}
					let patch: unknown;
					try {
						patch = JSON.parse(raw);
					} catch {
						error("collectors config 必须是 JSON 对象");
						return 1;
					}
					if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
						error("collectors config 必须是 JSON 对象");
						return 1;
					}
					const saved = patchCollectorsConfig(options.agentDir, patch as never);
					log(JSON.stringify(saved, null, 2));
					return 0;
				}
				if (sub === "keyscan") {
					const result = scanAndCacheWechatKeys(options.agentDir);
					log(`keys=${result.keys} file=${result.file}`);
					return result.keys > 0 ? 0 : 1;
				}
				if (sub === "ocr") {
					const root = resolveWechatArchiveRoot(options.agentDir);
					if (!root) {
						error("未找到微信归档根：请配置 kb root type=wechat 或设置 TON_WECHAT_ARCHIVE。");
						return 1;
					}
					const limitIndex = rest.indexOf("--limit");
					const limit = limitIndex >= 0 ? Number(rest[limitIndex + 1]) : undefined;
					const result = await runWechatOcr(options.agentDir, root, {
						limit: Number.isFinite(limit) && limit && limit > 0 ? limit : undefined,
					});
					log(result.note);
					return result.failed > 0 ? 1 : 0;
				}
				if (sub === "judge") {
					const limitIndex = rest.indexOf("--limit");
					const limit = limitIndex >= 0 ? Number(rest[limitIndex + 1]) : undefined;
					const result = await runWechatJudge(options.agentDir, {
						limit: Number.isFinite(limit) && limit && limit > 0 ? limit : undefined,
					});
					log(result.note);
					return result.failed > 0 ? 1 : 0;
				}
				if (sub === "status") {
					const layout = ensureArchiveLayout(options.agentDir);
					log(`Archive root ${layout.root}`);
					for (const [slot, dir] of Object.entries(layout.slots)) log(`  ${slot}: ${dir}`);
					return 0;
				}
				if (sub !== "set") {
					error(`Unknown archive subcommand: ${sub ?? "(missing)"}. Use "archive set <path>".\n${HELP_HINT}`);
					return 1;
				}
				const pathArg = rest[1];
				if (!pathArg) {
					error(`Missing archive root.\n${HELP_HINT}`);
					return 1;
				}
				const layout = ensureArchiveLayout(options.agentDir, resolve(options.cwd, expandTildePath(pathArg)));
				log(`Archive root ${layout.root}`);
				for (const [slot, dir] of Object.entries(layout.slots)) log(`  ${slot}: ${dir}`);
				return 0;
			}
			case "connect": {
				error(
					`连接器已废弃。请用采集器：${APP_NAME} kb archive set <根> 与 ${APP_NAME} kb archive sync；附加目录用 ${APP_NAME} kb add <path>。\n${HELP_HINT}`,
				);
				return 1;
			}
			case "embedding": {
				return await runEmbeddingCommand(rest, kb, log, error);
			}
			case "desktop": {
				return await runDesktopAdmin(rest, options, log, error);
			}
			default:
				error(`Unknown kb command: ${cmd}\n${HELP_HINT}`);
				return 1;
		}
	} catch (err: unknown) {
		error(err instanceof Error ? err.message : String(err));
		return 1;
	}
}

/** `ton kb desktop …`：给 Ton Desk 的 JSON 控制面，复用 Settings 的同一套读写逻辑。 */
async function runDesktopAdmin(
	args: string[],
	options: KbCommandOptions,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const [action, ...restRaw] = args;
	const rest = restRaw.filter((arg) => arg !== "--json");
	const emit = (body: unknown) => log(JSON.stringify(body));
	const fail = (message: string) => {
		emit({ error: message });
		error(message);
		return 1;
	};

	if (!action) return fail(`Missing desktop action.\n${HELP_HINT}`);

	const ctx = await createSettingsWebContext(options.cwd, options.agentDir);
	const call = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown> | undefined> => {
		const url = new URL(path, "http://localhost");
		const result = await handleSettingsApi(ctx, method, url.pathname, body, url.searchParams);
		const payload = result.body;
		if (result.status >= 400) {
			const message =
				payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
					? (payload as { error: string }).error
					: `HTTP ${result.status}`;
			fail(message);
			return undefined;
		}
		return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
	};

	try {
		switch (action) {
			case "state": {
				const body = await call("GET", "/api/kb");
				if (!body) return 1;
				emit(body);
				return 0;
			}
			case "wechat-contacts": {
				const q = rest.join(" ").trim();
				const body = await call("GET", `/api/archive/wechat/contacts?q=${encodeURIComponent(q)}`);
				if (!body) return 1;
				emit(body);
				return 0;
			}
			case "patch": {
				const raw = rest.join(" ").trim();
				const text = raw === "-" || (!raw && !process.stdin.isTTY) ? await readStdinText() : raw;
				if (!text) return fail("缺少 collectors JSON");
				let body: unknown;
				try {
					body = JSON.parse(text);
				} catch {
					return fail("collectors JSON 解析失败");
				}
				const saved = await call("POST", "/api/archive/collectors", body);
				if (!saved) return 1;
				emit(saved);
				return 0;
			}
			case "agents-patch": {
				const raw = rest.join(" ").trim();
				const text = raw === "-" || (!raw && !process.stdin.isTTY) ? await readStdinText() : raw;
				if (!text) return fail("缺少 agents JSON");
				let body: unknown;
				try {
					body = JSON.parse(text);
				} catch {
					return fail("agents JSON 解析失败");
				}
				const saved = await call("POST", "/api/archive/agents", body);
				if (!saved) return 1;
				emit(saved);
				return 0;
			}
			case "archive-root": {
				const path = rest[0]?.trim();
				if (!path) return fail("缺少归档文件夹路径");
				const saved = await call("POST", "/api/archive/root", { path });
				if (!saved) return 1;
				emit(saved);
				return 0;
			}
			case "sync": {
				const id = rest[0]?.trim() || "all";
				const saved = await call("POST", "/api/archive/sync", { id });
				if (!saved) return 1;
				emit(saved);
				return 0;
			}
			case "reindex": {
				const target = rest[0]?.trim() || undefined;
				const saved = await call("POST", "/api/kb/reindex", target ? { target } : {});
				if (!saved) return 1;
				emit(saved);
				return 0;
			}
			case "root-add": {
				const path = rest[0]?.trim();
				if (!path) return fail("缺少目录路径");
				const idIndex = rest.indexOf("--id");
				const id = idIndex >= 0 ? rest[idIndex + 1]?.trim() : undefined;
				const saved = await call("POST", "/api/kb/roots", { path, ...(id ? { id } : {}) });
				if (!saved) return 1;
				emit(saved);
				return 0;
			}
			case "root-rm": {
				const id = rest[0]?.trim();
				if (!id) return fail("缺少 root id");
				const saved = await call("DELETE", `/api/kb/roots/${encodeURIComponent(id)}`);
				if (!saved) return 1;
				emit(saved);
				return 0;
			}
			case "embedding": {
				const raw = rest.join(" ").trim();
				const text = raw === "-" || (!raw && !process.stdin.isTTY) ? await readStdinText() : raw;
				if (!text) return fail("缺少 embedding JSON");
				let body: unknown;
				try {
					body = JSON.parse(text);
				} catch {
					return fail("embedding JSON 解析失败");
				}
				const saved = await call("POST", "/api/kb/embedding", body);
				if (!saved) return 1;
				emit(saved);
				return 0;
			}
			default:
				return fail(`未知 desktop action: ${action}`);
		}
	} catch (err: unknown) {
		emit({ error: err instanceof Error ? err.message : String(err) });
		error(err instanceof Error ? err.message : String(err));
		return 1;
	}
}

async function readStdinText(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
	}
	return Buffer.concat(chunks).toString("utf8").trim();
}

async function runEmbeddingCommand(
	args: string[],
	kb: ReturnType<typeof createKbService>,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const [action, ...rest] = args;
	if (action === "clear") {
		kb.setEmbedding(null);
		log("Embedding cleared; mode=fts");
		return 0;
	}
	if (action === "set") {
		const parsed = parseEmbeddingSetArgs(rest);
		kb.setEmbedding(parsed);
		log(
			`Embedding set: ${parsed.provider}/${parsed.model}\n  baseUrl=${parsed.baseUrl}${parsed.apiKeyRef ? `\n  apiKey=${parsed.apiKeyRef}` : parsed.apiKeyEnv ? `\n  apiKeyEnv=${parsed.apiKeyEnv}` : ""}\nRun \`${APP_NAME} kb reindex\` to backfill vectors.`,
		);
		return 0;
	}
	if (action === "local") {
		const { force, model } = parseEmbeddingLocalArgs(rest);
		const result = await kb.ensureLocalEmbedding({ force, model });
		if (result.status === "enabled") {
			log(
				`Local embedding enabled: ${result.config?.provider}/${result.config?.model}\n  ${result.config?.baseUrl}\nRun \`${APP_NAME} kb reindex\` to backfill vectors.`,
			);
			return 0;
		}
		if (result.status === "already") {
			log(`Embedding already configured: ${result.config?.provider}/${result.config?.model}`);
			return 0;
		}
		error(`Local embedding ${result.status}: ${result.reason ?? "unknown"}`);
		return 1;
	}
	error(`Usage: ${APP_NAME} kb embedding set|local|clear …\n${HELP_HINT}`);
	return 1;
}

function parseEmbeddingLocalArgs(args: string[]): { force: boolean; model?: string } {
	let force = false;
	let model: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--force") {
			force = true;
			continue;
		}
		if (arg === "--model") {
			model = args[++i];
			if (!model) throw new Error("Missing value for --model");
			continue;
		}
		throw new Error(`Unknown option: ${arg}`);
	}
	return { force, model };
}

function formatIngest(
	label: string,
	r: { scanned: number; upserted: number; skipped: number; removed: number; embedded?: number },
): string {
	const emb = r.embedded !== undefined ? ` embedded=${r.embedded}` : "";
	return `${label}: scanned=${r.scanned} upserted=${r.upserted} skipped=${r.skipped} removed=${r.removed}${emb}`;
}

function parseAddArgs(args: string[]): { path?: string; id?: string } {
	let path: string | undefined;
	let id: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--id") {
			id = args[++i];
			continue;
		}
		if (arg.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		}
		if (!path) path = arg;
		else throw new Error(`Unexpected argument: ${arg}`);
	}
	return { path, id };
}

function parseEmbeddingSetArgs(args: string[]): KbEmbeddingConfig {
	let model: string | undefined;
	let baseUrl: string | undefined;
	let apiKeyEnv: string | undefined;
	let apiKeyRef: string | undefined;
	let provider = "openai-compatible";
	let dimensions: number | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const next = () => {
			const v = args[++i];
			if (!v) throw new Error(`Missing value for ${arg}`);
			return v;
		};
		switch (arg) {
			case "--model":
				model = next();
				break;
			case "--base-url":
				baseUrl = next();
				break;
			case "--api-key-env":
				apiKeyEnv = next();
				break;
			case "--api-key":
				apiKeyRef = next();
				break;
			case "--provider":
				provider = next();
				break;
			case "--dimensions":
				dimensions = Number(next());
				if (!Number.isFinite(dimensions) || dimensions <= 0) throw new Error("Invalid --dimensions");
				break;
			default:
				throw new Error(`Unknown option: ${arg}`);
		}
	}
	if (!model || !baseUrl) {
		throw new Error("embedding set requires --model and --base-url");
	}
	return { provider, model, baseUrl, apiKeyEnv, apiKeyRef, dimensions };
}
