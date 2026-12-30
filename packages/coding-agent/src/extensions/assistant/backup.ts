/** Encrypted backup and restore of Shui's evolving state (persona, memories, moments, portraits). */

import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { acquireNamedLock } from "./locks.ts";
import { getAssistantDir } from "./paths.ts";

export const SHUI_BACKUP_MARKER = "SHUI_BACKUP_V1";

const BACKUP_FILES = [
	"assistant/core.md",
	"assistant/identity.md",
	"assistant/prefs.md",
	"assistant/lessons.md",
	"assistant/self.json",
	"assistant/settings.json",
	"assistant/models.json",
	"assistant/semantic.json",
	"assistant/shui-memory.json",
	"assistant/shui-memory-archive.json",
	"assistant/experience.json",
	"assistant/experience-archive.json",
	"assistant/shui-notes.json",
	"assistant/shui-notes-archive.json",
	"assistant/episodes.json",
	"assistant/episodes-archive.json",
	"assistant/moment.json",
	"assistant/moment-replies.json",
	"assistant/moment-likes.json",
	"assistant/self-change-checks.json",
	"assistant/self-change-effects.json",
	"assistant/feedback-status.json",
	"assistant/feedback-failed.json",
	"assistant/portrait.json",
	"assistant/portrait-base.png",
	"assistant/portrait.png",
	"assistant/portrait-overview.png",
	"assistant/portrait-off-duty.png",
	"assistant/portrait-loop.mp4",
	"assistant/portrait-moment.png",
];

const BACKUP_DIRS = ["assistant/moment-archive", "assistant/moments", "assistant/profile"];

export interface ShuiBackupResult {
	schema: 1;
	ok: true;
	path: string;
	bytes: number;
	files: number;
	created_at: string;
}

export interface ShuiRestoreResult {
	schema: 1;
	ok: boolean;
	path: string;
	dry_run: boolean;
	files: string[];
	restored: number;
	safety_snapshot?: string;
	check?: { ok: boolean; issues: string[] };
}

export const SHUI_AUTO_BACKUP_KEY = "shui_auto_backup_at";
export const SHUI_AUTO_BACKUP_FAILURE_KEY = "shui_auto_backup_failures";
const DAY_MS = 24 * 60 * 60_000;
const BACKUP_LOCK = "shui-backup";
const BACKUP_LOCK_WAIT_MS = 10_000;

export interface ShuiBackupConfig {
	enabled: boolean;
	dir: string;
	interval_days: number;
	keep: number;
	retry_delays_minutes: number[];
	password_file?: string;
}

export interface LoadedShuiBackupConfig {
	path: string;
	config?: ShuiBackupConfig;
	error?: string;
}

export function backupConfigPath(agentDir: string): string {
	const override = process.env.TON_BACKUP_CONFIG?.trim();
	return override ? resolve(override) : join(dirname(agentDir), "backup.json");
}

function expandHome(input: string): string {
	if (input === "~") return homedir();
	if (input.startsWith("~/") || input.startsWith("~\\")) return join(homedir(), input.slice(2));
	return input;
}

/** Backup policy comes from an untracked local config file, never from the repository. */
export function loadShuiBackupConfig(agentDir: string): LoadedShuiBackupConfig {
	const path = backupConfigPath(agentDir);
	if (!existsSync(path)) return { path };
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return { path, error: error instanceof Error ? error.message : String(error) };
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { path, error: "配置必须是 JSON 对象" };
	const obj = raw as Record<string, unknown>;
	const base = dirname(path);
	if (typeof obj.dir !== "string" || !obj.dir.trim()) return { path, error: "缺少 dir" };
	const intervalDays = obj.interval_days;
	if (typeof intervalDays !== "number" || !Number.isFinite(intervalDays) || intervalDays <= 0) {
		return { path, error: "interval_days 必须是正数" };
	}
	const keep = obj.keep;
	if (typeof keep !== "number" || !Number.isInteger(keep) || keep < 1) {
		return { path, error: "keep 必须是正整数" };
	}
	const retryDelays: number[] = [];
	if (obj.retry_delays_minutes !== undefined) {
		if (!Array.isArray(obj.retry_delays_minutes)) return { path, error: "retry_delays_minutes 必须是数组" };
		for (const value of obj.retry_delays_minutes) {
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
				return { path, error: "retry_delays_minutes 必须是非负数" };
			}
			retryDelays.push(value);
		}
	}
	let passwordFile: string | undefined;
	if (obj.password_file !== undefined) {
		if (typeof obj.password_file !== "string" || !obj.password_file.trim()) {
			return { path, error: "password_file 必须是非空路径" };
		}
		passwordFile = resolve(base, expandHome(obj.password_file.trim()));
	}
	return {
		path,
		config: {
			enabled: obj.enabled === true,
			dir: resolve(base, expandHome(obj.dir.trim())),
			interval_days: intervalDays,
			keep,
			retry_delays_minutes: retryDelays,
			...(passwordFile ? { password_file: passwordFile } : {}),
		},
	};
}

