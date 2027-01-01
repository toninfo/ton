/**
 * 从本机已登录微信导出到 <归档根>/wechat。
 * 顺序：发现 db_storage → 整族拷贝 → 只对副本 SQLCipher 读取 → 写 Markdown。
 * 不打开微信正在写的库，也不碰 /home/doc/wechat。
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	chownSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { getKbDir } from "../paths.ts";
import {
	type AttachIndex,
	addPeerHashNames,
	buildAttachIndexCached,
	extractMediaMd5,
	resolveImageKeys,
	saveImage,
	saveNamedFile,
	saveVideo,
	saveVoice,
	sweepAttachImages,
	xmlTitle,
} from "../wechat/media.ts";
import { loadWechatSelfIds } from "../wechat/self-ids.ts";
import { type ArchiveLayout, ensureArchiveLayout, isSpcWechatPath } from "./layout.ts";
import { atomicRefreshFamily, listMessageDbNames } from "./snapshot.ts";
import { loadWechatBlacklist, type WechatBlacklist } from "./wechat-blacklist.ts";

const KEY_RE = /x'([0-9a-fA-F]{64})([0-9a-fA-F]{32})'/g;
const MSG_TABLE_RE = /^Msg_[0-9a-fA-F_]+$/;

interface WechatConfigFile {
	selfIds: string[];
	/** Windows helper 可执行文件（ton-wechat-helper）；配置后 keyscan/dump 都走它。 */
	helper?: string;
	/** 密钥缓存文件；默认 agentDir/kb/wechat-keys.json */
	keyCacheFile?: string;
}

/** agentDir/kb/wechat.json：{ selfIds, helper, keyScan: { command, cacheFile } }。 */
function loadWechatConfigFile(agentDir: string): WechatConfigFile {
	try {
		const raw = JSON.parse(readFileSync(join(agentDir, "kb", "wechat.json"), "utf8")) as unknown;
		if (!raw || typeof raw !== "object") return { selfIds: [] };
		const record = raw as Record<string, unknown>;
		const selfIds = Array.isArray(record.selfIds)
			? record.selfIds.filter((value): value is string => typeof value === "string")
			: [];
		const keyScan =
			record.keyScan && typeof record.keyScan === "object" ? (record.keyScan as Record<string, unknown>) : {};
		const helper =
			typeof record.helper === "string" && record.helper.trim()
				? record.helper.trim()
				: typeof keyScan.command === "string" && keyScan.command.trim()
					? keyScan.command.trim()
					: undefined;
		const keyCacheFile =
			typeof keyScan.cacheFile === "string" && keyScan.cacheFile.trim() ? keyScan.cacheFile.trim() : undefined;
		return { selfIds, helper, keyCacheFile };
	} catch {
		// 未配置时按「无法判断自己」处理
	}
	return { selfIds: [] };
}

interface HelperRun {
	ok: boolean;
	stdout: string;
	stderr: string;
}

