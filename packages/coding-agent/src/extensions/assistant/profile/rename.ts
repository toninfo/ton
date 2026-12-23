import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../fs-atomic.ts";
import { getAssistantDir, getIdentityPath } from "../paths.ts";
import { updateSelf } from "../self-store.ts";
import { updateSettings } from "../settings.ts";
import { getCorePath } from "./core.ts";
import { writeIdentity } from "./identity.ts";

function replaceStrings(value: unknown, from: string, to: string): unknown {
	if (typeof value === "string") return value.split(from).join(to);
	if (Array.isArray(value)) return value.map((entry) => replaceStrings(entry, from, to));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) out[key] = replaceStrings(entry, from, to);
		return out;
	}
	return value;
}

/**
 * Rename the assistant across settings, core/identity, self-model, moment and experience files.
 * Chat history and archived messages are historical records and are intentionally left untouched.
 */
export async function renameAssistant(
	agentDir: string,
	previous: string,
	next: string,
): Promise<{ ok: true; previous: string; assistantName: string; updated: string[] }> {
	const from = previous.trim();
	const to = next.trim().slice(0, 40);
	if (!from || !to) throw new Error("旧名称和新名称都不能为空");
	if (from === to) return { ok: true, previous: from, assistantName: to, updated: [] };
	const updated: string[] = [];
	updateSettings(agentDir, { assistantName: to });
	updated.push("settings.json");

	const corePath = getCorePath(agentDir);
	if (existsSync(corePath)) {
		const text = readFileSync(corePath, "utf8");
		if (text.includes(from)) {
			atomicWriteFile(corePath, text.split(from).join(to));
			updated.push("core.md");
		}
	}
	const identityPath = getIdentityPath(agentDir);
	if (existsSync(identityPath)) {
		const text = readFileSync(identityPath, "utf8");
		if (text.includes(from)) {
			writeIdentity(agentDir, text.split(from).join(to));
			updated.push("identity.md");
		}
	}
	const self = await updateSelf(agentDir, {
		owner: "manual",
		mutate: (draft) => {
			const renamed = replaceStrings(draft, from, to) as typeof draft;
			Object.assign(draft, renamed);
		},
	});
	if (self.ok) updated.push("self.json");

	const dir = getAssistantDir(agentDir);
	for (const name of ["moment.json", "moment-wish.json", "portrait.json", "experience.json"]) {
		const path = join(dir, name);
		if (!existsSync(path)) continue;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
			const renamed = replaceStrings(parsed, from, to);
			if (JSON.stringify(renamed) !== JSON.stringify(parsed)) {
				atomicWriteFile(path, `${JSON.stringify(renamed, null, 2)}\n`);
				updated.push(name);
			}
		} catch {
			// A corrupt optional file must not block renaming; it will recover on its next write.
		}
	}
	for (const name of ["lessons.md"]) {
		const path = join(dir, name);
		if (!existsSync(path)) continue;
		const text = readFileSync(path, "utf8");
		if (text.includes(from)) {
			atomicWriteFile(path, text.split(from).join(to));
			updated.push(name);
		}
	}
	return { ok: true, previous: from, assistantName: to, updated };
}