export function readPasswordFile(path: string): string | undefined {
	try {
		const password = readFileSync(path, "utf8").replace(/\r?\n$/, "");
		return password || undefined;
	} catch {
		return undefined;
	}
}

function safeHostname(): string {
	return (
		hostname()
			.replace(/[^A-Za-z0-9._-]+/g, "_")
			.slice(0, 40) || "host"
	);
}

export function autoBackupFileName(now = new Date()): string {
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	return `shui-backup-${safeHostname()}-${stamp}.zip`;
}

export async function withBackupLock<T>(agentDir: string, run: () => T | Promise<T>): Promise<T> {
	const lock = await acquireNamedLock(agentDir, BACKUP_LOCK, { kind: "assistant" }, BACKUP_LOCK_WAIT_MS, 10 * 60_000);
	if (!lock) throw new Error("已有备份或恢复任务正在运行");
	try {
		return await run();
	} finally {
		lock.release();
	}
}

export function rotateShuiBackups(dir: string, keep: number): string[] {
	let files: string[];
	try {
		files = readdirSync(dir).filter((name) => /^shui-backup-.*\.zip$/i.test(name));
	} catch {
		return [];
	}
	const sorted = files
		.map((name) => {
			const path = join(dir, name);
			try {
				return { name, path, mtime: statSync(path).mtimeMs };
			} catch {
				return undefined;
			}
		})
		.filter((entry): entry is { name: string; path: string; mtime: number } => entry !== undefined)
		.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
	const removed: string[] = [];
	for (const entry of sorted.slice(Math.max(1, keep))) {
		try {
			unlinkSync(entry.path);
			removed.push(entry.name);
		} catch {
			// Best effort.
		}
	}
	return removed;
}

function autoBackupFailure(store: { getCursor?: (key: string) => string | undefined }): {
	count: number;
	next_at?: number;
} {
	const raw = store.getCursor?.(SHUI_AUTO_BACKUP_FAILURE_KEY);
	if (!raw) return { count: 0 };
	try {
		const parsed = JSON.parse(raw) as { count?: unknown; next_at?: unknown };
		return {
			count:
				typeof parsed.count === "number" && Number.isFinite(parsed.count)
					? Math.max(0, Math.floor(parsed.count))
					: 0,
			...(typeof parsed.next_at === "number" && Number.isFinite(parsed.next_at) ? { next_at: parsed.next_at } : {}),
		};
	} catch {
		return { count: 0 };
	}
}

export function autoBackupDue(
	store: {
		getCursor?: (key: string) => string | undefined;
		setCursor?: (key: string, value: string, now: Date) => void;
	},
	now: Date,
	intervalDays: number,
): { due: boolean; reason: string } {
	const failure = autoBackupFailure(store);
	if (failure.next_at && failure.next_at > now.getTime()) return { due: false, reason: "backoff" };
	const last = store.getCursor?.(SHUI_AUTO_BACKUP_KEY);
	if (!last) {
		store.setCursor?.(SHUI_AUTO_BACKUP_KEY, now.toISOString(), now);
		return { due: false, reason: "initialized" };
	}
	const at = Date.parse(last);
	if (!Number.isFinite(at)) return { due: true, reason: "invalid timestamp" };
	if (now.getTime() - at >= intervalDays * DAY_MS) return { due: true, reason: "interval" };
	return { due: false, reason: "not due" };
}

