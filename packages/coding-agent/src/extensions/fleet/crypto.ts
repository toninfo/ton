/**
 * 双机共享配置的密钥包：AES-256-GCM，fleet key 只存在本机 600 文件。
 * 密钥包可以提交到私有 Git 仓库；没有 fleet key 的节点无法解开。
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function fleetKeyPath(): string {
	return join(homedir(), ".config", "ton", "fleet.key");
}

/** 读取本机 fleet key；不存在则生成（两个节点需手动复制同一份）。 */
export function loadOrCreateFleetKey(): Buffer {
	const path = fleetKeyPath();
	if (existsSync(path)) {
		const raw = readFileSync(path, "utf8").trim();
		const key = Buffer.from(raw, "base64");
		if (key.length === 32) return key;
	}
	const key = randomBytes(32);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${key.toString("base64")}\n`, { mode: 0o600 });
	try {
		chmodSync(path, 0o600);
	} catch {
		/* Windows 可能忽略 mode */
	}
	return key;
}

export interface SealedBundle {
	v: 1;
	iv: string;
	tag: string;
	data: string;
}

export function sealJson(key: Buffer, value: unknown): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
	const bundle: SealedBundle = {
		v: 1,
		iv: iv.toString("base64"),
		tag: cipher.getAuthTag().toString("base64"),
		data: data.toString("base64"),
	};
	return `${JSON.stringify(bundle, null, 2)}\n`;
}

export function openJson<T>(key: Buffer, text: string): T | undefined {
	try {
		const bundle = JSON.parse(text) as SealedBundle;
		if (bundle.v !== 1) return undefined;
		const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(bundle.iv, "base64"));
		decipher.setAuthTag(Buffer.from(bundle.tag, "base64"));
		const plain = Buffer.concat([decipher.update(Buffer.from(bundle.data, "base64")), decipher.final()]);
		return JSON.parse(plain.toString("utf8")) as T;
	} catch {
		return undefined;
	}
}