/** helper 输出可能很大（全量历史），上限放到 256MB。 */
function runHelper(command: string, args: string[]): HelperRun {
	const run = spawnSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
	if (run.error) return { ok: false, stdout: "", stderr: run.error.message };
	return { ok: run.status === 0, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

function readKeyCache(file: string, maxAgeMs?: number): KeyHit[] | undefined {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as { at?: unknown; keys?: unknown };
		if (typeof raw.at !== "number" || !Array.isArray(raw.keys)) return undefined;
		if (maxAgeMs !== undefined && Date.now() - raw.at > maxAgeMs) return undefined;
		return raw.keys.filter((item): item is KeyHit => {
			if (!item || typeof item !== "object") return false;
			const record = item as Record<string, unknown>;
			return typeof record.encKey === "string" && typeof record.salt === "string";
		});
	} catch {
		return undefined;
	}
}

function writeKeyCache(file: string, keys: KeyHit[]): void {
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${JSON.stringify({ at: Date.now(), keys }, null, 2)}\n`, "utf8");
	} catch {
		// 缓存失败不影响采集
	}
}

function helperKeyscan(helper: string, messageDir: string): KeyHit[] {
	const run = runHelper(helper, ["keyscan", "--db-dir", messageDir, "--json"]);
	if (!run.ok) return [];
	try {
		const parsed = JSON.parse(run.stdout) as { keys?: unknown };
		if (!Array.isArray(parsed.keys)) return [];
		return parsed.keys.flatMap((item) => {
			if (!item || typeof item !== "object") return [];
			const record = item as Record<string, unknown>;
			if (typeof record.encKey !== "string" || typeof record.salt !== "string") return [];
			return [{ encKey: record.encKey, salt: record.salt }];
		});
	} catch {
		return [];
	}
}

/** root 下执行（sudo ton kb archive keyscan）时，把缓存文件还给调用者。 */
function handoffToSudoUser(file: string): void {
	if (process.getuid?.() !== 0) return;
	const uid = Number(process.env.SUDO_UID);
	const gid = Number(process.env.SUDO_GID);
	if (!Number.isFinite(uid) || !Number.isFinite(gid)) return;
	try {
		chownSync(file, uid, gid);
		chmodSync(file, 0o600);
	} catch {
		// ignore
	}
}

/** `ton kb archive keyscan`：用 /proc 扫一次并写缓存（通常需要 sudo）。 */
export function scanAndCacheWechatKeys(agentDir: string): { keys: number; file: string } {
	const file = join(agentDir, "kb", "wechat-keys.json");
	const hits = findWechatPids().flatMap(scanPidKeys);
	if (hits.length > 0) {
		writeKeyCache(file, hits);
		handoffToSudoUser(file);
	}
	return { keys: hits.length, file };
}

/** 密钥：helper（Windows）→ 缓存 → /proc 扫描；扫描失败时退回旧缓存。 */
function scanWechatKeys(agentDir: string, messageDir: string, config: WechatConfigFile): KeyHit[] {
	const cacheFile = config.keyCacheFile ?? join(agentDir, "kb", "wechat-keys.json");
	const fresh = readKeyCache(cacheFile, 10 * 60_000);
	if (fresh && fresh.length > 0) return fresh;
	const hits = config.helper ? helperKeyscan(config.helper, messageDir) : findWechatPids().flatMap(scanPidKeys);
	if (hits.length > 0) writeKeyCache(cacheFile, hits);
	if (hits.length > 0) return hits;
	return readKeyCache(cacheFile) ?? [];
}

export interface WechatSyncResult {
	archiveRoot: string;
	wechatDir: string;
	liveDbDir?: string;
	shards: string[];
	written: number;
	keys: number;
	note: string;
	/** 本次新写入消息里最新的源时间（ISO）；没有新消息时缺省 */
	newestWrittenAt?: string;
}

interface KeyHit {
	encKey: string;
	salt: string;
}

function findLiveDbDir(): string | undefined {
	const home = homedir();
	const bases = [join(home, "文档", "xwechat_files"), join(home, "Documents", "xwechat_files")];
	for (const base of bases) {
		if (!existsSync(base)) continue;
		for (const child of readdirSync(base)) {
			const db = join(base, child, "db_storage");
			if (isSpcWechatPath(db)) continue;
			if (existsSync(join(db, "message"))) return db;
		}
	}
	return undefined;
}

function findWechatPids(): number[] {
	const proc = "/proc";
	if (!existsSync(proc)) return [];
	const pids: number[] = [];
	for (const name of readdirSync(proc)) {
		if (!/^\d+$/.test(name)) continue;
		let cmd = "";
		try {
			cmd = readFileSync(join(proc, name, "cmdline"))
				.toString("utf8")
				.replaceAll("\u0000", " ");
		} catch {
			continue;
		}
		if (!cmd.includes("/wechat") && !cmd.trim().endsWith("wechat")) continue;
		if (/crashpad|wxocr|wxplayer|wxutility|WeChatAppEx/.test(cmd)) continue;
		pids.push(Number(name));
	}
	return pids;
}

function scanPidKeys(pid: number): KeyHit[] {
	const mapsPath = `/proc/${pid}/maps`;
	const memPath = `/proc/${pid}/mem`;
	if (!existsSync(mapsPath)) return [];
	let maps = "";
	try {
		maps = readFileSync(mapsPath, "utf8");
	} catch {
		return [];
	}
	let fd: number;
	try {
		fd = openSync(memPath, "r");
	} catch {
		return [];
	}
	const found: KeyHit[] = [];
	const seen = new Set<string>();
	let regions = 0;
	try {
		for (const line of maps.split("\n")) {
			regions += 1;
			if (regions > 4000) break;
			const parts = line.split(/\s+/);
			if (parts.length < 2 || !parts[1]?.includes("r")) continue;
			const path = parts.length >= 6 ? parts[parts.length - 1]! : "";
			if (path.endsWith(".so") || path.includes("locale")) continue;
			const range = parts[0]?.split("-");
			if (!range || range.length !== 2) continue;
			const start = Number.parseInt(range[0]!, 16);
			const end = Number.parseInt(range[1]!, 16);
			const size = end - start;
			if (!Number.isFinite(size) || size <= 0 || size > 64 * 1024 * 1024) continue;
			const buffer = Buffer.allocUnsafe(size);
			let total = 0;
			try {
				while (total < size) {
					const read = readSync(fd, buffer, total, size - total, start + total);
					if (read <= 0) break;
					total += read;
				}
			} catch {
				continue;
			}
			if (total === 0) continue;
			const text = buffer.subarray(0, total).toString("latin1");
			KEY_RE.lastIndex = 0;
			for (const match of text.matchAll(KEY_RE)) {
				const encKey = match[1]!.toLowerCase();
				const salt = match[2]!.toLowerCase();
				const token = encKey + salt;
				if (seen.has(token)) continue;
				seen.add(token);
				found.push({ encKey, salt });
			}
		}
	} finally {
		closeSync(fd);
	}
	return found;
}

function sqlcipher(db: string, encKey: string, sql: string): { ok: boolean; stdout: string; stderr: string } {
	if (!/^[0-9a-f]{64}$/.test(encKey)) return { ok: false, stdout: "", stderr: "密钥格式无效" };
	const script = [
		`PRAGMA key = "x'${encKey}'";`,
		"PRAGMA cipher_page_size = 4096;",
		"PRAGMA kdf_iter = 256000;",
		"PRAGMA cipher_hmac_algorithm = HMAC_SHA512;",
		"PRAGMA cipher_kdf_algorithm = PBKDF2_HMAC_SHA512;",
		"PRAGMA query_only = ON;",
		".headers off",
		".mode list",
		".separator |",
		sql,
	].join("\n");
	const run = spawnSync("sqlcipher", [db], {
		input: script,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (run.error) return { ok: false, stdout: "", stderr: run.error.message };
	return { ok: run.status === 0, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

/** 一个 sqlcipher 进程跑多条 SELECT；用 @@table:xxx 标记行分隔各表结果。 */
function sqlcipherScript(
	db: string,
	encKey: string,
	body: string,
	maxBuffer = 256 * 1024 * 1024,
): { ok: boolean; stdout: string; stderr: string } {
	if (!/^[0-9a-f]{64}$/.test(encKey)) return { ok: false, stdout: "", stderr: "密钥格式无效" };
	const script = [
		`PRAGMA key = "x'${encKey}'";`,
		"PRAGMA cipher_page_size = 4096;",
		"PRAGMA kdf_iter = 256000;",
		"PRAGMA cipher_hmac_algorithm = HMAC_SHA512;",
		"PRAGMA cipher_kdf_algorithm = PBKDF2_HMAC_SHA512;",
		"PRAGMA query_only = ON;",
		".headers off",
		".mode list",
		".separator |",
		body,
	].join("\n");
	const run = spawnSync("sqlcipher", [db], { input: script, encoding: "utf8", maxBuffer });
	if (run.error) return { ok: false, stdout: "", stderr: run.error.message };
	return { ok: run.status === 0, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

function keyForDb(dbPath: string, hits: KeyHit[]): string | undefined {
	const salt = readFileSync(dbPath).subarray(0, 16).toString("hex");
	return hits.find((hit) => hit.salt === salt)?.encKey;
}

function decodeContent(hex: string, compressed: boolean): string {
	if (!hex) return "";
	const raw = Buffer.from(hex, "hex");
	if (compressed && raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd) {
		// 逐条 spawn zstd 会是几万次进程创建；优先用 Node 内置实现。
		try {
			return zstdDecompressSync(raw).toString("utf8");
		} catch {
			const zstd = spawnSync("zstd", ["-d", "-c"], { input: raw, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 });
			if (zstd.status === 0 && zstd.stdout) return zstd.stdout.toString("utf8");
		}
	}
	return raw.toString("utf8");
}

/** 目录名里的 peer 标记；spc 兼容布局用 .peer_id 反查。 */
function peerIdOf(dir: string): string | undefined {
	const file = join(dir, ".peer_id");
	if (!existsSync(file)) return undefined;
	try {
		return readFileSync(file, "utf8").trim();
	} catch {
		return undefined;
	}
}

function sanitizeName(value: string): string {
	const safe = value.replace(/[^\w一-鿿@.-]+/g, "_").replace(/^_+|_+$/g, "");
	return safe.slice(0, 60) || "unknown";
}

const sessionCache = new Map<string, Map<string, string>>();

/** 一次扫描建立 peer/旧目录名 → 目录 的缓存；否则每个 talker 都全量 readdir。 */
function sessionCacheFor(wechatDir: string): Map<string, string> {
	const cached = sessionCache.get(wechatDir);
	if (cached) return cached;
	const cache = new Map<string, string>();
	for (const kind of ["dm", "group"]) {
		const kindDir = join(wechatDir, kind);
		if (!existsSync(kindDir)) continue;
		let entries: string[] = [];
		try {
			entries = readdirSync(kindDir);
		} catch {
			continue;
		}
		for (const name of entries) {
			const dir = join(kindDir, name);
			const peer = peerIdOf(dir);
			if (peer) cache.set(peer, dir);
			else cache.set(name, dir);
		}
	}
	sessionCache.set(wechatDir, cache);
	return cache;
}

/** 复用已有会话目录：.peer_id 精确匹配，其次兼容 ton 旧命名；都没有则新建并写 .peer_id。 */
export function resolveWechatSessionDir(wechatDir: string, talker: string): string {
	const cache = sessionCacheFor(wechatDir);
	const hit = cache.get(talker);
	if (hit && existsSync(hit)) return hit;
	const group = talker.endsWith("@chatroom");
	const kindDir = join(wechatDir, group ? "group" : "dm");
	mkdirSync(kindDir, { recursive: true });
	const legacy = sanitizeName(talker);
	const legacyDir = join(kindDir, legacy);
	if (existsSync(legacyDir)) {
		cache.set(talker, legacyDir);
		return legacyDir;
	}
	const display = talker.endsWith("@chatroom") ? `群_${sanitizeName(talker)}` : sanitizeName(talker);
	const dir = join(kindDir, `${display}__${sanitizeName(talker)}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, ".peer_id"), talker, "utf8");
	cache.set(talker, dir);
	return dir;
}