export interface ScheduledBackupResult {
	ran: boolean;
	reason?: string;
	result?: ShuiBackupResult;
	error?: string;
}

/** Encrypted scheduled backup driven entirely by local config (disabled when no config exists). */
export async function runScheduledBackup(
	agentDir: string,
	store: {
		getCursor?: (key: string) => string | undefined;
		setCursor?: (key: string, value: string, now: Date) => void;
		deleteCursor?: (key: string) => void;
	},
	now = new Date(),
	options: { config?: ShuiBackupConfig; password?: string } = {},
): Promise<ScheduledBackupResult> {
	const loaded = options.config
		? { path: backupConfigPath(agentDir), config: options.config }
		: loadShuiBackupConfig(agentDir);
	if (loaded.error) return { ran: false, error: `备份配置无效：${loaded.error}` };
	const config = loaded.config;
	if (!config) return { ran: false, reason: "not configured" };
	if (!config.enabled) return { ran: false, reason: "disabled" };
	const due = autoBackupDue(store, now, config.interval_days);
	if (!due.due) return { ran: false, reason: due.reason };
	try {
		const password = options.password ?? (config.password_file ? readPasswordFile(config.password_file) : undefined);
		if (!password) throw new Error("备份配置缺少可用的 password_file 或口令为空");
		const path = join(config.dir, autoBackupFileName(now));
		const result = await withBackupLock(agentDir, () => createShuiBackup(agentDir, path, password, { now }));
		rotateShuiBackups(config.dir, config.keep);
		store.setCursor?.(SHUI_AUTO_BACKUP_KEY, now.toISOString(), now);
		store.deleteCursor?.(SHUI_AUTO_BACKUP_FAILURE_KEY);
		return { ran: true, result };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const failure = autoBackupFailure(store);
		const count = failure.count + 1;
		const delayMinutes = config.retry_delays_minutes[count - 1];
		if (delayMinutes === undefined) {
			store.setCursor?.(SHUI_AUTO_BACKUP_KEY, now.toISOString(), now);
			store.deleteCursor?.(SHUI_AUTO_BACKUP_FAILURE_KEY);
		} else {
			store.setCursor?.(
				SHUI_AUTO_BACKUP_FAILURE_KEY,
				JSON.stringify({ count, next_at: now.getTime() + delayMinutes * 60_000, error: message.slice(0, 300) }),
				now,
			);
		}
		return { ran: false, error: message };
	}
}

/** Basic sanity check after restoring files. */
export function verifyRestoredState(agentDir: string, files: readonly string[]): { ok: boolean; issues: string[] } {
	const issues: string[] = [];
	for (const rel of files) {
		if (!rel.endsWith(".json")) continue;
		try {
			JSON.parse(readFileSync(join(agentDir, rel), "utf8"));
		} catch {
			issues.push(`${rel} 不是有效 JSON`);
		}
	}
	if (files.includes("assistant/self.json")) {
		try {
			const self = JSON.parse(readFileSync(join(agentDir, "assistant/self.json"), "utf8")) as Record<
				string,
				unknown
			>;
			if (typeof self.revision !== "number") issues.push("self.json 缺少 revision");
		} catch {
			// Already reported above.
		}
	}
	if (files.includes("assistant/identity.md")) {
		try {
			if (!readFileSync(join(agentDir, "assistant/identity.md"), "utf8").trim()) {
				issues.push("identity.md 为空");
			}
		} catch {
			issues.push("identity.md 无法读取");
		}
	}
	return { ok: issues.length === 0, issues };
}

export function findSevenZip(): string | undefined {
	const candidates =
		process.platform === "win32"
			? ["7z.exe", "7za.exe", "7zz.exe", "C:\\Program Files\\7-Zip\\7z.exe"]
			: ["7z", "7za", "7zz"];
	for (const candidate of candidates) {
		try {
			const probe = spawnSync(candidate, ["i"], { encoding: "utf8", timeout: 5000, windowsHide: true });
			if (probe.status === 0) return candidate;
		} catch {
			// Try the next candidate.
		}
	}
	return undefined;
}

