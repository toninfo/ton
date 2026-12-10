import { existsSync } from "node:fs";
import { join } from "node:path";
import { getKbDir } from "../../kb/paths.ts";
import { kbBaselineDocs, kbRecentDocs } from "../../kb/recent.ts";
import { resolveWechatArchiveRoot, WechatArchiveIndex, type WechatLineRow } from "../../kb/wechat/archive-index.ts";
import { loadWechatSelfIds } from "../../kb/wechat/self-ids.ts";
import { createMemoryService } from "../../memory/service.ts";
import { downrankedStreams } from "../downrank.ts";
import { readPrefs } from "../settings.ts";
import type { AssistantStore } from "../store.ts";
import { listSuppressions } from "../suppress.ts";
import type { ProfileEvidence, ProfileState } from "./types.ts";

export interface EvidenceBlock {
	id: string;
	source: "wechat" | "kb" | "memory" | "assistant" | "prefs";
	text: string;
	ref?: string;
	quote?: string;
	date?: string;
}

export interface EvidenceBundle {
	blocks: EvidenceBlock[];
	quotes: Map<string, ProfileEvidence>;
	notes: string[];
	counts: Record<string, number>;
	/** Sessions consumed by a full baseline batch. */
	sessionsProcessed: number;
}

export interface EvidenceOptions {
	agentDir: string;
	store?: AssistantStore;
	state: ProfileState;
	mode: "incremental" | "full";
	now: Date;
	/** Baseline batch size for full mode (sessions per run). */
	sessionBatch?: number;
	includePrefs?: boolean;
	/** Restrict a full-baseline batch to these sources. */
	sections?: readonly string[];
}

interface SourceEvidence {
	blocks: EvidenceBlock[];
	quotes: Map<string, ProfileEvidence>;
	notes: string[];
	truncated: boolean;
	sessionsProcessed?: number;
}

function emptySource(): SourceEvidence {
	return { blocks: [], quotes: new Map(), notes: [], truncated: false };
}