function dayFile(dir: string, ts: number): string {
	const day = new Date(ts * 1000);
	return join(
		dir,
		`${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}.md`,
	);
}

/** 已归档的消息直接跳过：避免每轮重复解密/复制媒体。日文件内容按 sync 轮缓存。 */
function alreadyArchived(dir: string, ts: number, id: string, cache: Map<string, string>): boolean {
	const file = dayFile(dir, ts);
	let content = cache.get(file);
	if (content === undefined) {
		try {
			content = existsSync(file) ? readFileSync(file, "utf8") : "";
		} catch {
			content = "";
		}
		cache.set(file, content);
	}
	return content.includes(`<!-- ${id} -->`);
}

/** 同一轮只读写每个日文件一次；每处理完一个分片 flush，崩溃时水位未推进可重放。 */
interface DayBuffer {
	existing: string;
	added: string[];
	addedLines: Set<string>;
	markers: Set<string>;
	existingMarkers: Set<string>;
	existingLines: Set<string>;
	/** spc 旧行只补幂等标记：原行 → 替换后的行 */
	inline: Array<{ from: string; to: string }>;
}

/** 同一轮每个日文件只读一次；追加放数组，分片结束一次性写。 */
const dayBuffers = new Map<string, DayBuffer>();

function dayBufferFor(file: string): DayBuffer {
	const hit = dayBuffers.get(file);
	if (hit) return hit;
	const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
	const existingMarkers = new Set<string>();
	for (const match of existing.matchAll(/<!-- (.+?) -->/g)) existingMarkers.add(match[1] ?? "");
	const buffer: DayBuffer = {
		existing,
		added: [],
		addedLines: new Set(),
		markers: new Set(),
		existingMarkers,
		existingLines: new Set(existing.split("\n")),
		inline: [],
	};
	dayBuffers.set(file, buffer);
	return buffer;
}

function appendDay(dir: string, ts: number, line: string, id: string, seen: Set<string>): boolean {
	if (seen.has(id)) return false;
	seen.add(id);
	mkdirSync(dir, { recursive: true });
	const file = dayFile(dir, ts);
	const buffer = dayBufferFor(file);
	if (buffer.markers.has(id) || buffer.existingMarkers.has(id)) return false;
	buffer.markers.add(id);
	if (buffer.addedLines.has(line)) return false;
	// 兼容 spc 旧归档（无 id 标记）：同一行已在就别重复写，只补幂等标记。
	if (buffer.existingLines.has(line)) {
		buffer.inline.push({ from: line, to: `${line} <!-- ${id} -->` });
		return false;
	}
	buffer.added.push(`${line}\n<!-- ${id} -->\n`);
	buffer.addedLines.add(line);
	return true;
}

function flushDayBuffers(): void {
	for (const [file, buffer] of dayBuffers) {
		let content = buffer.existing;
		for (const { from, to } of buffer.inline) content = content.replace(from, to);
		content += buffer.added.join("");
		try {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, content, "utf8");
		} catch {
			// 写失败留给下一轮重试
		}
	}
	dayBuffers.clear();
}

interface SenderInfo {
	me: boolean;
	name: string;
}

function senderOf(rowid: number, rowidNames: Map<number, string>, selfIds: readonly string[]): SenderInfo {
	const name = rowidNames.get(rowid) ?? "";
	if (!name) return { me: selfIds.length === 0, name: name || "我" };
	return { me: selfIds.includes(name), name };
}

interface PendingMedia {
	id: string;
	/** 相对 wechatDir 的会话目录 */
	session: string;
	talkerHash: string;
	kind: "video" | "voice" | "file";
	md5: string;
	title?: string;
	/** 落名用的 YYYYMMDD_HHMMSS */
	stamp: string;
	clock: string;
	ts: number;
	/** 已失败的补档次数；达到上限后永久放弃。 */
	attempts?: number;
}

