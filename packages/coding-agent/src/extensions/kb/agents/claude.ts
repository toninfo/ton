import { type Dirent, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { expandTildePath } from "../../../config.ts";
import { deleteIfExists, writeIfChanged } from "./io.ts";
import { scanJsonlFromOffset } from "./jsonl.ts";
import { copyMemorySnapshot, pathSlug, safeSegment, summaryArchiveDir } from "./memory.ts";
import { loadAgentState, saveAgentState } from "./state.ts";
import {
	addConclusion,
	addFile,
	addRequest,
	createSession,
	finalizeSession,
	renderSessionMarkdown,
	setCwd,
	setTitle,
	touchSession,
} from "./summary.ts";
import type { AgentSessionSummary, AgentSourceId, AgentSourceOptions, AgentSyncResult } from "./types.ts";

const AGENT: AgentSourceId = "claude-code";
const DEFAULT_MAX_SESSIONS = 100;

export function resolveClaudeHome(options?: AgentSourceOptions): string {
	const raw = options?.home?.trim() || process.env.TON_CLAUDE_HOME?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim();
	if (raw) return expandTildePath(raw);
	return join(homedir(), ".claude");
}

export function claudeDataAvailable(home: string): boolean {
	return existsSync(join(home, "projects")) || existsSync(join(home, "CLAUDE.md"));
}

function listJsonlFiles(dir: string, depth = 0, out: string[] = []): string[] {
	if (depth > 3 || !existsSync(dir)) return out;
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		if (entry.name === "memory" || entry.name === "node_modules") continue;
		const abs = join(dir, entry.name);
		if (entry.isDirectory()) {
			listJsonlFiles(abs, depth + 1, out);
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			out.push(abs);
		}
	}
	return out;
}

/** 导出给测试，也可被其它模块复用 */
export function listClaudeSessionFiles(home: string): string[] {
	const files = listJsonlFiles(join(home, "projects"));
	const withTime = files.map((path) => {
		try {
			return { path, mtimeMs: statSync(path).mtimeMs };
		} catch {
			return { path, mtimeMs: 0 };
		}
	});
	withTime.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
	return withTime.map((entry) => entry.path);
}

function textOfContent(content: unknown, blockType: string): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const value = block as Record<string, unknown>;
		if (value.type === blockType && typeof value.text === "string") parts.push(value.text);
	}
	return parts.join("\n");
}

function isNoiseUserText(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	if (
		trimmed.startsWith("<command-") ||
		trimmed.startsWith("<local-command") ||
		trimmed.startsWith("<system-reminder") ||
		trimmed.startsWith("<environment_context") ||
		trimmed.startsWith("<task-notification") ||
		trimmed.startsWith("[Request interrupted")
	) {
		return true;
	}
	if (/^This session is being continued from a previous conversation/i.test(trimmed)) return true;
	if (/^Caveat:\s*The messages below/i.test(trimmed)) return true;
	return false;
}

