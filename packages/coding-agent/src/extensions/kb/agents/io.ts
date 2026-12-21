import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, relative, sep } from "node:path";

export function ensureDir(path: string): void {
	mkdirSync(path, { recursive: true });
}

export function readJsonFile<T>(path: string): T | undefined {
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

export function writeJsonAtomic(path: string, value: unknown): void {
	ensureDir(dirname(path));
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

/** 只有内容变化才写盘，返回是否写入。 */
export function writeIfChanged(path: string, content: string): boolean {
	ensureDir(dirname(path));
	try {
		if (existsSync(path) && readFileSync(path, "utf8") === content) return false;
	} catch {
		// 读失败按变化处理
	}
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, path);
	return true;
}

export function deleteIfExists(path: string): boolean {
	try {
		if (!existsSync(path)) return false;
		unlinkSync(path);
		return true;
	} catch {
		return false;
	}
}

export function isPathInside(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
}