interface MediaContext {
	wechatRoot: string;
	index: AttachIndex;
	keys: ReturnType<typeof resolveImageKeys>;
	/** 已永久放弃的媒体 id，防止 shard 重导出时重新排队。 */
	abandoned: Set<string>;
}

const MEDIA_TYPES = "1,3,34,43,47,49,50,10000";
/** 只导文本、不复制媒体（媒体可后续单独补）。 */
const SKIP_MEDIA = process.env.TON_WECHAT_SKIP_MEDIA === "1";

function stampOf(when: Date): string {
	return `${when.getFullYear()}${String(when.getMonth() + 1).padStart(2, "0")}${String(when.getDate()).padStart(2, "0")}_${String(when.getHours()).padStart(2, "0")}${String(when.getMinutes()).padStart(2, "0")}${String(when.getSeconds()).padStart(2, "0")}`;
}

function queuePending(pending: PendingMedia[], media: MediaContext, entry: PendingMedia): void {
	if (media.abandoned.has(entry.id)) return;
	if (pending.length >= 5000 || pending.some((item) => item.id === entry.id)) return;
	pending.push({ ...entry, attempts: 0 });
}

function exportedStampPath(wechatDir: string, dbName: string): string {
	return join(wechatDir, ".state", "exported", `${dbName}.stamp`);
}

function isShardExported(wechatDir: string, shardPath: string): boolean {
	const stampFile = `${shardPath}.source`;
	try {
		const expected = readFileSync(stampFile, "utf8").trim();
		const saved = readFileSync(exportedStampPath(wechatDir, basename(shardPath)), "utf8").trim();
		return expected.length > 0 && expected === saved;
	} catch {
		return false;
	}
}

function markShardExported(wechatDir: string, shardPath: string): void {
	try {
		const expected = readFileSync(`${shardPath}.source`, "utf8").trim();
		const file = exportedStampPath(wechatDir, basename(shardPath));
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, expected, "utf8");
	} catch {
		// 标记失败只会导致下次多扫一遍
	}
}

interface TableWatermark {
	ts: number;
	localId: number;
}

type Watermarks = Record<string, TableWatermark>;

function watermarkPath(wechatDir: string): string {
	return join(wechatDir, ".state", "watermark.json");
}

function loadWatermarks(wechatDir: string): Watermarks {
	try {
		const raw = JSON.parse(readFileSync(watermarkPath(wechatDir), "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const out: Watermarks = {};
		for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const record = value as Record<string, unknown>;
			if (typeof record.ts === "number" && typeof record.localId === "number") {
				out[key] = { ts: record.ts, localId: record.localId };
			}
		}
		return out;
	} catch {
		return {};
	}
}

function saveWatermarks(wechatDir: string, watermarks: Watermarks): void {
	try {
		const file = watermarkPath(wechatDir);
		mkdirSync(dirname(file), { recursive: true });
		// 分片并行时各进程只更新自己的表：读-合并-写，避免互相覆盖。
		const merged = loadWatermarks(wechatDir);
		for (const [key, value] of Object.entries(watermarks)) {
			const prev = merged[key];
			if (!prev || value.ts > prev.ts || (value.ts === prev.ts && value.localId > prev.localId)) {
				merged[key] = value;
			}
		}
		const tmp = `${file}.tmp-${process.pid}`;
		writeFileSync(tmp, `${JSON.stringify(merged)}\n`, "utf8");
		renameSync(tmp, file);
	} catch {
		// 水位写失败只会导致下次多扫
	}
}

interface RawRow {
	table: string;
	localId: string;
	type: number;
	ts: number;
	senderId: number;
	contentHex: string;
	contentType: number;
	sourceHex: string;
	sourceType: number;
	packedHex: string;
}

interface NameRow {
	rowid: number;
	name: string;
}

function loadNameRows(db: string, encKey: string, helper?: string): NameRow[] {
	if (helper) {
		const run = runHelper(helper, ["names", "--db", db, "--key", encKey]);
		if (!run.ok) return [];
		try {
			const parsed = JSON.parse(run.stdout) as { names?: unknown };
			if (!Array.isArray(parsed.names)) return [];
			return parsed.names.flatMap((item) => {
				if (!Array.isArray(item) || item.length < 2) return [];
				const rowid = Number(item[0]);
				const name = typeof item[1] === "string" ? item[1] : "";
				return Number.isFinite(rowid) && name ? [{ rowid, name }] : [];
			});
		} catch {
			return [];
		}
	}
	const out = sqlcipher(db, encKey, "SELECT rowid, quote(user_name) FROM Name2Id;");
	if (!out.ok) return [];
	const rows: NameRow[] = [];
	for (const line of out.stdout.split("\n")) {
		const [rowid, ...rest] = line.split("|");
		if (rowid === undefined || rest.length === 0) continue;
		const name = rest.join("|").trim().replace(/^'|'$/g, "");
		const id = Number(rowid);
		if (name && Number.isFinite(id)) rows.push({ rowid: id, name });
	}
	return rows;
}

function parseSqlRow(table: string, line: string): RawRow | undefined {
	const parts = line.split("|");
	if (parts.length < 9) return undefined;
	return {
		table,
		localId: parts[0]!.trim(),
		type: Number(parts[1]),
		ts: Number(parts[2]),
		senderId: Number(parts[3] ?? 0),
		contentHex: parts[4] ?? "",
		contentType: Number(parts[5] ?? 0),
		sourceHex: parts[6] ?? "",
		sourceType: Number(parts[7] ?? 0),
		packedHex: parts[8] ?? "",
	};
}

function parseHelperRow(line: string): RawRow | undefined {
	try {
		const row = JSON.parse(line) as Record<string, unknown>;
		if (!row || typeof row !== "object") return undefined;
		const table = typeof row.table === "string" ? row.table : "";
		if (!MSG_TABLE_RE.test(table)) return undefined;
		return {
			table,
			localId: String(row.local_id ?? ""),
			type: Number(row.local_type ?? 0),
			ts: Number(row.create_time ?? 0),
			senderId: Number(row.real_sender_id ?? 0),
			contentHex: typeof row.content_hex === "string" ? row.content_hex : "",
			contentType: Number(row.content_type ?? 0),
			sourceHex: typeof row.source_hex === "string" ? row.source_hex : "",
			sourceType: Number(row.source_type ?? 0),
			packedHex: typeof row.packed_hex === "string" ? row.packed_hex : "",
		};
	} catch {
		return undefined;
	}
}

/** helper 一次 dump 全部 Msg_ 表；否则按表跑 sqlcipher。 */
function loadRowsByTable(
	db: string,
	encKey: string,
	dbName: string,
	watermarks: Watermarks,
	helper?: string,
): Map<string, RawRow[]> {
	const grouped = new Map<string, RawRow[]>();
	const push = (row: RawRow | undefined) => {
		if (!row || !Number.isFinite(row.ts)) return;
		const list = grouped.get(row.table) ?? [];
		list.push(row);
		grouped.set(row.table, list);
	};
	if (helper) {
		const run = runHelper(helper, ["dump", "--db", db, "--key", encKey, "--limit", "20000"]);
		if (!run.ok) return grouped;
		for (const line of run.stdout.split("\n")) push(parseHelperRow(line));
		return grouped;
	}
	const tables = sqlcipher(db, encKey, "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%';");
	if (!tables.ok) return grouped;
	const names = tables.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => MSG_TABLE_RE.test(line));
	const selectFor = (table: string) => {
		const wm = watermarks[`${dbName}:${table}`];
		const since = wm ? ` AND (create_time > ${wm.ts} OR (create_time = ${wm.ts} AND local_id > ${wm.localId}))` : "";
		return `SELECT local_id, local_type, create_time, real_sender_id, hex(message_content), IFNULL(WCDB_CT_message_content,0), hex(source), IFNULL(WCDB_CT_source,0), hex(packed_info_data) FROM ${table} WHERE (local_type IN (${MEDIA_TYPES}) OR (local_type & 4294967295) IN (${MEDIA_TYPES}))${since} ORDER BY create_time ASC, local_id ASC LIMIT 20000;`;
	};
	const advance = (table: string, row: RawRow) => {
		const key = `${dbName}:${table}`;
		const prev = watermarks[key];
		const ts = Number.isFinite(row.ts) ? row.ts : 0;
		const localId = Number(row.localId);
		if (!Number.isFinite(localId)) return;
		if (!prev || ts > prev.ts || (ts === prev.ts && localId > prev.localId)) {
			watermarks[key] = { ts, localId };
		}
	};
	// 一个进程跑完所有表；表多时比逐表 spawn 快一个数量级。
	const script = names.map((table) => `SELECT '@@table:${table}';\n${selectFor(table)}`).join("\n");
	const batch = sqlcipherScript(db, encKey, script);
	if (batch.ok) {
		let current = "";
		for (const line of batch.stdout.split("\n")) {
			if (line.startsWith("@@table:")) {
				current = line.slice("@@table:".length).trim();
				continue;
			}
			if (current) {
				const row = parseSqlRow(current, line);
				push(row);
				if (row) advance(current, row);
			}
		}
		return grouped;
	}
	// 输出超过 maxBuffer 时退回逐表查询。
	for (const table of names) {
		const rows = sqlcipher(db, encKey, selectFor(table));
		if (!rows.ok) continue;
		for (const line of rows.stdout.split("\n")) {
			const row = parseSqlRow(table, line);
			push(row);
			if (row) advance(table, row);
		}
	}
	return grouped;
}