function recordToolFiles(session: AgentSessionSummary, content: unknown): void {
	if (!Array.isArray(content)) return;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const value = block as Record<string, unknown>;
		if (value.type !== "tool_use") continue;
		const name = typeof value.name === "string" ? value.name : "";
		if (!["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(name)) continue;
		const input = value.input;
		if (!input || typeof input !== "object") continue;
		const fields = input as Record<string, unknown>;
		for (const key of ["file_path", "path", "notebook_path"]) {
			if (typeof fields[key] === "string") addFile(session, fields[key]);
		}
	}
}

export function applyClaudeLine(session: AgentSessionSummary, line: string): void {
	if (!line.includes('"type"')) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
	const entry = parsed as Record<string, unknown>;
	const type = typeof entry.type === "string" ? entry.type : "";
	const timestamp = entry.timestamp;
	if (typeof entry.cwd === "string") setCwd(session, entry.cwd);
	if (typeof entry.gitBranch === "string" && entry.gitBranch.trim()) session.branch = entry.gitBranch.trim();
	if (timestamp) touchSession(session, timestamp);

	if (type === "custom-title") {
		setTitle(session, entry.customTitle);
		return;
	}
	if (type === "agent-name") {
		if (!session.title) setTitle(session, entry.agentName);
		return;
	}
	if (type === "summary") {
		if (!session.title) setTitle(session, entry.summary);
		return;
	}
	if (type === "user") {
		if (entry.isSidechain === true || entry.isMeta === true) return;
		const message = entry.message;
		if (!message || typeof message !== "object") return;
		const text = textOfContent((message as Record<string, unknown>).content, "text");
		if (isNoiseUserText(text)) return;
		addRequest(session, text, timestamp);
		return;
	}
	if (type === "assistant") {
		if (entry.isSidechain === true) return;
		const message = entry.message;
		if (!message || typeof message !== "object") return;
		const msg = message as Record<string, unknown>;
		if (typeof msg.model === "string" && msg.model.trim()) session.model = msg.model.trim();
		recordToolFiles(session, msg.content);
		const text = textOfContent(msg.content, "text");
		if (text.trim()) addConclusion(session, text, timestamp);
	}
}

function claudeMemorySources(
	home: string,
	sessions: Record<string, AgentSessionSummary>,
): Array<{ from: string; to: string; maxBytes?: number }> {
	const sources: Array<{ from: string; to: string; maxBytes?: number }> = [];
	const globalClaude = join(home, "CLAUDE.md");
	if (existsSync(globalClaude)) sources.push({ from: globalClaude, to: "CLAUDE.md" });

	const projectsDir = join(home, "projects");
	if (existsSync(projectsDir)) {
		let projects: Dirent[] = [];
		try {
			projects = readdirSync(projectsDir, { withFileTypes: true });
		} catch {
			projects = [];
		}
		for (const project of projects) {
			if (!project.isDirectory()) continue;
			const memoryDir = join(projectsDir, project.name, "memory");
			if (!existsSync(memoryDir)) continue;
			let files: Dirent[] = [];
			try {
				files = readdirSync(memoryDir, { withFileTypes: true });
			} catch {
				files = [];
			}
			for (const file of files) {
				if (!file.isFile() || !file.name.toLowerCase().endsWith(".md")) continue;
				sources.push({
					from: join(memoryDir, file.name),
					to: `projects/${safeSegment(project.name, "project")}/${safeSegment(file.name, "memory.md")}`,
					maxBytes: 2 * 1024 * 1024,
				});
			}
		}
	}

	const cwds = new Set<string>();
	for (const session of Object.values(sessions)) {
		if (session.cwd && cwds.size < 12) cwds.add(session.cwd);
	}
	for (const cwd of cwds) {
		const file = join(cwd, "CLAUDE.md");
		if (!existsSync(file)) continue;
		sources.push({
			from: file,
			to: `project-files/${pathSlug(cwd)}/CLAUDE.md`,
			maxBytes: 1024 * 1024,
		});
	}
	return sources;
}

export function syncClaudeAgent(
	agentDir: string,
	archiveRoot: string,
	options: AgentSourceOptions = {},
): AgentSyncResult {
	const home = resolveClaudeHome(options);
	if (!claudeDataAvailable(home)) {
		return { id: AGENT, ok: false, note: `未检测到 Claude Code 数据：${home}`, written: 0, sessions: 0, memories: 0 };
	}
	const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
	const state = loadAgentState(agentDir, AGENT);
	const previous = state;
	const files = listClaudeSessionFiles(home).slice(0, maxSessions);
	const selectedIds = new Set<string>();
	const offsets: typeof state.offsets = {};
	const sessions: Record<string, AgentSessionSummary> = {};
	let written = 0;
	let linesSkipped = 0;

	for (const file of files) {
		const id = basename(file, ".jsonl");
		selectedIds.add(id);
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(file);
		} catch {
			continue;
		}
		const priorOffset = previous.offsets[file];
		const resumable = Boolean(
			priorOffset && priorOffset.path === file && priorOffset.offset <= stat.size && previous.sessions[id],
		);
		const session = resumable ? previous.sessions[id] : createSession(AGENT, id);
		const start = resumable ? priorOffset!.offset : 0;
		if (start < stat.size) {
			const scan = scanJsonlFromOffset(file, start, (line) => applyClaudeLine(session, line), {
				maxLineBytes: 8 * 1024 * 1024,
			});
			linesSkipped += scan.skipped;
			offsets[file] = { path: file, offset: scan.nextOffset, size: stat.size, mtimeMs: stat.mtimeMs };
		} else {
			offsets[file] = { path: file, offset: start, size: stat.size, mtimeMs: stat.mtimeMs };
		}
		finalizeSession(session);
		sessions[id] = session;
		const target = join(summaryArchiveDir(archiveRoot, AGENT), `${safeSegment(id, "session")}.md`);
		const hasContent = session.requests.length > 0 || session.conclusions.length > 0;
		if (hasContent) {
			if (writeIfChanged(target, renderSessionMarkdown(session))) written += 1;
		} else {
			deleteIfExists(target);
		}
	}

	// 清掉已不在保留窗口里的旧会话摘要
	for (const id of Object.keys(previous.sessions)) {
		if (selectedIds.has(id)) continue;
		deleteIfExists(join(summaryArchiveDir(archiveRoot, AGENT), `${safeSegment(id, "session")}.md`));
	}

	const memorySources = claudeMemorySources(home, sessions);
	const memories = copyMemorySnapshot(archiveRoot, AGENT, state, memorySources);
	state.sessions = sessions;
	state.offsets = offsets;
	saveAgentState(agentDir, AGENT, state);
	const noteParts = [`${Object.keys(sessions).length} 个会话`];
	if (memories > 0) noteParts.push(`更新长期记忆 ${memories} 个文件`);
	if (linesSkipped > 0) noteParts.push(`跳过超长行 ${linesSkipped}`);
	return {
		id: AGENT,
		ok: true,
		note: `Claude Code：${noteParts.join("，")}`,
		written,
		sessions: Object.keys(sessions).length,
		memories,
		detail: { home, files: files.length },
	};
}