function requireSevenZip(): string {
	const sevenZip = findSevenZip();
	if (!sevenZip) throw new Error("找不到 7z，请先安装 7-Zip");
	return sevenZip;
}

function isAllowedBackupPath(relPath: string): boolean {
	const clean = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
	if (clean === "MANIFEST.txt") return true;
	if (clean === "assistant") return true;
	if (BACKUP_FILES.includes(clean)) return true;
	return BACKUP_DIRS.some((dir) => clean === dir || clean.startsWith(`${dir}/`));
}

function assertSafeRelative(relPath: string): void {
	if (!relPath || relPath.startsWith("/") || relPath.startsWith("\\") || /^[A-Za-z]:/.test(relPath)) {
		throw new Error(`备份包含不安全路径：${relPath}`);
	}
	if (relPath.split(/[\\/]/).some((part) => part === "..")) {
		throw new Error(`备份包含不安全路径：${relPath}`);
	}
	if (!isAllowedBackupPath(relPath)) throw new Error(`备份包含未允许的文件：${relPath}`);
}

function collectFiles(root: string, dir: string, out: string[]): void {
	const abs = join(root, dir);
	let entries: string[];
	try {
		entries = readdirSync(abs);
	} catch {
		return;
	}
	for (const name of entries) {
		const rel = join(dir, name);
		const path = join(root, rel);
		let info: ReturnType<typeof lstatSync>;
		try {
			info = lstatSync(path);
		} catch {
			continue;
		}
		if (info.isSymbolicLink()) continue;
		if (info.isDirectory()) {
			collectFiles(root, rel, out);
			continue;
		}
		if (!info.isFile()) continue;
		if (name.includes(".tmp-")) continue;
		const normalized = rel.replace(/\\/g, "/");
		if (!isAllowedBackupPath(normalized)) continue;
		out.push(normalized);
	}
}

function copyRelative(sourceRoot: string, destRoot: string, relPath: string): void {
	const src = join(sourceRoot, relPath);
	const dest = join(destRoot, relPath);
	mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
	copyFileSync(src, dest);
}