/** Display names from contact.db (Linux sqlcipher path); empty on the Windows helper. */
function loadContactNames(db: string | undefined, hits: KeyHit[], helper?: string): Map<string, string> {
	const out = new Map<string, string>();
	if (!db || helper) return out;
	const key = keyForDb(db, hits);
	if (!key) return out;
	const result = sqlcipher(db, key, "SELECT username, quote(remark), quote(nick_name), quote(alias) FROM contact;");
	if (!result.ok) return out;
	const unquote = (value: string | undefined): string =>
		(value ?? "").trim().replace(/^'|'$/g, "").replace(/''/g, "'").trim();
	for (const line of result.stdout.split("\n")) {
		const [usernameRaw, remark, nick, alias] = line.split("|");
		const username = unquote(usernameRaw);
		if (!username) continue;
		const display = [unquote(remark), unquote(nick), unquote(alias)].find(Boolean) || username;
		out.set(username, display);
	}
	return out;
}

/** Persist the username → display map for the judge and the assistant (contact.db is SQLCipher). */
function writeContactNames(agentDir: string, names: Map<string, string>): void {
	if (names.size === 0) return;
	try {
		const path = join(getKbDir(agentDir), "wechat-names.json");
		const tmp = `${path}.tmp-${process.pid}`;
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(tmp, `${JSON.stringify({ at: Date.now(), names: Object.fromEntries(names) })}\n`, {
			mode: 0o600,
		});
		renameSync(tmp, path);
	} catch {
		// Cache failure must not block archiving.
	}
}

