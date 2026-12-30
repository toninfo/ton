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
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
	ok: true;
	path: string;
	dry_run: boolean;
	files: string[];
	restored: number;
	safety_snapshot?: string;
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
		return {
			schema: 1,
			ok: true,
			path: source,
			dry_run: false,
			files,
			restored: files.length,
			...(snapshotCount > 0 ? { safety_snapshot: safetyRoot } : {}),
		};
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}
