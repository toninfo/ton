import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { snapshotAssistantFile } from "../evolution-snapshots.ts";
import { atomicWriteFile } from "../fs-atomic.ts";
import { getIdentityPath } from "../paths.ts";
import { markPortraitStale } from "../portrait-flags.ts";
import { assistantName, shuiCoreFacts } from "./core.ts";

export const IDENTITY_MAX_BYTES = 12000;

/** Template used only when identity.md is missing; name/gender come from settings and core.md. */
export function defaultIdentity(agentDir: string): string {
	const facts = shuiCoreFacts(agentDir);
	return `# ${facts.name}

## 我是谁
我是 ${facts.name}，用户的${facts.role}。

## 基本资料
- 性别：${facts.gender}
`;
}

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
	const text = defaultIdentity(agentDir);
	return { path, text, default: true, bytes: Buffer.byteLength(text) };
}

export interface IdentityWriteResult {
	path: string;
	bytes: number;
	/** Snapshot name of the previous on-disk identity, when one existed. */
	snapshot?: string;
}

export function writeIdentity(
	agentDir: string,
	text: string,
	options: { snapshotLabel?: string } = {},
): IdentityWriteResult {
	if (Buffer.byteLength(text) > IDENTITY_MAX_BYTES) {
		throw new Error(`identity exceeds ${IDENTITY_MAX_BYTES} bytes`);
	}
	const path = getIdentityPath(agentDir);
	let previous: string | undefined;
	let snapshot: string | undefined;
	if (existsSync(path)) {
		try {
			previous = readFileSync(path, "utf8");
		} catch {
			previous = undefined;
		}
		const saved = snapshotAssistantFile(agentDir, "identity", path, options.snapshotLabel ?? "");
		if (saved) snapshot = basename(saved);
	}
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	atomicWriteFile(path, text.endsWith("\n") || text === "" ? text : `${text}\n`);
	if (previous === undefined || previous.trimEnd() !== text.trimEnd()) {
		try {
			markPortraitStale(agentDir, "identity");
		} catch {
			// Portrait flag is best effort.
		}
	}
	return { path, bytes: Buffer.byteLength(text), ...(snapshot ? { snapshot } : {}) };
}

export function resetIdentity(agentDir: string): IdentityWriteResult {
	return writeIdentity(agentDir, defaultIdentity(agentDir));
}

/** Fixed facts in identity text that conflict with the current core.md/settings. */
export function identityFixedFactViolation(agentDir: string, text: string): string | undefined {
	const facts = shuiCoreFacts(agentDir);
	const heading = /^\s*#\s+(.+)$/m.exec(text)?.[1]?.trim();
	if (heading && heading !== facts.name && heading !== assistantName(agentDir)) {
		return `identity 标题姓名必须保持为 ${facts.name}`;
	}
	const gender = /性别\s*[：:]\s*([^\n]+)/.exec(text)?.[1]?.trim();
	if (gender && !gender.startsWith(facts.gender)) return `identity 性别必须保持为 ${facts.gender}`;
	const birthLine = /出生年\s*[：:]\s*(\d{4})/.exec(text)?.[1];
	const birthPhrase = /(\d{4})\s*年出生/.exec(text)?.[1];
	const birth = birthLine ?? birthPhrase;
	if (birth && facts.birthYear && birth !== facts.birthYear) {
		return `identity 出生年必须保持为 ${facts.birthYear} 年`;
	}
	return undefined;
}