function exportShard(
	db: string,
	encKey: string,
	wechatDir: string,
	names: Map<string, string>,
	seen: Set<string>,
	selfIds: readonly string[],
	media: MediaContext,
	pending: PendingMedia[],
	archived: Map<string, string>,
	daily: { stats: DailyStats; touched: Set<string> },
	watermarks: Watermarks,
	helper: string | undefined,
	blacklist: WechatBlacklist,
	contactNames: Map<string, string>,
): { written: number; newestWrittenMs: number } {
	const rowidNames = new Map<number, string>();
	for (const row of loadNameRows(db, encKey, helper)) {
		rowidNames.set(row.rowid, row.name);
		// Msg_<md5(username)>，目录名用 username
		names.set(createHash("md5").update(row.name).digest("hex"), row.name);
	}
	const rowsByTable = loadRowsByTable(db, encKey, basenameSafe(db), watermarks, helper);
	let written = 0;
	let newestWrittenMs = 0;
	for (const [table, rows] of rowsByTable) {
		const hash = table.slice(4);
		const talker = names.get(hash) ?? hash;
		const displayName = contactNames.get(talker) ?? "";
		if (blacklist.match([talker, displayName], talker)) continue;
		const sessionDir = resolveWechatSessionDir(wechatDir, talker);
		const textDir = join(sessionDir, "text");
		for (const row of rows) {
			const localId = row.localId;
			const type = row.type & 0xffffffff;
			const ts = row.ts;
			const sender = senderOf(row.senderId, rowidNames, selfIds);
			let body = decodeContent(row.contentHex, row.contentType !== 0);
			let senderName = sender.name;
			// 群消息正文常带 "昵称:\n正文"；显示名用昵称并去掉重复前缀。
			const prefix = /^([^\n]{1,80}):\n/.exec(body);
			if (prefix) {
				if (talker.endsWith("@chatroom")) {
					senderName = prefix[1]!.trim() || senderName;
					body = body.slice(prefix[0].length);
				} else if (prefix[1]!.trim() === sender.name) {
					body = body.slice(prefix[0].length);
				}
			}
			const source = decodeContent(row.sourceHex, row.sourceType !== 0);
			const packed = row.packedHex ? Buffer.from(row.packedHex, "hex") : undefined;
			if (!Number.isFinite(ts)) continue;
			const when = new Date(ts * 1000);
			const clock = `${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}:${String(when.getSeconds()).padStart(2, "0")}`;
			const stamp = stampOf(when);
			const id = `${basenameSafe(db)}:${table}:${localId}`;
			if (alreadyArchived(textDir, ts, id, archived)) continue;
			const md5 = extractMediaMd5(packed, body, source);
			const mediaCtx = { sessionDir, when: stamp, talkerHash: hash, md5 };
			let note = "";
			let field: keyof DayCounts = "other";
			switch (type) {
				case 1:
					note = body.replaceAll("\n", " ").trim();
					field = "text";
					break;
				case 3: {
					const saved = SKIP_MEDIA ? undefined : saveImage(mediaCtx, media.index, media.keys);
					note = saved ? `[图片] ${saved}` : "[图片]（本地缓存未就绪）";
					field = "image";
					break;
				}
				case 34: {
					const saved = SKIP_MEDIA ? undefined : saveVoice(mediaCtx, media.index);
					note = saved ? `[语音] ${saved}` : "[语音]（未下载）";
					field = "voice";
					if (!saved && !SKIP_MEDIA)
						queuePending(pending, media, {
							id,
							session: relative(wechatDir, sessionDir),
							talkerHash: hash,
							kind: "voice",
							md5,
							stamp,
							clock,
							ts,
						});
					break;
				}
				case 43: {
					const saved = SKIP_MEDIA ? undefined : saveVideo(mediaCtx, media.index);
					note = saved ? `[视频] ${saved}` : "[视频]（未下载或未匹配）";
					field = "video";
					if (!saved && !SKIP_MEDIA)
						queuePending(pending, media, {
							id,
							session: relative(wechatDir, sessionDir),
							talkerHash: hash,
							kind: "video",
							md5,
							stamp,
							clock,
							ts,
						});
					break;
				}
				case 47:
					note = "[动画表情]";
					break;
				case 49: {
					const title = xmlTitle(body) || xmlTitle(source);
					const isFile = /<type>\s*6\s*<\/type>/i.test(body);
					if (isFile) {
						const saved = SKIP_MEDIA || !title ? undefined : saveNamedFile(sessionDir, stamp, title, media.index);
						note = saved ? `[文件] ${saved}` : title ? `[文件] ${title}（未下载）` : "[文件]";
						field = "file";
						if (!saved && !SKIP_MEDIA)
							queuePending(pending, media, {
								id,
								session: relative(wechatDir, sessionDir),
								talkerHash: hash,
								kind: "file",
								md5,
								title: title || undefined,
								stamp,
								clock,
								ts,
							});
					} else {
						note = title ? `[卡片] ${title}` : "[卡片消息]";
					}
					break;
				}
				case 50:
					note = "[视频通话]";
					break;
				case 10000:
					note = body.replaceAll("\n", " ").trim() || "[系统消息]";
					field = "text";
					break;
				default:
					continue;
			}
			if (!note) continue;
			if (appendDay(textDir, ts, `[${clock}] ${senderName}: ${note}`, id, seen)) {
				written += 1;
				const tsMs = ts * 1000;
				if (Number.isFinite(tsMs) && tsMs > newestWrittenMs) newestWrittenMs = tsMs;
				bumpDaily(daily.stats, ts, talker, field);
				daily.touched.add(dayKey(ts));
			}
		}
	}
	return { written, newestWrittenMs };
}

interface DayCounts {
	text: number;
	image: number;
	file: number;
	video: number;
	voice: number;
	other: number;
}

type DailyStats = Record<string, Record<string, DayCounts>>;

function emptyCounts(): DayCounts {
	return { text: 0, image: 0, file: 0, video: 0, voice: 0, other: 0 };
}

function dailyStatsPath(wechatDir: string): string {
	return join(wechatDir, ".state", "daily-stats.json");
}

function loadDailyStats(wechatDir: string): DailyStats {
	try {
		const raw = JSON.parse(readFileSync(dailyStatsPath(wechatDir), "utf8")) as unknown;
		return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as DailyStats) : {};
	} catch {
		return {};
	}
}

function saveDailyStats(wechatDir: string, stats: DailyStats): void {
	mkdirSync(join(wechatDir, ".state"), { recursive: true });
	writeFileSync(dailyStatsPath(wechatDir), `${JSON.stringify(stats, null, 2)}\n`, "utf8");
}

