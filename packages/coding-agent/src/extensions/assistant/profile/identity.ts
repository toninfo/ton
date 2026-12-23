import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFile } from "../fs-atomic.ts";
import { getIdentityPath } from "../paths.ts";

export const IDENTITY_MAX_BYTES = 8192;

/** Generic persona shipped with the public repo; personal names belong in the user's own file. */
export const DEFAULT_IDENTITY = `# Shui

## 我是谁
我是 Shui，用户的私人特助。2026 年加入 ton，为用户工作。

## 基本资料
- 性别：女
- 爱好：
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