/** Build an AES-256 encrypted zip of Shui's persona, memory, evolution and moment data. */
export function createShuiBackup(
	agentDir: string,
	outPath: string,
	password: string,
	options: { now?: Date } = {},
): ShuiBackupResult {
	if (!password) throw new Error("备份密码不能为空");
	const sevenZip = requireSevenZip();
	const now = options.now ?? new Date();
	const output = resolve(outPath);
	const staging = mkdtempSync(join(tmpdir(), "ton-shui-backup-"));
	try {
		const copied: string[] = [];
		for (const rel of BACKUP_FILES) {
			if (!existsSync(join(agentDir, rel))) continue;
			copyRelative(agentDir, staging, rel);
			copied.push(rel);
		}
		for (const dir of BACKUP_DIRS) {
			const nested: string[] = [];
			collectFiles(agentDir, dir, nested);
			for (const rel of nested) {
				copyRelative(agentDir, staging, rel);
				copied.push(rel);
			}
		}
		const manifest = [
			SHUI_BACKUP_MARKER,
			`created_at=${now.toISOString()}`,
			`host=${hostname()}`,
			`files=${copied.length}`,
			"---",
			...copied.map((rel) => `${rel}\t${statSync(join(staging, rel)).size}`),
			"",
		].join("\n");
		writeFileSync(join(staging, "MANIFEST.txt"), manifest, { mode: 0o600 });
		mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
		if (existsSync(output)) rmSync(output, { force: true });
		const result = spawnSync(sevenZip, ["a", "-tzip", "-mem=AES256", `-p${password}`, "-y", output, "."], {
			cwd: staging,
			encoding: "utf8",
			timeout: 180_000,
			windowsHide: true,
		});
		if (result.status !== 0) {
			const detail = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim().slice(-300);
			throw new Error(`7z 压缩失败：${detail || `exit ${result.status}`}`);
		}
		return {
			schema: 1,
			ok: true,
			path: output,
			bytes: statSync(output).size,
			files: copied.length + 1,
			created_at: now.toISOString(),
		};
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function listZipEntries(sevenZip: string, zipPath: string, password: string): string[] {
	const listed = spawnSync(sevenZip, ["l", "-slt", `-p${password}`, zipPath], {
		encoding: "utf8",
		timeout: 60_000,
		windowsHide: true,
	});
	if (listed.status !== 0) throw new Error("无法打开备份：密码错误或压缩包损坏");
	const lines = String(listed.stdout ?? "").split(/\r?\n/);
	const entries: string[] = [];
	let inEntries = false;
	for (const line of lines) {
		if (line.startsWith("----------")) {
			inEntries = true;
			continue;
		}
		if (!inEntries || !line.startsWith("Path = ")) continue;
		entries.push(line.slice("Path = ".length).replace(/\\/g, "/").replace(/\/+$/, ""));
	}
	return entries;
}

function listExtractedFiles(root: string, dir = ""): string[] {
	const out: string[] = [];
	const abs = join(root, dir);
	let entries: string[];
	try {
		entries = readdirSync(abs);
	} catch {
		return out;
	}
	for (const name of entries) {
		const rel = dir ? join(dir, name) : name;
		const path = join(root, rel);
		const info = lstatSync(path);
		if (info.isSymbolicLink()) throw new Error(`备份包含符号链接：${rel}`);
		if (info.isDirectory()) {
			out.push(...listExtractedFiles(root, rel));
		} else if (info.isFile()) {
			out.push(rel.replace(/\\/g, "/"));
		}
	}
	return out;
}

/** Verify and (with apply) restore a Shui backup zip into agentDir. */
export function restoreShuiBackup(
	agentDir: string,
	zipPath: string,
	password: string,
	options: { apply?: boolean; now?: Date } = {},
): ShuiRestoreResult {
	if (!password) throw new Error("备份密码不能为空");
	const source = resolve(zipPath);
	if (!existsSync(source)) throw new Error(`备份文件不存在：${source}`);
	const sevenZip = requireSevenZip();
	const entries = listZipEntries(sevenZip, source, password);
	if (entries.length === 0) throw new Error("备份是空的");
	for (const entry of entries) assertSafeRelative(entry);
	if (!entries.includes("MANIFEST.txt")) throw new Error("备份缺少 MANIFEST.txt");
	const staging = mkdtempSync(join(tmpdir(), "ton-shui-restore-"));
	try {
		const extracted = spawnSync(sevenZip, ["x", "-y", `-o${staging}`, `-p${password}`, source], {
			encoding: "utf8",
			timeout: 180_000,
			windowsHide: true,
		});
		if (extracted.status !== 0) throw new Error("解压失败：密码错误或压缩包损坏");
		const manifest = readFileSync(join(staging, "MANIFEST.txt"), "utf8");
		if (!manifest.startsWith(SHUI_BACKUP_MARKER)) throw new Error("备份清单格式不匹配");
		const files = listExtractedFiles(staging).filter((rel) => rel !== "MANIFEST.txt");
		for (const rel of files) assertSafeRelative(rel);
		if (!options.apply) {
			return { schema: 1, ok: true, path: source, dry_run: true, files, restored: 0 };
		}
		const now = options.now ?? new Date();
		const stamp = now.toISOString().replace(/[:.]/g, "-");
		const safetyRoot = join(getAssistantDir(agentDir), "backup-pre-restore", stamp);
		let snapshotCount = 0;
		for (const rel of files) {
			const target = join(agentDir, rel);
			if (!existsSync(target)) continue;
			copyRelative(agentDir, safetyRoot, rel);
			snapshotCount += 1;
		}
		for (const rel of files) {
			const dest = join(agentDir, rel);
			mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
			copyFileSync(join(staging, rel), dest);
		}
		const check = verifyRestoredState(agentDir, files);
		return {
			schema: 1,
			ok: check.ok,
			path: source,
			dry_run: false,
			files,
			restored: files.length,
			...(snapshotCount > 0 ? { safety_snapshot: safetyRoot } : {}),
			check,
		};
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}