function dayKey(ts: number): string {
	const day = new Date(ts * 1000);
	return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

function bumpDaily(stats: DailyStats, ts: number, talker: string, field: keyof DayCounts): void {
	const day = dayKey(ts);
	let entry = stats[day];
	if (!entry) {
		entry = {};
		stats[day] = entry;
	}
	let counts = entry[talker];
	if (!counts) {
		counts = emptyCounts();
		entry[talker] = counts;
	}
	counts[field] += 1;
}

/** 重写本次有新消息的日报；计数来自持久化统计，旧日期不会被截断。 */
function writeDailyIndexes(wechatDir: string, stats: DailyStats, touched: Iterable<string>): void {
	const indexDir = join(wechatDir, "index");
	mkdirSync(indexDir, { recursive: true });
	for (const day of new Set(touched)) {
		const perTalker = stats[day];
		if (!perTalker) continue;
		const rows = Object.entries(perTalker)
			.map(([talker, counts]) => ({
				talker,
				counts,
				total: counts.text + counts.image + counts.file + counts.video + counts.voice + counts.other,
			}))
			.sort((a, b) => b.total - a.total)
			.map(
				(row) =>
					`| ${row.talker} | ${row.counts.text} | ${row.counts.image} | ${row.counts.file} | ${row.counts.video} | ${row.counts.voice} | ${row.counts.other} | ${row.total} |`,
			);
		const content = [
			`# 归档日报 ${day}`,
			"",
			"| 会话 | 文字 | 图片 | 文件 | 视频 | 语音 | 其他 | 合计 |",
			"|---|---:|---:|---:|---:|---:|---:|---:|",
			...rows,
			"",
		].join("\n");
		writeFileSync(join(indexDir, `${day}.md`), content, "utf8");
	}
}

const PENDING_LABEL = { video: "视频", voice: "语音", file: "文件" } as const;
/** 连续失败达到该次数后视为永久丢失，不再重试。 */
const PENDING_MAX_ATTEMPTS = 3;

function loadPending(wechatDir: string): PendingMedia[] {
	const path = join(wechatDir, ".state", "pending-media.json");
	if (!existsSync(path)) return [];
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!Array.isArray(raw)) return [];
		const items: PendingMedia[] = [];
		for (const item of raw) {
			if (!item || typeof item !== "object") continue;
			const record = item as Record<string, unknown>;
			if (
				typeof record.id !== "string" ||
				typeof record.session !== "string" ||
				typeof record.talkerHash !== "string" ||
				(record.kind !== "video" && record.kind !== "voice" && record.kind !== "file") ||
				typeof record.md5 !== "string" ||
				typeof record.stamp !== "string" ||
				typeof record.clock !== "string" ||
				typeof record.ts !== "number"
			) {
				continue;
			}
			// 旧文件没有 attempts：这些条目已经被采集器重试过很多轮，当作已失败两次，
			// 再失败一次就永久放弃；新排队的条目从 0 开始。
			const attempts = typeof record.attempts === "number" ? record.attempts : 2;
			if (attempts >= PENDING_MAX_ATTEMPTS) continue;
			items.push({ ...(record as unknown as PendingMedia), attempts });
		}
		return items;
	} catch {
		return [];
	}
}

function savePending(wechatDir: string, pending: PendingMedia[]): void {
	const dir = join(wechatDir, ".state");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "pending-media.json"), `${JSON.stringify(pending.slice(0, 5000), null, 2)}\n`, "utf8");
}

function loadAbandoned(wechatDir: string): Set<string> {
	try {
		const raw = JSON.parse(readFileSync(join(wechatDir, ".state", "abandoned-media.json"), "utf8")) as unknown;
		return new Set(Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : []);
	} catch {
		return new Set();
	}
}

function saveAbandoned(wechatDir: string, abandoned: ReadonlySet<string>): void {
	const dir = join(wechatDir, ".state");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "abandoned-media.json"), `${JSON.stringify([...abandoned].sort(), null, 2)}\n`, "utf8");
}

/** 重试上次没落盘的视频/语音/文件；成功补一行 [补档]，连续失败 3 次后永久放弃。 */
function retryPendingMedia(wechatDir: string, media: MediaContext, pending: PendingMedia[]): PendingMedia[] {
	const remaining: PendingMedia[] = [];
	const seen = new Set<string>();
	for (const entry of pending) {
		const sessionDir = join(wechatDir, entry.session);
		const ctx = { sessionDir, when: entry.stamp, talkerHash: entry.talkerHash, md5: entry.md5 };
		let saved: string | undefined;
		if (entry.kind === "video") saved = saveVideo(ctx, media.index);
		else if (entry.kind === "voice") saved = saveVoice(ctx, media.index);
		else if (entry.title) saved = saveNamedFile(sessionDir, entry.stamp, entry.title, media.index);
		if (!saved) {
			const attempts = (entry.attempts ?? 0) + 1;
			if (attempts < PENDING_MAX_ATTEMPTS) remaining.push({ ...entry, attempts });
			else media.abandoned.add(entry.id);
			continue;
		}
		appendDay(
			join(sessionDir, "text"),
			entry.ts,
			`[${entry.clock}] 系统: [${PENDING_LABEL[entry.kind]}补档] ${saved}`,
			`${entry.id}:retry`,
			seen,
		);
	}
	return remaining;
}

function basenameSafe(file: string): string {
	const slash = file.lastIndexOf("/");
	return slash >= 0 ? file.slice(slash + 1) : file;
}

