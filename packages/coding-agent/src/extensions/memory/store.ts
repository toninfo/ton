/**
 * 记忆文件存储：{root}/{open,doing,done,cancelled}/YYYY-MM-DD__host__id.md
 * 只做读写与目录迁移，git 同步在 service 层。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter.ts";
import { MEMORY_KINDS, MEMORY_STATUS_DIRS, type MemoryItem, type MemoryKind, type MemoryStatus } from "./types.ts";

function asString(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBool(value: unknown): boolean | null {
	return typeof value === "boolean" ? value : null;
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseMeta(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value) as unknown;
			return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	}
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function isKind(value: string): value is MemoryKind {
	return (MEMORY_KINDS as readonly string[]).includes(value);
}

function isStatus(value: string): value is MemoryStatus {
	return (MEMORY_STATUS_DIRS as readonly string[]).includes(value);
}

function toItem(data: Record<string, unknown>, body: string, path: string): MemoryItem | undefined {
	const id = asString(data.id).trim();
	if (!id) return undefined;
	const kindRaw = asString(data.kind, "note");
	const statusRaw = asString(data.status, "open");
	const kind: MemoryKind = isKind(kindRaw) ? kindRaw : "note";
	const status: MemoryStatus = isStatus(statusRaw) ? statusRaw : "open";
	const needsAction = asBool(data.needs_action);
	const entity = data.entity === "task" ? "task" : undefined;
	return {
		id,
		kind,
		status,
		title: asString(data.title, id),
		body,
		host: asString(data.host),
		writer: asString(data.writer, "ton-memory"),
		session: asString(data.session),
		peer: asString(data.peer),
		createdAt: asNumber(data.created_at) ?? 0,
		updatedAt: asNumber(data.updated_at) ?? 0,
		due: asString(data.due) || undefined,
		needsAction,
		entity,
		priority: typeof data.priority === "string" ? (data.priority as MemoryItem["priority"]) : undefined,
		direction: data.direction === "i_owe" || data.direction === "owes_me" ? data.direction : undefined,
		remindBeforeHours: asNumber(data.remind_before_hours),
		remindEveryHours: asNumber(data.remind_every_hours),
		tags: asStringArray(data.tags),
		links: asStringArray(data.links),
		idem: asString(data.idem) || undefined,
		outcome: asString(data.outcome) || undefined,
		closedAt: asNumber(data.closed_at),
		path,
		meta: parseMeta(data.meta),
	};
}

function formatDay(seconds: number): string {
	const date = new Date(seconds * 1000);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function sanitizeHost(host: string): string {
	return host.replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 40) || "host";
}

export class MemoryStore {
	readonly root: string;

	constructor(root: string) {
		this.root = root;
	}

	ensureLayout(): void {
		mkdirSync(this.root, { recursive: true });
		for (const status of MEMORY_STATUS_DIRS) mkdirSync(join(this.root, status), { recursive: true });
	}

	list(statuses: readonly MemoryStatus[] = MEMORY_STATUS_DIRS): MemoryItem[] {
		const items: MemoryItem[] = [];
		for (const status of statuses) {
			const dir = join(this.root, status);
			if (!existsSync(dir)) continue;
			for (const name of readdirSync(dir)) {
				if (!name.endsWith(".md")) continue;
				const path = join(dir, name);
				try {
					const { data, body } = parseFrontmatter(readFileSync(path, "utf8"));
					const item = toItem(data, body, path);
					if (item) items.push(item);
				} catch {
					// 坏文件跳过，不影响其它记忆
				}
			}
		}
		return items;
	}

	findById(id: string): MemoryItem | undefined {
		return this.list().find((item) => item.id === id);
	}

	save(item: MemoryItem): string {
		this.ensureLayout();
		const path = join(
			this.root,
			item.status,
			`${formatDay(item.createdAt)}__${sanitizeHost(item.host)}__${item.id}.md`,
		);
		const data: Record<string, unknown> = {
			source: "ton-memory",
			id: item.id,
			kind: item.kind,
			status: item.status,
			title: item.title,
			host: item.host,
			writer: item.writer,
			...(item.session ? { session: item.session } : {}),
			...(item.peer ? { peer: item.peer } : {}),
			created_at: item.createdAt,
			updated_at: item.updatedAt,
			...(item.due ? { due: item.due } : {}),
			...(item.needsAction !== null ? { needs_action: item.needsAction } : {}),
			...(item.entity ? { entity: item.entity } : {}),
			...(item.priority ? { priority: item.priority } : {}),
			...(item.direction ? { direction: item.direction } : {}),
			...(item.remindBeforeHours !== undefined ? { remind_before_hours: item.remindBeforeHours } : {}),
			...(item.remindEveryHours !== undefined ? { remind_every_hours: item.remindEveryHours } : {}),
			...(item.tags.length ? { tags: item.tags } : {}),
			...(item.links.length ? { links: item.links } : {}),
			...(item.idem ? { idem: item.idem } : {}),
			...(item.outcome ? { outcome: item.outcome } : {}),
			...(item.closedAt ? { closed_at: item.closedAt } : {}),
			...(Object.keys(item.meta).length ? { meta: JSON.stringify(item.meta) } : {}),
		};
		const text = serializeFrontmatter(data, item.body);
		const tmp = `${path}.tmp-${process.pid}`;
		writeFileSync(tmp, text, "utf8");
		renameSync(tmp, path);
		if (item.path && item.path !== path && existsSync(item.path)) unlinkSync(item.path);
		item.path = path;
		return path;
	}

	remove(item: MemoryItem): void {
		if (item.path && existsSync(item.path)) unlinkSync(item.path);
	}
}