function localDay(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function daysAgo(now: Date, days: number): Date {
	return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

const MARKER_ONLY = /^\[(图片|视频|语音|文件|卡片|动画表情|位置|链接)\]\s*$/;

function pushBlock(out: SourceEvidence, block: EvidenceBlock): void {
	out.blocks.push(block);
	out.quotes.set(block.id, {
		source: block.source,
		ref: block.ref ?? block.id,
		quote: block.quote?.slice(0, 80),
		date: block.date ?? "",
	});
}

function wechatEvidence(options: EvidenceOptions): SourceEvidence {
	const out = emptySource();
	const root = resolveWechatArchiveRoot(options.agentDir);
	const dbPath = join(getKbDir(options.agentDir), "wechat-index.sqlite");
	if (!root || !existsSync(dbPath)) {
		out.notes.push("微信归档未配置或索引不存在");
		return out;
	}
	let index: WechatArchiveIndex | undefined;
	try {
		index = new WechatArchiveIndex(root, dbPath, { readOnly: true, selfIds: loadWechatSelfIds(options.agentDir) });
	} catch {
		out.notes.push("微信索引打不开");
		return out;
	}
	try {
		const selfIds = loadWechatSelfIds(options.agentDir);
		if (selfIds.length > 0)
			out.notes.push(`用户本人微信账号：${selfIds.join("、")}（这些名字发出的消息属于用户本人）`);
		if (options.mode === "full") {
			// Full baseline covers every archived session, not only the recently active ones.
			const digest = index.sessionDigest("0000-00-00", 800);
			const cursor = Math.max(0, options.state.baseline_cursor ?? 0);
			const batch = digest.slice(cursor, cursor + Math.max(1, options.sessionBatch ?? 120));
			if (cursor + batch.length < digest.length) out.truncated = true;
			out.sessionsProcessed = batch.length;
			const lines = index.recentLinesPerSession(
				batch.map((entry) => entry.session),
				12,
			);
			const bySession = new Map<string, WechatLineRow[]>();
			for (const line of lines) {
				const list = bySession.get(line.session) ?? [];
				list.push(line);
				bySession.set(line.session, list);
			}
			let number = 0;
			for (const entry of batch) {
				pushBlock(out, {
					id: `W${++number}`,
					source: "wechat",
					text: `微信${entry.kind === "group" ? "群" : "私聊"} ${entry.session}：历史收到 ${entry.n_in} 条，待回复 ${entry.n_in_after_me} 条，最近 ${entry.last_day}`,
					ref: `${entry.peer || entry.session}@${entry.last_day}`,
					date: entry.last_day,
				});
				for (const line of (bySession.get(entry.session) ?? []).slice(-6)) {
					if (MARKER_ONLY.test(line.text.trim())) continue;
					pushBlock(out, {
						id: `W${++number}`,
						source: "wechat",
						text: `微信 ${line.session} ${line.day} ${line.who}: ${line.text.replace(/\s+/g, " ").slice(0, 200)}`,
						ref: `${line.peer || line.session}@${line.day}`,
						quote: line.text.slice(0, 80),
						date: line.day,
					});
				}
			}
			return out;
		}
		const sinceMtime = options.state.watermarks.wechat_mtime
			? options.state.watermarks.wechat_mtime - 10 * 60 * 1000
			: daysAgo(options.now, 7).getTime();
		const rows = [
			...index.linesChangedSince(sinceMtime, 600),
			...index.linesByDayRange(localDay(daysAgo(options.now, 2)), localDay(options.now), 300),
		];
		const seen = new Set<string>();
		const unique = rows.filter((row) => {
			const key = `${row.session}|${row.day}|${row.line_no}|${row.text.length}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return !MARKER_ONLY.test(row.text.trim());
		});
		unique.sort(
			(a, b) => a.day.localeCompare(b.day) || a.ts.localeCompare(b.ts) || a.session.localeCompare(b.session),
		);
		const limited = unique.slice(-400);
		out.truncated = unique.length > limited.length;
		limited.forEach((line, position) => {
			pushBlock(out, {
				id: `W${position + 1}`,
				source: "wechat",
				text: `微信 ${line.session} ${line.day} ${line.who}: ${line.text.replace(/\s+/g, " ").slice(0, 200)}`,
				ref: `${line.peer || line.session}@${line.day}`,
				quote: line.text.slice(0, 80),
				date: line.day,
			});
		});
		return out;
	} catch {
		out.notes.push("微信证据读取失败");
		return out;
	} finally {
		index.close();
	}
}

function knowledgeEvidence(options: EvidenceOptions): SourceEvidence {
	const out = emptySource();
	try {
		if (options.mode === "full") {
			const result = kbBaselineDocs(options.agentDir, {
				excludeRootIds: ["archive-wechat"],
				recentPerRoot: 10,
				samplePerRoot: 10,
				snippetChars: 300,
			});
			if (result.reason) out.notes.push(`知识库：${result.reason}`);
			result.docs.forEach((doc, index) => {
				pushBlock(out, {
					id: `K${index + 1}`,
					source: "kb",
					text: `知识 [${doc.rootId}] ${doc.title}: ${doc.snippet.replace(/\s+/g, " ")}`,
					ref: `kb:${doc.path}`,
					quote: doc.snippet.slice(0, 80),
					date: localDay(new Date(doc.mtimeMs)),
				});
			});
			return out;
		}
		const since = options.state.watermarks.kb_ms
			? options.state.watermarks.kb_ms - 6 * 60 * 60 * 1000
			: daysAgo(options.now, 7).getTime();
		const result = kbRecentDocs(options.agentDir, since, 60, {
			snippetChars: 300,
			excludeRootIds: ["archive-wechat"],
		});
		if (result.reason) out.notes.push(`知识库：${result.reason}`);
		out.truncated = result.truncated;
		result.docs.slice(0, 40).forEach((doc, index) => {
			pushBlock(out, {
				id: `K${index + 1}`,
				source: "kb",
				text: `知识 [${doc.rootId}] ${doc.title}: ${(doc.snippet ?? "").replace(/\s+/g, " ")}`,
				ref: `kb:${doc.path}`,
				quote: (doc.snippet ?? "").slice(0, 80),
				date: localDay(new Date(doc.mtimeMs)),
			});
		});
		return out;
	} catch {
		out.notes.push("知识证据读取失败");
		return out;
	}
}

async function memoryEvidence(options: EvidenceOptions): Promise<SourceEvidence> {
	const out = emptySource();
	try {
		const service = createMemoryService(options.agentDir);
		const updatedAfter = options.state.watermarks.memory_ts
			? Math.max(0, Math.floor(options.state.watermarks.memory_ts - 6 * 60 * 60 * 1000))
			: Math.floor(daysAgo(options.now, 7).getTime() / 1000);
		const memories = await service.list({
			status: "all",
			updatedAfter,
			limit: options.mode === "full" ? 500 : 100,
		});
		const tasks = await service.listTasks({ status: "active", limit: 80 });
		let number = 0;
		for (const item of tasks) {
			pushBlock(out, {
				id: `M${++number}`,
				source: "memory",
				text: `任务[${item.priority ?? "-"}${item.due ? ` · 截止 ${item.due}` : ""}] ${item.title}`,
				ref: `memory:${item.id}`,
				quote: item.title.slice(0, 80),
				date: localDay(new Date(item.updatedAt * 1000)),
			});
		}
		for (const item of memories) {
			if (item.entity === "task") continue;
			pushBlock(out, {
				id: `M${++number}`,
				source: "memory",
				text: `记忆[${item.kind}/${item.status}] ${item.title}: ${item.body.replace(/\s+/g, " ").slice(0, 160)}`,
				ref: `memory:${item.id}`,
				quote: item.body.slice(0, 80),
				date: localDay(new Date(item.updatedAt * 1000)),
			});
		}
		return out;
	} catch {
		out.notes.push("记忆证据读取失败");
		return out;
	}
}

function behaviorEvidence(options: EvidenceOptions): SourceEvidence {
	const out = emptySource();
	try {
		const since = options.mode === "full" ? daysAgo(options.now, 90) : daysAgo(options.now, 7);
		const signals = options.store?.streamSignals(since) ?? [];
		const downranked = downrankedStreams(signals);
		const suppressions = listSuppressions(options.agentDir);
		let number = 0;
		for (const signal of signals.slice(0, 20)) {
			pushBlock(out, {
				id: `B${++number}`,
				source: "assistant",
				text: `行为 ${signal.server}/${signal.stream}：提醒 ${signal.notified} 次，负反馈 ${signal.negative} 次${
					downranked.some((entry) => entry.server === signal.server && entry.stream === signal.stream)
						? "，已降级"
						: ""
				}`,
				ref: "behavior",
				date: localDay(options.now),
			});
		}
		for (const rule of suppressions.slice(0, 30)) {
			const text = rule.repo
				? `抑制规则：${rule.repo} 的 CI 失败不提醒`
				: rule.peer
					? `抑制规则：来自 ${rule.peer} 的消息不提醒`
					: `抑制规则：标题含「${(rule.keywords ?? []).join("、")}」不提醒`;
			pushBlock(out, {
				id: `B${++number}`,
				source: "assistant",
				text,
				ref: `suppress:${rule.id}`,
				date: localDay(options.now),
			});
		}
		return out;
	} catch {
		out.notes.push("行为证据读取失败");
		return out;
	}
}

export async function collectEvidence(options: EvidenceOptions): Promise<EvidenceBundle> {
	const bundle: EvidenceBundle = { blocks: [], quotes: new Map(), notes: [], counts: {}, sessionsProcessed: 0 };
	const wanted = options.sections ? new Set(options.sections) : undefined;
	const add = (label: string, result: SourceEvidence) => {
		bundle.blocks.push(...result.blocks);
		for (const [key, value] of result.quotes) bundle.quotes.set(key, value);
		bundle.notes.push(...result.notes);
		bundle.counts[label] = result.blocks.length;
		bundle.sessionsProcessed += result.sessionsProcessed ?? 0;
	};
	// Each collector fails open; one broken source never blocks the others.
	if (!wanted || wanted.has("wechat")) {
		try {
			add("wechat", wechatEvidence(options));
		} catch {
			bundle.notes.push("微信证据异常");
		}
	}
	if (!wanted || wanted.has("kb")) {
		try {
			add("kb", knowledgeEvidence(options));
		} catch {
			bundle.notes.push("知识证据异常");
		}
	}
	if (!wanted || wanted.has("memory")) {
		try {
			add("memory", await memoryEvidence(options));
		} catch {
			bundle.notes.push("记忆证据异常");
		}
	}
	if (!wanted || wanted.has("behavior")) {
		try {
			add("behavior", behaviorEvidence(options));
		} catch {
			bundle.notes.push("行为证据异常");
		}
	}
	if (options.includePrefs) {
		try {
			const prefs = readPrefs(options.agentDir);
			const source = emptySource();
			prefs
				.split(/\r?\n/)
				.map((line) => line.replace(/^\s*[-*]\s*/, "").trim())
				.filter(Boolean)
				.slice(0, 50)
				.forEach((text, index) => {
					pushBlock(source, {
						id: `P${index + 1}`,
						source: "prefs",
						text: `旧偏好：${text.slice(0, 200)}`,
						ref: "prefs.md",
						quote: text.slice(0, 80),
						date: localDay(options.now),
					});
				});
			add("prefs", source);
		} catch {
			bundle.notes.push("prefs 读取失败");
		}
	}
	return bundle;
}

/** Remove obvious secrets before anything leaves the machine. */
export function redactSensitive(text: string): string {
	return text
		.replace(/\b(sk|pk)-[A-Za-z0-9_-]{10,}\b/g, "[redacted]")
		.replace(/\b[a-f0-9]{32,}\b/gi, "[redacted]")
		.replace(/\b(password|passwd|token|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
		.replace(/\b1[3-9]\d{9}\b/g, "[phone]")
		.replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, "[email]");
}

export interface RenderedEvidence {
	text: string;
	chars: number;
	truncated: string[];
}

export const INCREMENTAL_SHARES: Record<EvidenceBlock["source"], number> = {
	wechat: 0.42,
	kb: 0.25,
	memory: 0.13,
	assistant: 0.15,
	prefs: 0.05,
};
export const FULL_SHARES: Record<EvidenceBlock["source"], number> = {
	wechat: 0.68,
	kb: 0.16,
	memory: 0.08,
	assistant: 0.08,
	prefs: 0,
};

/**
 * Render numbered blocks, redact and stop at a character budget.
 * Each source gets its own share, so a long WeChat feed cannot starve knowledge or behaviour.
 */
export function renderEvidence(
	bundle: EvidenceBundle,
	maxChars: number,
	shares: Record<EvidenceBlock["source"], number> = INCREMENTAL_SHARES,
): RenderedEvidence {
	const truncated: string[] = [];
	const lines: string[] = [];
	const caps = new Map<EvidenceBlock["source"], number>();
	const usedBy = new Map<EvidenceBlock["source"], number>();
	let used = 0;
	for (const block of bundle.blocks) {
		const text = redactSensitive(block.text);
		const line = `[${block.id}] ${text}`;
		const cap = caps.get(block.source) ?? Math.max(0, Math.floor(maxChars * (shares[block.source] ?? 0.05)));
		caps.set(block.source, cap);
		const sourceUsed = usedBy.get(block.source) ?? 0;
		if (used + line.length + 1 > maxChars || sourceUsed + line.length + 1 > cap) {
			truncated.push(block.source);
			continue;
		}
		lines.push(line);
		used += line.length + 1;
		usedBy.set(block.source, sourceUsed + line.length + 1);
	}
	for (const [id, evidence] of bundle.quotes) {
		const quote = evidence.quote ? redactSensitive(evidence.quote) : undefined;
		bundle.quotes.set(id, { ...evidence, quote });
	}
	return { text: lines.join("\n"), chars: used, truncated: [...new Set(truncated)] };
}