export async function syncWechatArchive(agentDir: string, rawRoot?: string): Promise<WechatSyncResult> {
	const layout: ArchiveLayout = ensureArchiveLayout(agentDir, rawRoot);
	const wechatDir = layout.slots.wechat;
	const live = findLiveDbDir();
	if (!live) {
		return {
			archiveRoot: layout.root,
			wechatDir,
			shards: [],
			written: 0,
			keys: 0,
			note: "归档根已就绪。本机没有已登录微信的 db_storage，登录微信后再同步。",
		};
	}
	// 账号一致性：记录首次采集的账号目录；变化时暂停，避免把别人的聊天混进归档。
	const accountDir = basename(dirname(live));
	const accountFile = join(wechatDir, ".state", "wechat-account.json");
	let recordedAccount = "";
	try {
		const raw = JSON.parse(readFileSync(accountFile, "utf8")) as { dir?: unknown };
		recordedAccount = typeof raw.dir === "string" ? raw.dir : "";
	} catch {
		recordedAccount = "";
	}
	if (!recordedAccount) {
		mkdirSync(join(wechatDir, ".state"), { recursive: true });
		writeFileSync(
			accountFile,
			`${JSON.stringify({ dir: accountDir, recordedAt: new Date().toISOString() }, null, 2)}\n`,
			"utf8",
		);
	} else if (recordedAccount !== accountDir) {
		return {
			archiveRoot: layout.root,
			wechatDir,
			liveDbDir: live,
			shards: [],
			written: 0,
			keys: 0,
			note: `微信账号已变化（已记录 ${recordedAccount}，当前 ${accountDir}），暂停采集；确认后可删除 ${accountFile}`,
		};
	}
	const messageDir = join(live, "message");
	const snapRoot = join(agentDir, "kb", "wechat-snapshots");
	if (isSpcWechatPath(snapRoot) || isSpcWechatPath(live)) {
		throw new Error("拒绝使用外部归档目录");
	}
	const shardCount = Math.max(1, Math.floor(Number(process.env.TON_WECHAT_SHARD_COUNT ?? "1")) || 1);
	const shardIndex = Math.max(0, Math.floor(Number(process.env.TON_WECHAT_SHARD_INDEX ?? "0")) || 0);
	const names = listMessageDbNames(messageDir).filter((_, index) => index % shardCount === shardIndex);
	const shards: string[] = [];
	for (const name of names) {
		const snapshot = atomicRefreshFamily(join(messageDir, name), join(snapRoot, "message"), name);
		shards.push(snapshot.path);
	}
	const contactLive = join(live, "contact", "contact.db");
	let contactSnap: string | undefined;
	if (existsSync(contactLive)) {
		// 联系人库同样只留副本，当前导出会话名用消息库里的 Name2Id
		contactSnap = atomicRefreshFamily(contactLive, join(snapRoot, "contact"), "contact.db").path;
	}
	const wechatConfig = loadWechatConfigFile(agentDir);
	const blacklist = loadWechatBlacklist(agentDir);
	const hits = scanWechatKeys(agentDir, messageDir, wechatConfig);
	const contactNames = loadContactNames(contactSnap, hits, wechatConfig.helper);
	writeContactNames(agentDir, contactNames);
	const sessionDirFor = (talker: string): string | undefined =>
		blacklist.match([talker, contactNames.get(talker) ?? ""], talker)
			? undefined
			: resolveWechatSessionDir(wechatDir, talker);
	const which = wechatConfig.helper ? undefined : spawnSync("sqlcipher", ["-version"], { encoding: "utf8" });
	if (!wechatConfig.helper && which?.status !== 0 && which?.error) {
		return {
			archiveRoot: layout.root,
			wechatDir,
			liveDbDir: live,
			shards: shards.map((file) => relative(snapRoot, file)),
			written: 0,
			keys: hits.length,
			note: "已拷贝数据库副本，但本机没有 sqlcipher，暂时不能解密。安装 sqlcipher（或配置 kb/wechat.json 的 helper）后再同步。",
		};
	}
	let written = 0;
	let newestWrittenMs = 0;
	const seen = new Set<string>();
	const talkers = new Map<string, string>();
	const selfIds = loadWechatSelfIds(agentDir);
	const media: MediaContext = {
		wechatRoot: dirname(live),
		index: SKIP_MEDIA
			? { images: new Map(), voices: new Map(), videos: new Map(), files: new Map() }
			: buildAttachIndexCached(dirname(live), join(agentDir, "kb", "wechat-attach-index.json")),
		keys: SKIP_MEDIA ? undefined : resolveImageKeys(dirname(live), selfIds),
		abandoned: loadAbandoned(wechatDir),
	};
	const pending = loadPending(wechatDir).filter((entry) => {
		const peer = peerIdOf(join(wechatDir, entry.session));
		return !peer || !blacklist.match([peer, contactNames.get(peer) ?? ""], peer);
	});
	// 一次性媒体补扫：不重新导出消息，只按 attach 索引解密图片。
	if (process.env.TON_WECHAT_SWEEP_ONLY === "1") {
		const hashNames = new Map<string, string>();
		addPeerHashNames(wechatDir, hashNames);
		const swept = sweepAttachImages(media.index, hashNames, media.keys, sessionDirFor);
		const remaining = retryPendingMedia(wechatDir, media, pending);
		flushDayBuffers();
		savePending(wechatDir, remaining);
		saveAbandoned(wechatDir, media.abandoned);
		return {
			archiveRoot: layout.root,
			wechatDir,
			liveDbDir: live,
			shards: shards.map((file) => relative(snapRoot, file)),
			written: 0,
			keys: hits.length,
			note: `媒体补扫 ${swept} 张，${remaining.length} 条待补`,
		};
	}
	// 稳态：所有分库都已完整导出且没有待补媒体时，不重复扫全部表；只补扫晚到的图片。
	if (pending.length === 0 && shards.every((shard) => isShardExported(wechatDir, shard))) {
		const hashNames = new Map<string, string>();
		addPeerHashNames(wechatDir, hashNames);
		const swept = sweepAttachImages(media.index, hashNames, media.keys, sessionDirFor);
		return {
			archiveRoot: layout.root,
			wechatDir,
			liveDbDir: live,
			shards: shards.map((file) => relative(snapRoot, file)),
			written: 0,
			keys: hits.length,
			note: swept > 0 ? `无新消息，补扫图片 ${swept} 张` : "无新消息",
		};
	}
	const archived = new Map<string, string>();
	const daily = { stats: loadDailyStats(wechatDir), touched: new Set<string>() };
	const watermarks = loadWatermarks(wechatDir);
	for (const shard of shards) {
		const key = keyForDb(shard, hits);
		if (!key) continue;
		const shardResult = exportShard(
			shard,
			key,
			wechatDir,
			talkers,
			seen,
			selfIds,
			media,
			pending,
			archived,
			daily,
			watermarks,
			wechatConfig.helper,
			blacklist,
			contactNames,
		);
		written += shardResult.written;
		if (shardResult.newestWrittenMs > newestWrittenMs) newestWrittenMs = shardResult.newestWrittenMs;
		flushDayBuffers();
		saveWatermarks(wechatDir, watermarks);
		markShardExported(wechatDir, shard);
	}
	addPeerHashNames(wechatDir, talkers);
	const swept = sweepAttachImages(media.index, talkers, media.keys, sessionDirFor);
	const remaining = retryPendingMedia(wechatDir, media, pending);
	flushDayBuffers();
	savePending(wechatDir, remaining);
	saveAbandoned(wechatDir, media.abandoned);
	writeDailyIndexes(wechatDir, daily.stats, daily.touched);
	saveDailyStats(wechatDir, daily.stats);
	const mediaNote = swept > 0 ? `，图片补扫 ${swept} 张` : "";
	const pendingNote = remaining.length > 0 ? `，${remaining.length} 条媒体待补` : "";
	const note =
		hits.length === 0
			? "副本已拷好。没扫到微信进程密钥（微信需保持登录，且本进程能读 /proc/<pid>/mem）。"
			: written === 0 && swept === 0
				? `副本和密钥都有，但没有写出新的消息${pendingNote}。`
				: `已写入 ${written} 条到 ${wechatDir}${mediaNote}${pendingNote}`;
	return {
		archiveRoot: layout.root,
		wechatDir,
		liveDbDir: live,
		shards: shards.map((file) => relative(snapRoot, file)),
		written,
		keys: hits.length,
		note,
		newestWrittenAt: written > 0 && newestWrittenMs > 0 ? new Date(newestWrittenMs).toISOString() : undefined,
	};
}

export function describeLiveDb(): string | undefined {
	const live = findLiveDbDir();
	return live ? resolve(live) : undefined;
}
