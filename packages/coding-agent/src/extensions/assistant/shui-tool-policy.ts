/**
 * Risk classification for Shui's own pi tools.
 *
 * Read-only tools and read-only shell/ssh inspections run without asking the user. Everything
 * that can mutate files, services, data or remote state is held for an explicit one-shot approval.
 * The shell parser is deliberately conservative: unknown syntax or commands require approval.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { checkCriticalDangerCommand } from "../../core/danger-safety.ts";
import { isMcpToolName } from "../../core/mcp-servers.ts";
import { DEFAULT_WORK_AGENT_NAME } from "./profile/names.ts";
import { isReadOnlyMcpTool } from "./shui-mcp.ts";

export interface ShuiToolDecision {
	safe: boolean;
	fingerprint: string;
	summary: string;
	scope: string;
	detail?: string;
	reason?: string;
	/** Critical hazards are never auto-approved, even in Full Auto. */
	critical?: boolean;
}

export interface ShuiBashDecision {
	safe: boolean;
	reason?: string;
	critical?: boolean;
}

const SAFE_SIMPLE_COMMANDS = new Set([
	"ls",
	"dir",
	"cat",
	"head",
	"tail",
	"wc",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"stat",
	"file",
	"du",
	"df",
	"free",
	"uptime",
	"uname",
	"whoami",
	"id",
	"groups",
	"who",
	"w",
	"last",
	"lastlog",
	"getent",
	"locale",
	"printenv",
	"date",
	"ps",
	"pgrep",
	"pstree",
	"lsof",
	"netstat",
	"ss",
	"ifconfig",
	"route",
	"which",
	"command",
	"type",
	"realpath",
	"readlink",
	"basename",
	"dirname",
	"echo",
	"printf",
	"true",
	"false",
	"sleep",
	"pwd",
	"cd",
	"clear",
	"jq",
	"sort",
	"uniq",
	"cut",
	"tr",
	"column",
	"nl",
	"rev",
	"fold",
	"fmt",
	"paste",
	"comm",
	"diff",
	"cmp",
	"md5sum",
	"sha1sum",
	"sha256sum",
	"sha512sum",
	"base64",
	"xxd",
	"hexdump",
	"od",
	"tree",
	"journalctl",
	"dmesg",
	"hostname",
	"ping",
	"ping6",
	"traceroute",
	"tracepath",
	"nslookup",
	"dig",
	"host",
	"mount",
	"iostat",
	"vmstat",
	"mpstat",
	"sar",
]);

const SAFE_ENV_VARS = new Set([
	"LC_ALL",
	"LC_CTYPE",
	"LANG",
	"TZ",
	"TERM",
	"NO_COLOR",
	"PAGER",
	"SYSTEMD_PAGER",
	"GIT_PAGER",
	"GREP_COLORS",
	"LS_COLORS",
	"COLUMNS",
	"LINES",
]);

const SAFE_TON_ASSISTANT_SUBCOMMANDS = new Set([
	"inbox",
	"activity",
	"flow",
	"logs",
	"runs",
	"stats",
	"trace",
	"status",
	"usage",
	"doctor",
	"settings",
	"agents",
	"own",
]);

const SAFE_READONLY_SQL = /^\s*(?:select|show|describe|desc|explain)\b/i;
const SQL_WRITE_PATTERN =
	/\b(?:insert|update|delete|drop|alter|create|truncate|replace|grant|revoke|call|do|set|reset|copy|vacuum|analyze|lock|into\s+(?:outfile|dumpfile)|for\s+update)\b|;/i;

interface ShellToken {
	value: string;
	raw: string;
	start: number;
	end: number;
	quoted: boolean;
}

interface ParsedShell {
	tokens: ShellToken[];
	separatorAfter: string;
}

function clip(value: string, max: number): string {
	return [...value].slice(0, max).join("");
}

function isTempFilePath(path: string): boolean {
	return /^\/tmp\/[A-Za-z0-9._/-]+$/.test(path) && !path.includes("..") && !path.endsWith("/");
}

function isCriticalWritePath(path: string): boolean {
	if (!path.trim()) return false;
	const resolved = resolve(expandLocalPath(path.trim()));
	return /^(?:\/(?:etc|usr|bin|sbin|lib|lib64|boot|dev|proc|sys|root)(?:\/|$)|\/$)/.test(resolved);
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
		.join(",")}}`;
}

export function toolCallFingerprint(toolName: string, input: unknown): string {
	return createHash("sha256")
		.update(`${toolName}\n${stableStringify(input ?? {})}`)
		.digest("hex");
}

function parseShellSegment(segment: string): ParsedShell | undefined {
	const tokens: ShellToken[] = [];
	let i = 0;
	let separatorAfter = "";
	while (i < segment.length) {
		while (i < segment.length && /\s/.test(segment[i] ?? "")) i += 1;
		if (i >= segment.length) break;
		let separator = "";
		if (segment.startsWith("&&", i)) separator = "&&";
		else if (segment.startsWith("||", i)) separator = "||";
		else if (segment.startsWith(";;", i)) separator = ";;";
		else if (segment[i] === ";" || segment[i] === "|" || segment[i] === "\n") separator = segment[i] ?? "";
		if (separator) {
			if (tokens.length === 0) return undefined;
			if (separatorAfter) return undefined;
			separatorAfter = separator;
			i += separator.length;
			break;
		}
		if (segment[i] === "&") return undefined;
		const start = i;
		let value = "";
		let quoted = false;
		while (i < segment.length) {
			const ch = segment[i] ?? "";
			if (/\s/.test(ch)) break;
			if (ch === ";" || ch === "|" || ch === "\n") break;
			if (ch === "&" && !value.endsWith(">") && !value.endsWith("<")) break;
			if (ch === "'") {
				quoted = true;
				i += 1;
				const end = segment.indexOf("'", i);
				if (end < 0) return undefined;
				value += segment.slice(i, end);
				i = end + 1;
				continue;
			}
			if (ch === '"') {
				quoted = true;
				i += 1;
				let closed = false;
				while (i < segment.length) {
					const c = segment[i] ?? "";
					if (c === '"') {
						closed = true;
						i += 1;
						break;
					}
					if (c === "\\" && i + 1 < segment.length) {
						value += segment[i + 1] ?? "";
						i += 2;
						continue;
					}
					value += c;
					i += 1;
				}
				if (!closed) return undefined;
				continue;
			}
			if (ch === "\\" && i + 1 < segment.length) {
				value += segment[i + 1] ?? "";
				i += 2;
				continue;
			}
			value += ch;
			i += 1;
		}
		if (value.length > 0) {
			tokens.push({ value, raw: segment.slice(start, i), start, end: i, quoted });
		}
	}
	const trimmed = segment.trim();
	if (tokens.length === 0 && trimmed) return undefined;
	return { tokens, separatorAfter };
}

function splitShell(command: string): string[] | undefined {
	const segments: string[] = [];
	let start = 0;
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i] ?? "";
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (quote === '"' && (ch === "`" || command.startsWith("$(", i))) return undefined;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "`" || command.startsWith("$(", i) || command.startsWith("<(", i) || command.startsWith(">(", i)) {
			return undefined;
		}
		if (ch === ";" || ch === "\n") {
			segments.push(command.slice(start, i));
			start = i + 1;
			continue;
		}
		if (command.startsWith("&&", i) || command.startsWith("||", i)) {
			segments.push(command.slice(start, i));
			i += 1;
			start = i + 1;
			continue;
		}
		if (ch === "|") {
			segments.push(command.slice(start, i));
			start = i + 1;
		}
	}
	if (quote) return undefined;
	segments.push(command.slice(start));
	return segments.map((segment) => segment.trim()).filter(Boolean);
}

const PYTHON_BINARY = /^python(?:3(?:\.\d+)?)?$/;
const PYTHON_SAFE_IMPORT_ROOTS = new Set([
	"json",
	"sqlite3",
	"re",
	"collections",
	"datetime",
	"itertools",
	"functools",
	"math",
	"pprint",
	"csv",
	"statistics",
	"textwrap",
	"base64",
	"hashlib",
	"string",
	"decimal",
	"fractions",
	"heapq",
	"bisect",
	"copy",
	"enum",
	"dataclasses",
	"typing",
	"unicodedata",
	"html",
]);
const PYTHON_SQLITE3_SAFE_ATTRS = new Set([
	"connect",
	"Row",
	"Error",
	"OperationalError",
	"DatabaseError",
	"ProgrammingError",
	"IntegrityError",
	"Warning",
	"version",
	"sqlite_version",
]);

function isPythonBinary(value: string): boolean {
	return PYTHON_BINARY.test(value);
}

/** Blank out Python strings/comments while preserving indices and newlines. */
function maskPython(code: string): { masked: string; malformed: boolean } {
	const out = code.split("");
	let i = 0;
	let malformed = false;
	while (i < code.length) {
		const ch = code[i] ?? "";
		if (ch === "#") {
			while (i < code.length && code[i] !== "\n") {
				out[i] = " ";
				i += 1;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			const triple = ch + ch + ch;
			const quote = code.startsWith(triple, i) ? triple : ch;
			let closed = false;
			for (let k = 0; k < quote.length; k += 1) out[i + k] = " ";
			i += quote.length;
			while (i < code.length) {
				if (code[i] === "\\" && i + 1 < code.length) {
					out[i] = " ";
					out[i + 1] = code[i + 1] === "\n" ? "\n" : " ";
					i += 2;
					continue;
				}
				if (code.startsWith(quote, i)) {
					for (let k = 0; k < quote.length; k += 1) out[i + k] = " ";
					i += quote.length;
					closed = true;
					break;
				}
				if (code[i] !== "\n") out[i] = " ";
				i += 1;
			}
			if (!closed) malformed = true;
			continue;
		}
		i += 1;
	}
	return { masked: out.join(""), malformed };
}

/** Read a top-level Python call's argument list starting at `(`. */
function extractPythonCallArgs(code: string, openParen: number): string[] | undefined {
	let i = openParen + 1;
	let depth = 0;
	let current = "";
	const args: string[] = [];
	let quote: string | null = null;
	while (i < code.length) {
		const ch = code[i] ?? "";
		if (quote) {
			if (ch === "\\" && i + 1 < code.length) {
				current += ch;
				current += code[i + 1] ?? "";
				i += 2;
				continue;
			}
			if (quote.length === 1 ? ch === quote : code.startsWith(quote, i)) {
				current += quote.length === 1 ? ch : quote;
				i += quote.length;
				quote = null;
				continue;
			}
			current += ch;
			i += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			const triple = ch + ch + ch;
			quote = code.startsWith(triple, i) ? triple : ch;
			current += quote;
			i += quote.length;
			continue;
		}
		if (ch === "#") {
			while (i < code.length && code[i] !== "\n") {
				current += code[i] ?? "";
				i += 1;
			}
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") {
			depth += 1;
			current += ch;
			i += 1;
			continue;
		}
		if (ch === ")" || ch === "]" || ch === "}") {
			if (ch === ")" && depth === 0) {
				const last = current.trim();
				if (last || args.length > 0) args.push(last);
				return args;
			}
			depth -= 1;
			current += ch;
			i += 1;
			continue;
		}
		if (ch === "," && depth === 0) {
			args.push(current.trim());
			current = "";
			i += 1;
			continue;
		}
		current += ch;
		i += 1;
	}
	return undefined;
}

function pythonStringLiteral(expr: string): string | undefined {
	const trimmed = expr.trim();
	const prefixMatch = /^([rRuUbB]*)(['"])([\s\S]*)$/.exec(trimmed);
	if (!prefixMatch) return undefined;
	const quote = prefixMatch[2] ?? "";
	const body = prefixMatch[3] ?? "";
	if (prefixMatch[1]?.length && prefixMatch[1].length > 1) return undefined;
	if (body.length < 2 || !body.endsWith(quote)) return undefined;
	const inner = body.slice(0, -1);
	if (inner.includes(quote)) return undefined;
	return inner;
}

function pythonReadOnlyModeLiteral(expr: string): boolean {
	const trimmed = expr.trim();
	const match = /^([rRuUbBtT]*)(['"])([rRbBtTuU]+)\2$/.exec(trimmed);
	if (!match) return false;
	const mode = match[3] ?? "";
	if (/[wax+]/.test(mode)) return false;
	return /[rR]/.test(mode);
}

function checkPythonOpenCalls(code: string, masked: string): string | undefined {
	const re = /\bopen\b/g;
	for (let match = re.exec(masked); match; match = re.exec(masked)) {
		const start = match.index;
		const previous = masked[start - 1] ?? "";
		if (previous && /[A-Za-z0-9_.]/.test(previous)) continue;
		let index = start + 4;
		while (index < masked.length && /\s/.test(masked[index] ?? "")) index += 1;
		if (masked[index] !== "(") return "open 仅允许直接调用";
		const args = extractPythonCallArgs(code, index);
		if (!args || args.length === 0) return "无法解析 open 调用";
		for (let argIndex = 0; argIndex < args.length; argIndex += 1) {
			const arg = args[argIndex]?.trim() ?? "";
			if (!arg) return "open 参数为空";
			const keyword = /^(mode|opener)\s*=\s*([\s\S]+)$/.exec(arg);
			if (keyword) {
				if (keyword[1] === "opener") return "open 不允许 opener 参数";
				if (!pythonReadOnlyModeLiteral(keyword[2] ?? "")) return "open 只允许只读模式";
				continue;
			}
			if (argIndex === 1 && !pythonReadOnlyModeLiteral(arg)) return "open 只允许只读模式";
			if (argIndex >= 7) return "open 位置参数过多";
		}
	}
	return undefined;
}

function checkPythonSqliteCalls(code: string, masked: string): string | undefined {
	const attrRe = /\bsqlite3\.([A-Za-z_][A-Za-z0-9_]*)/g;
	for (let attrMatch = attrRe.exec(masked); attrMatch; attrMatch = attrRe.exec(masked)) {
		const attr = attrMatch[1] ?? "";
		if (!PYTHON_SQLITE3_SAFE_ATTRS.has(attr)) return `sqlite3.${attr}`;
	}
	const connectRe = /\bsqlite3\s*\.\s*connect\b/g;
	for (let match = connectRe.exec(masked); match; match = connectRe.exec(masked)) {
		let index = connectRe.lastIndex;
		while (index < masked.length && /\s/.test(masked[index] ?? "")) index += 1;
		if (masked[index] !== "(") return "sqlite3.connect 必须直接调用";
		const args = extractPythonCallArgs(code, index);
		if (!args || args.length === 0) return "无法解析 sqlite3.connect";
		const uri = pythonStringLiteral(args[0] ?? "");
		if (!uri || !uri.startsWith("file:")) return "sqlite3.connect 需要只读 file: URI";
		const queryIndex = uri.indexOf("?");
		const query = queryIndex >= 0 ? uri.slice(queryIndex + 1) : "";
		if (!/(?:^|&)mode=ro(?:&|$)/.test(query)) return "sqlite3.connect 需要 mode=ro";
		const hasUriTrue = args.slice(1).some((arg) => /^uri\s*=\s*(?:True|1)$/.test(arg.trim()));
		if (!hasUriTrue) return "sqlite3.connect 需要 uri=True";
	}
	return undefined;
}

function classifyPythonCode(code: string): ShuiBashDecision {
	if (!code.trim()) return { safe: false, reason: "Python 脚本为空" };
	if (code.length > 20_000) return { safe: false, reason: "Python 脚本过长" };
	const { masked, malformed } = maskPython(code);
	if (malformed) return { safe: false, reason: "Python 脚本引号未闭合" };
	if (masked.includes("__")) return { safe: false, reason: "Python 脚本包含受限语法" };
	if (
		/\b(?:eval|exec|compile|input|breakpoint|getattr|setattr|delattr|globals|locals|vars|help|exit|quit|memoryview|super|object)\s*\(/.test(
			masked,
		)
	) {
		return { safe: false, reason: "Python 脚本调用了受限内置函数" };
	}
	for (const rawLine of masked.split(/\r?\n/)) {
		const line = rawLine.trim();
		const statement = /^(import|from)\s+(.+)$/.exec(line);
		if (!statement) continue;
		const kind = statement[1];
		const rest = (statement[2] ?? "").replace(/;.*$/, "").trim();
		if (kind === "from") {
			const match = /^([A-Za-z_][A-Za-z0-9_.]*)\s+import\b/.exec(rest);
			if (!match) return { safe: false, reason: "Python import 无法解析" };
			const root = (match[1] ?? "").split(".")[0] ?? "";
			if (root === "sqlite3") return { safe: false, reason: "sqlite3 只允许 import sqlite3" };
			if (!PYTHON_SAFE_IMPORT_ROOTS.has(root)) return { safe: false, reason: `Python import ${root}` };
			continue;
		}
		for (const part of rest.split(",")) {
			const item = part.trim();
			const match = /^([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(item);
			if (!match) return { safe: false, reason: "Python import 无法解析" };
			const root = (match[1] ?? "").split(".")[0] ?? "";
			if (root === "sqlite3" && match[2]) return { safe: false, reason: "sqlite3 不允许别名" };
			if (!PYTHON_SAFE_IMPORT_ROOTS.has(root)) return { safe: false, reason: `Python import ${root}` };
		}
	}
	const openIssue = checkPythonOpenCalls(code, masked);
	if (openIssue) return { safe: false, reason: openIssue };
	const sqliteIssue = checkPythonSqliteCalls(code, masked);
	if (sqliteIssue) return { safe: false, reason: sqliteIssue };
	if (/\b(?:attach|detach|vacuum|backup|restore|reindex)\b/i.test(code)) {
		return { safe: false, reason: "Python 脚本包含可能写入的 SQL/操作" };
	}
	if (
		/\b(?:insert\s+into|delete\s+from|update\s+[A-Za-z_]\w*\s+set|replace\s+into|create\s+(?:table|index|view|trigger)|drop\s+(?:table|index|view|trigger)|alter\s+table|pragma\s+[A-Za-z_]\w*\s*=)/i.test(
			code,
		)
	) {
		return { safe: false, reason: "Python 脚本包含可能写入的 SQL/操作" };
	}
	return { safe: true };
}

function classifyPythonTokens(tokens: ShellToken[]): ShuiBashDecision {
	const args = tokens.slice(1).map((token) => token.value);
	if (args.length === 2 && args[0] === "-c") return classifyPythonCode(args[1] ?? "");
	return { safe: false, reason: "Python 仅允许只读的 -c 或 heredoc 脚本" };
}

function checkPythonHeredoc(command: string, depth: number): ShuiBashDecision | undefined {
	// Support the common `cd <dir> && python3 - <<'EOF' ... EOF` form. The leading command is
	// validated separately so only an already-safe prefix can precede the read-only Python script.
	const header =
		/^(?:(?<prefix>(?:(?!<<)[^\n])+?)[ \t]*&&[ \t]*)?(?<py>python(?:3(?:\.\d+)?)?)[ \t]+(?:-[ \t]*)?<<-?[ \t]*(?<quote>['"])(?<delimiter>[A-Za-z_][A-Za-z0-9_]*)\k<quote>[ \t]*(?:(?:\d?>&\d|\d?>>?[ \t]*\/dev\/null)[ \t]*)*\r?\n/.exec(
			command,
		);
	if (!header) return undefined;
	const delimiter = header.groups?.delimiter ?? "";
	if (!delimiter) return undefined;
	const prefix = header.groups?.prefix;
	if (prefix !== undefined) {
		const prefixResult = checkBashCommandInternal(prefix.trim(), depth + 1);
		if (!prefixResult.safe) return { safe: false, reason: `heredoc 前置命令不安全：${prefixResult.reason ?? ""}` };
	}
	const rest = command.slice(header[0].length);
	const endWithNewline = new RegExp(`\r?\n[ \t]*${delimiter}[ \t]*\r?\n?$`).exec(rest);
	let code: string;
	if (endWithNewline) {
		code = rest.slice(0, endWithNewline.index);
	} else if (new RegExp(`^[ \t]*${delimiter}[ \t]*\r?\n?$`).test(rest)) {
		code = "";
	} else {
		return { safe: false, reason: "Python heredoc 结束标记不匹配" };
	}
	const result = classifyPythonCode(code);
	return result.safe ? { safe: true } : { safe: false, reason: `Python 脚本：${result.reason ?? "可能修改数据"}` };
}

function checkRedirection(segment: string): string | undefined {
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < segment.length; i += 1) {
		const ch = segment[i] ?? "";
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === ">" || ch === "<") {
			// Allow harmless /dev/null redirections, stderr merge (2>&1) and scratch /tmp output.
			const tail = segment.slice(i);
			const before = segment[i - 1] ?? "";
			const mergeFd = /^>&\d/.test(tail) && /\d/.test(before);
			const harmless = /^(?:\d?>>?|<)\s*\/dev\/null\b/.test(tail) || mergeFd;
			const tempTarget = /^\d?>>?\s*(\/tmp\/[A-Za-z0-9._/-]+)/.exec(tail);
			const tempAllowed = Boolean(tempTarget && !tempTarget[1]?.includes(".."));
			if (!harmless && !tempAllowed) return "输出重定向或输入重定向";
			const match = mergeFd ? /^>&\d/.exec(tail) : (/^(?:\d?>>?|<)\s*\/dev\/null\b/.exec(tail) ?? tempTarget);
			if (match) i += match[0].length - 1;
		}
	}
	return undefined;
}

function stripLeadingEnv(tokens: ShellToken[]): { tokens: ShellToken[]; reason?: string } {
	let index = 0;
	while (index < tokens.length) {
		const token = tokens[index];
		if (!token) break;
		const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(token.value);
		if (!match) break;
		if (!SAFE_ENV_VARS.has(match[1] ?? "")) return { tokens: [], reason: `环境变量赋值 ${match[1]}` };
		index += 1;
	}
	return { tokens: tokens.slice(index) };
}

function commandAfterWrappers(tokens: ShellToken[]): { tokens: ShellToken[]; reason?: string } {
	let current = tokens;
	for (;;) {
		const { tokens: stripped, reason } = stripLeadingEnv(current);
		if (reason) return { tokens: [], reason };
		current = stripped;
		const first = current[0]?.value ?? "";
		if (first === "sudo" || first === "doas" || first === "su" || first === "eval" || first === "exec") {
			return { tokens: [], reason: `提权/执行包装命令 ${first}` };
		}
		if (first === "timeout") {
			let index = 1;
			while (index < current.length) {
				const token = current[index]?.value ?? "";
				if (token === "-s" || token === "--signal" || token === "-k" || token === "--kill-after") {
					index += 2;
					continue;
				}
				if (token.startsWith("-")) {
					index += 1;
					continue;
				}
				index += 1; // duration
				break;
			}
			if (index >= current.length) return { tokens: [], reason: "timeout 缺少命令" };
			current = current.slice(index);
			continue;
		}
		if (first === "nice" || first === "ionice" || first === "stdbuf") {
			let index = 1;
			while (index < current.length && (current[index]?.value ?? "").startsWith("-")) {
				const token = current[index]?.value ?? "";
				if (["-n", "-c", "-p", "-i", "-o", "-e"].includes(token)) index += 2;
				else index += 1;
			}
			if (index >= current.length) return { tokens: [], reason: `${first} 缺少命令` };
			current = current.slice(index);
			continue;
		}
		return { tokens: current };
	}
}

function safeSql(sql: string): boolean {
	const trimmed = sql.trim();
	if (!SAFE_READONLY_SQL.test(trimmed)) return false;
	if (SQL_WRITE_PATTERN.test(trimmed.replace(/;\s*$/, ""))) return false;
	return true;
}

function extractOptionValue(tokens: ShellToken[], names: readonly string[]): string[] {
	const values: string[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const value = tokens[i]?.value ?? "";
		if (names.includes(value)) {
			const next = tokens[i + 1]?.value;
			if (next !== undefined) values.push(next);
			i += 1;
			continue;
		}
		for (const name of names) {
			if (value.startsWith(`${name}=`)) values.push(value.slice(name.length + 1));
		}
	}
	return values;
}

function hasAnyFlag(tokens: ShellToken[], flags: readonly string[]): string | undefined {
	for (const token of tokens) {
		const value = token.value;
		if (flags.includes(value)) return value;
		for (const flag of flags) {
			if (flag.startsWith("--") && value.startsWith(`${flag}=`)) return flag;
		}
	}
	return undefined;
}

function subcommandAfter(
	tokens: ShellToken[],
	skipOptions: { withValue?: readonly string[] } = {},
):
	| {
			index: number;
			value: string;
	  }
	| undefined {
	let index = 1;
	while (index < tokens.length) {
		const value = tokens[index]?.value ?? "";
		if (!value.startsWith("-")) return { index, value };
		if (skipOptions.withValue?.includes(value)) index += 2;
		else index += 1;
	}
	return undefined;
}

function checkSsh(tokens: ShellToken[]): string | undefined {
	const withValue = new Set([
		"-p",
		"-i",
		"-l",
		"-o",
		"-F",
		"-J",
		"-L",
		"-R",
		"-D",
		"-b",
		"-c",
		"-E",
		"-e",
		"-I",
		"-m",
		"-O",
		"-Q",
		"-S",
		"-W",
		"-w",
	]);
	let index = 1;
	while (index < tokens.length) {
		const value = tokens[index]?.value ?? "";
		if (!value.startsWith("-")) break;
		if (value === "-o" || value === "-F" || value === "-E" || value === "-S" || value === "-J") {
			const optionValue = tokens[index + 1]?.value ?? "";
			if (value === "-o" && /(?:ProxyCommand|LocalCommand|RemoteCommand)/i.test(optionValue)) {
				return "ssh -o 含执行类配置";
			}
			index += 2;
			continue;
		}
		if (withValue.has(value)) index += 2;
		else index += 1;
	}
	if (index >= tokens.length) return "ssh 缺少目标主机";
	const host = tokens[index]?.value ?? "";
	if (host.startsWith("-") || !host) return "ssh 目标无效";
	const remoteTokens = tokens.slice(index + 1);
	if (remoteTokens.length === 0) return "交互式 ssh 会话";
	const remote = remoteTokens.map((token) => token.value).join(" ");
	return checkBashCommand(remote).safe ? undefined : `ssh 远端命令不是只读操作：${remote}`;
}

function isSafeFind(tokens: ShellToken[]): string | undefined {
	for (const token of tokens) {
		const value = token.value;
		if (
			value === "-delete" ||
			value === "-exec" ||
			value === "-execdir" ||
			value === "-ok" ||
			value === "-okdir" ||
			value.startsWith("-fprint") ||
			value === "-fls"
		) {
			return `find ${value}`;
		}
	}
	return undefined;
}

function hasShortFlagWithChar(tokens: ShellToken[], chars: string): string | undefined {
	for (const token of tokens) {
		const value = token.value;
		if (!value.startsWith("-") || value.startsWith("--") || value.length < 2) continue;
		if ([...value.slice(1)].some((ch) => chars.includes(ch))) return value;
	}
	return undefined;
}

function isSafeTail(tokens: ShellToken[]): string | undefined {
	const follow = hasAnyFlag(tokens, ["-f", "-F", "--follow"]) ?? hasShortFlagWithChar(tokens, "fF");
	if (follow) return "tail 持续跟踪输出";
	return undefined;
}

function isSafeJournalctl(tokens: ShellToken[]): string | undefined {
	const follow = hasAnyFlag(tokens, ["-f", "--follow"]) ?? hasShortFlagWithChar(tokens, "f");
	if (follow) return "journalctl 持续跟踪输出";
	const mutating = tokens.find(
		(token) =>
			token.value.startsWith("--vacuum") ||
			["--rotate", "--flush", "--sync", "--relinquish-var", "--smart-relinquish-var", "--setup-keys"].includes(
				token.value,
			),
	);
	if (mutating) return `journalctl ${mutating.value}`;
	return undefined;
}

function isSafeGrep(tokens: ShellToken[]): string | undefined {
	if (tokens.some((token) => token.value === "--pre" || token.value.startsWith("--pre="))) {
		return "grep --pre 会执行外部命令";
	}
	return undefined;
}

function isSafeCurl(tokens: ShellToken[]): string | undefined {
	if (tokens.length === 1) return "curl 缺少 URL";
	const riskyShort = hasShortFlagWithChar(tokens, "oOdFTcK");
	if (riskyShort) return `curl 参数 ${riskyShort}`;
	const risky = new Set([
		"-o",
		"--output",
		"-O",
		"--remote-name",
		"--remote-name-all",
		"-d",
		"--data",
		"--data-raw",
		"--data-binary",
		"--data-urlencode",
		"--data-ascii",
		"-F",
		"--form",
		"--form-string",
		"-T",
		"--upload-file",
		"-c",
		"--cookie-jar",
		"-K",
		"--config",
		"--libcurl",
		"--trace",
		"--trace-ascii",
		"--stderr",
	]);
	for (let i = 1; i < tokens.length; i += 1) {
		const value = tokens[i]?.value ?? "";
		if (risky.has(value) || value.startsWith("--output=") || value.startsWith("--data")) {
			return `curl 参数 ${value}`;
		}
		if (value === "-X" || value === "--request") {
			const method = (tokens[i + 1]?.value ?? "").toUpperCase();
			if (method !== "GET" && method !== "HEAD") return `curl 请求方法 ${method || "-X"}`;
			i += 1;
		}
		if (value.startsWith("-X") && value.length > 2) {
			const method = value.slice(2).toUpperCase();
			if (method !== "GET" && method !== "HEAD") return `curl 请求方法 ${method}`;
		}
		if (value.startsWith("--request=")) {
			const method = value.slice("--request=".length).toUpperCase();
			if (method !== "GET" && method !== "HEAD") return `curl 请求方法 ${method}`;
		}
	}
	return undefined;
}

function isSafeGit(tokens: ShellToken[]): string | undefined {
	let index = 1;
	while (index < tokens.length) {
		const value = tokens[index]?.value ?? "";
		if (value === "-c") return "git -c 可覆盖配置/引入命令";
		if (value === "-C" || value === "--git-dir" || value === "--work-tree") {
			index += 2;
			continue;
		}
		if (value.startsWith("-")) {
			index += 1;
			continue;
		}
		break;
	}
	const sub = tokens[index]?.value ?? "";
	const rest = tokens.slice(index + 1);
	if (!sub) return "git 缺少子命令";
	const dangerous = rest.find(
		(token) =>
			token.value === "-O" ||
			token.value.startsWith("--output") ||
			["--open-files-in-pager", "--ext-diff", "--textconv", "--exec", "--exec-path"].includes(token.value),
	);
	if (dangerous) return `git 危险参数 ${dangerous.value}`;
	const safe = new Set([
		"status",
		"log",
		"diff",
		"show",
		"rev-parse",
		"ls-files",
		"grep",
		"blame",
		"describe",
		"shortlog",
		"reflog",
	]);
	if (safe.has(sub)) return undefined;
	if (sub === "branch") {
		const risky = hasAnyFlag(rest, [
			"-d",
			"-D",
			"--delete",
			"-m",
			"-M",
			"--move",
			"-c",
			"-C",
			"--copy",
			"--edit-description",
			"-u",
			"--set-upstream-to",
		]);
		return risky ? `git branch ${risky}` : undefined;
	}
	if (sub === "remote") {
		const positional = rest.filter((token) => !token.value.startsWith("-"));
		if (positional.length === 0) return undefined;
		return "git remote 修改操作";
	}
	if (sub === "tag") {
		const positional = rest.filter((token) => !token.value.startsWith("-"));
		if (positional.length === 0) return undefined;
		return "git tag 修改操作";
	}
	if (sub === "stash") {
		return rest[0]?.value === "list" ? undefined : "git stash 修改操作";
	}
	if (sub === "config") {
		const hasWrite = hasAnyFlag(rest, [
			"--unset",
			"--unset-all",
			"--add",
			"--replace-all",
			"--rename-section",
			"--remove-section",
		]);
		if (hasWrite) return `git config ${hasWrite}`;
		return hasAnyFlag(rest, ["--get", "--get-all", "--get-regexp", "--list", "-l"]) ? undefined : "git config 写入";
	}
	return `git ${sub} 可能修改仓库`;
}

function isSafeSystemctl(tokens: ShellToken[]): string | undefined {
	const sub = subcommandAfter(tokens);
	if (!sub) return undefined;
	const safe = new Set([
		"status",
		"is-active",
		"is-enabled",
		"is-failed",
		"list-units",
		"list-unit-files",
		"list-timers",
		"list-sockets",
		"list-dependencies",
		"show",
		"cat",
		"help",
		"get-default",
		"list-jobs",
	]);
	if (safe.has(sub.value)) return undefined;
	if (sub.value === "--failed" || sub.value === "--version") return undefined;
	return `systemctl ${sub.value}`;
}

function isSafeDockerLike(tokens: ShellToken[], name: string): string | undefined {
	const sub = subcommandAfter(tokens);
	if (!sub) return undefined;
	const aliases: Record<string, readonly string[]> = {
		container: ["ls", "ps", "inspect", "logs", "top", "port", "diff", "stats"],
		image: ["ls", "inspect", "history"],
		volume: ["ls", "inspect"],
		network: ["ls", "inspect"],
	};
	const readCommands = new Set([
		"ps",
		"images",
		"image",
		"logs",
		"inspect",
		"version",
		"info",
		"top",
		"port",
		"diff",
		"container",
		"volume",
		"network",
	]);
	if (!readCommands.has(sub.value)) return `${name} ${sub.value}`;
	if (sub.value === "logs" || sub.value === "stats") {
		const follow =
			hasAnyFlag(tokens.slice(sub.index + 1), ["-f", "--follow"]) ??
			hasShortFlagWithChar(tokens.slice(sub.index + 1), "f");
		if (follow) return `${name} ${sub.value} 持续跟踪`;
		if (sub.value === "stats" && !hasAnyFlag(tokens.slice(sub.index + 1), ["--no-stream"])) {
			return `${name} stats 持续输出`;
		}
	}
	if (aliases[sub.value]) {
		const second = subcommandAfter([tokens[0] as ShellToken, ...tokens.slice(sub.index + 1)]);
		if (!second) return undefined;
		if (!aliases[sub.value]?.includes(second.value)) return `${name} ${sub.value} ${second.value}`;
		if (second.value === "logs") {
			const follow = hasAnyFlag(tokens.slice(second.index + 1), ["-f", "--follow"]);
			if (follow) return `${name} logs 持续跟踪`;
		}
		if (second.value === "stats" && !hasAnyFlag(tokens.slice(second.index + 1), ["--no-stream"])) {
			return `${name} stats 持续输出`;
		}
	}
	return undefined;
}

function isSafeKubectl(tokens: ShellToken[]): string | undefined {
	const sub = subcommandAfter(tokens);
	if (!sub) return undefined;
	const safe = new Set(["get", "describe", "logs", "top", "version", "cluster-info", "api-resources", "explain"]);
	if (!safe.has(sub.value)) return `kubectl ${sub.value}`;
	if (sub.value === "logs") {
		const follow =
			hasAnyFlag(tokens.slice(sub.index + 1), ["-f", "--follow"]) ??
			hasShortFlagWithChar(tokens.slice(sub.index + 1), "f");
		if (follow) return "kubectl logs 持续跟踪";
	}
	return undefined;
}

function isSafeIp(tokens: ShellToken[]): string | undefined {
	const rest = tokens.slice(1).filter((token) => !token.value.startsWith("-"));
	if (rest.length === 0) return undefined;
	const mutating = new Set(["add", "del", "delete", "set", "change", "flush", "replace", "append", "prepend"]);
	if (rest.some((token) => mutating.has(token.value))) return "ip 修改网络配置";
	return undefined;
}

function isTonBinary(value: string): boolean {
	if (value === "ton" || value === "~/bin/ton") return true;
	return /^\/home\/[A-Za-z0-9._-]+\/(?:\.local\/(?:bin|share\/ton-app)\/ton|bin\/ton)$/.test(value);
}

function checkInternalMailArgs(args: string[]): string | undefined {
	let hasTo = false;
	let count = 0;
	for (let index = 0; index < args.length; index += 1) {
		const value = args[index] ?? "";
		const match = /^--(to|cc|bcc)(?:=(.*))?$/.exec(value);
		if (!match) continue;
		const key = match[1] ?? "";
		let list = match[2];
		if (list === undefined) {
			list = args[index + 1] ?? "";
			index += 1;
		}
		if (key === "to") hasTo = true;
		if (!list.trim()) return `mail --${key} 缺少地址`;
		for (const address of list
			.split(",")
			.map((entry) => entry.trim())
			.filter(Boolean)) {
			if (!/^[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)*opennews\.com\.cn$/i.test(address)) {
				return `邮件收件人 ${address} 不在公司内部`;
			}
			count += 1;
		}
	}
	if (!hasTo || count === 0) return "mail send 缺少内部收件人";
	return undefined;
}

function isSafeTon(tokens: ShellToken[]): string | undefined {
	const rest = tokens.slice(1).map((token) => token.value);
	if (rest.length === 0) return "ton 非只读命令";
	if (rest[0] === "help" || rest[0] === "--help" || rest[0] === "-h") return undefined;
	if (rest.length === 1 && (rest[0] === "--version" || rest[0] === "-v")) return undefined;
	if (rest.includes("--help") || rest.includes("-h")) return undefined;
	if (rest[0] === "kb") {
		return rest[1] === "status" || rest[1] === "search" ? undefined : "ton kb 非只读子命令";
	}
	if (rest[0] === "assistant") {
		const sub = rest[1] ?? "";
		if (sub === "chat") {
			const action = rest[2] ?? "";
			return ["history", "search", "read", "unread", "archived"].includes(action)
				? undefined
				: "ton assistant chat 写操作";
		}
		if (sub === "mail") {
			const action = rest[2] ?? "";
			if (action === "" || action === "help" || action === "--help" || action === "-h") return undefined;
			if (["accounts", "list", "sent", "verify"].includes(action)) return undefined;
			if (action === "send") return checkInternalMailArgs(rest.slice(3));
			return "ton assistant mail 写操作";
		}
		// Self-state commands (memory/review/consolidation/snapshots) are Shui's own state and
		// equivalent to the already-safe shui_update_self / shui_remember tools.
		if (sub === "self") return undefined;
		if (sub === "profile")
			return ["show", "status", "history"].includes(rest[2] ?? "") || rest[2] === undefined
				? undefined
				: "ton assistant profile 写操作";
		if (sub === "moment")
			return ["show", "history", "replies", "image"].includes(rest[2] ?? "") || rest[2] === undefined
				? undefined
				: "ton assistant moment 写操作";
		if (sub === "support-mcp")
			return ["show", "status", "traces"].includes(rest[2] ?? "") || rest[2] === undefined
				? undefined
				: "ton assistant support-mcp 写操作";
		if (sub === "web")
			return ["show", "status", "devices"].includes(rest[2] ?? "") || rest[2] === undefined
				? undefined
				: "ton assistant web 写操作";
		if (sub === "identity")
			return rest[2] === "show" || rest[2] === undefined ? undefined : "ton assistant identity 写操作";
		if (sub === "models")
			return rest[2] === "show" || rest[2] === undefined ? undefined : "ton assistant models 写操作";
		if (sub === "settings") return rest[2] === "set" ? "ton assistant settings set" : undefined;
		if (sub === "followup") return rest[2] === "next" ? "ton assistant followup next" : undefined;
		if (sub === "chase") {
			const action = rest[2] ?? "list";
			return action === "list" || action === "draft" ? undefined : "ton assistant chase 写操作";
		}
		if (SAFE_TON_ASSISTANT_SUBCOMMANDS.has(sub)) return undefined;
		return `ton assistant ${sub} 写操作`;
	}
	if (rest[0] === "collector") {
		const action = rest[1] ?? "";
		if (action === "" || action === "help" || action === "--help" || action === "-h") return undefined;
		return action === "status" || action === "logs" ? undefined : "ton collector 写操作";
	}
	if (rest[0] === "schedule") return rest[1] === "list" ? undefined : "ton schedule 写操作";
	return "ton 非只读命令";
}

function classifyCommandTokens(rawTokens: ShellToken[]): ShuiBashDecision {
	const { tokens, reason } = commandAfterWrappers(rawTokens);
	if (reason) return { safe: false, reason };
	if (tokens.length === 0) return { safe: true };
	const base = tokens[0]?.value ?? "";
	if (!base) return { safe: true };
	if (isPythonBinary(base)) {
		return classifyPythonTokens(tokens);
	}
	if (base === "sqlite3") {
		const bad = isSafeSqlite3(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "find") {
		const bad = isSafeFind(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "tail") {
		const bad = isSafeTail(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "journalctl") {
		const bad = isSafeJournalctl(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "grep" || base === "egrep" || base === "fgrep" || base === "rg") {
		const bad = isSafeGrep(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "sed") {
		const inPlace =
			hasAnyFlag(tokens, ["-i", "--in-place"]) ??
			hasShortFlagWithChar(tokens, "i") ??
			tokens.find((token) => token.value.startsWith("--in-place="));
		if (inPlace) {
			return { safe: false, reason: "sed 原地修改" };
		}
		return { safe: true };
	}
	if (base === "awk" || base === "gawk" || base === "mawk") {
		return { safe: false, reason: "awk 脚本可执行外部命令" };
	}
	if (base === "ssh") {
		const bad = checkSsh(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "curl") {
		const bad = isSafeCurl(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "git") {
		const bad = isSafeGit(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "systemctl") {
		const bad = isSafeSystemctl(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "service") {
		const rest = tokens.slice(1).map((token) => token.value);
		if (rest.includes("--status-all") || rest.at(-1) === "status") return { safe: true };
		return { safe: false, reason: "service 修改服务" };
	}
	if (base === "docker" || base === "podman") {
		const bad = isSafeDockerLike(tokens, base);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "kubectl") {
		const bad = isSafeKubectl(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "ip") {
		const bad = isSafeIp(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "hostname") {
		const positional = tokens.slice(1).filter((token) => !token.value.startsWith("-"));
		return positional.length > 0 ? { safe: false, reason: "hostname 修改主机名" } : { safe: true };
	}
	if (base === "mount") {
		const positional = tokens.slice(1).filter((token) => !token.value.startsWith("-"));
		return positional.length > 0 ? { safe: false, reason: "mount 修改挂载" } : { safe: true };
	}
	if (base === "date") {
		return hasAnyFlag(tokens, ["-s", "--set"]) ? { safe: false, reason: "date 修改时间" } : { safe: true };
	}
	if (base === "timedatectl" || base === "hostnamectl" || base === "localectl") {
		const sub = subcommandAfter(tokens)?.value ?? "";
		return sub && sub !== "status" && sub !== "show" && sub !== "list-timezones"
			? { safe: false, reason: `${base} ${sub}` }
			: { safe: true };
	}
	if (base === "crontab") {
		return hasAnyFlag(tokens, ["-l"]) || tokens.some((token) => token.value === "-l")
			? { safe: true }
			: { safe: false, reason: "crontab 修改" };
	}
	if (base === "mysql" || base === "mariadb") {
		const sqls = extractOptionValue(tokens, ["-e", "--execute"]);
		if (sqls.length === 0 || sqls.some((sql) => !safeSql(sql))) {
			return { safe: false, reason: "mysql 非只读命令" };
		}
		if (hasAnyFlag(tokens, ["--tee", "-T", "--tab"])) return { safe: false, reason: "mysql 输出文件参数" };
		return { safe: true };
	}
	if (base === "psql") {
		if (hasAnyFlag(tokens, ["-f", "--file", "-o", "--output"])) {
			return { safe: false, reason: "psql 文件参数" };
		}
		const sqls = extractOptionValue(tokens, ["-c", "--command"]);
		if (sqls.length === 0 || sqls.some((sql) => !safeSql(sql))) {
			return { safe: false, reason: "psql 非只读命令" };
		}
		return { safe: true };
	}
	if (base === "redis-cli") {
		if (hasAnyFlag(tokens, ["--rdb", "--pipe"])) return { safe: false, reason: "redis-cli 输出文件/管道" };
		const words = tokens.slice(1).map((token) => token.value.toLowerCase());
		const command = words.find((value) => !value.startsWith("-"));
		const safeRedis = new Set([
			"get",
			"mget",
			"keys",
			"scan",
			"info",
			"llen",
			"lrange",
			"smembers",
			"hgetall",
			"type",
			"ttl",
			"pttl",
			"dbsize",
			"ping",
			"exists",
			"strlen",
			"zrange",
			"zcard",
		]);
		return command && safeRedis.has(command) ? { safe: true } : { safe: false, reason: `redis-cli ${command ?? ""}` };
	}
	if (isTonBinary(base)) {
		const bad = isSafeTon(tokens);
		return bad ? { safe: false, reason: bad } : { safe: true };
	}
	if (base === "npm" || base === "pnpm" || base === "yarn" || base === "npx") {
		const sub = subcommandAfter(tokens)?.value ?? "";
		const safe = new Set(["ls", "list", "view", "info", "outdated", "root", "bin", "why"]);
		if (safe.has(sub)) return { safe: true };
		const rest = tokens.slice(1).map((token) => token.value);
		if (rest.includes("--version") || rest.includes("-v")) return { safe: true };
		if (sub === "config" && ["get", "list"].includes(rest[rest.indexOf("config") + 1] ?? "")) return { safe: true };
		return { safe: false, reason: `${base} ${sub}` };
	}
	if (base === "node" || base === "bun" || base === "deno") {
		const rest = tokens.slice(1).map((token) => token.value);
		if (rest.length > 0 && rest.every((value) => value === "--version" || value === "-v" || value === "-V"))
			return { safe: true };
		return { safe: false, reason: `${base} 脚本/运行环境` };
	}
	if (base === "python" || base.startsWith("python3") || base === "perl" || base === "ruby" || base === "php") {
		const rest = tokens.slice(1).map((token) => token.value);
		if (rest.length > 0 && rest.every((value) => value === "--version" || value === "-V" || value === "-v"))
			return { safe: true };
		return { safe: false, reason: `${base} 脚本` };
	}
	if (
		base === "env" ||
		base === "xargs" ||
		base === "tee" ||
		base === "sh" ||
		base === "bash" ||
		base === "zsh" ||
		base === "dash"
	) {
		return { safe: false, reason: `${base} 可执行任意操作` };
	}
	if (base === "command") {
		const rest = tokens.slice(1);
		if (rest.length === 0) return { safe: false, reason: "command 缺少子命令" };
		return classifyCommandTokens(rest);
	}
	if (base === "sort") {
		const output =
			hasAnyFlag(tokens, ["-o", "--output"]) ?? tokens.find((token) => token.value.startsWith("--output="));
		if (output) return { safe: false, reason: "sort 输出到文件" };
		return { safe: true };
	}
	if (base === "uniq") {
		let positional = 0;
		for (let i = 1; i < tokens.length; i += 1) {
			const value = tokens[i]?.value ?? "";
			if (["-f", "-s", "-w"].includes(value)) {
				i += 1;
				continue;
			}
			if (value.startsWith("-")) continue;
			positional += 1;
		}
		return positional > 1 ? { safe: false, reason: "uniq 输出到文件" } : { safe: true };
	}
	if (base === "xxd") {
		const positional = tokens.slice(1).filter((token) => !token.value.startsWith("-")).length;
		return positional > 1 ? { safe: false, reason: "xxd 输出到文件" } : { safe: true };
	}
	if (base === "tree") {
		const output = hasAnyFlag(tokens, ["-o", "--output"]);
		return output ? { safe: false, reason: "tree 输出到文件" } : { safe: true };
	}
	if (base === "route") {
		const positional = tokens.slice(1).filter((token) => !token.value.startsWith("-"));
		return positional.length > 0 ? { safe: false, reason: "route 修改路由表" } : { safe: true };
	}
	if (base === "ifconfig") {
		const positional = tokens.slice(1).filter((token) => !token.value.startsWith("-"));
		return positional.length > 1 ? { safe: false, reason: "ifconfig 修改网卡配置" } : { safe: true };
	}
	if (base === "ss") {
		if (hasAnyFlag(tokens, ["-K", "--kill"])) return { safe: false, reason: "ss 终止连接" };
		return { safe: true };
	}
	if (base === "dmesg") {
		if (hasAnyFlag(tokens, ["-C", "-c", "--clear", "--read-clear"])) {
			return { safe: false, reason: "dmesg 清空环形缓冲区" };
		}
		return { safe: true };
	}
	if (SAFE_SIMPLE_COMMANDS.has(base)) {
		if (
			base === "top" ||
			base === "htop" ||
			base === "less" ||
			base === "more" ||
			base === "vi" ||
			base === "vim" ||
			base === "nano"
		) {
			return { safe: false, reason: `${base} 交互式/可能修改` };
		}
		if (base === "rsync" || base === "scp" || base === "sftp") return { safe: false, reason: `${base} 文件传输` };
		return { safe: true };
	}
	return { safe: false, reason: `命令 ${base} 不在只读白名单` };
}

function expandLocalPath(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return resolve(path);
}

function isSafeSqlite3(tokens: ShellToken[]): string | undefined {
	const args = tokens.slice(1).map((token) => token.value);
	if (args.length === 1 && ["-version", "--version", "-help", "--help"].includes(args[0] ?? "")) return undefined;
	let index = 0;
	let dbPath = "";
	const commands: string[] = [];
	const flagOptions = new Set([
		"-readonly",
		"-header",
		"-noheader",
		"-column",
		"-line",
		"-list",
		"-csv",
		"-batch",
		"-bail",
		"-echo",
		"-nonewline",
		"-ascii",
		"-html",
		"-quote",
		"-stats",
	]);
	while (index < args.length) {
		const arg = args[index] ?? "";
		if (!dbPath && arg.startsWith("-")) {
			if (flagOptions.has(arg)) {
				index += 1;
				continue;
			}
			if (arg === "-separator" || arg === "-nullvalue") {
				if (index + 1 >= args.length) return `sqlite3 参数 ${arg} 缺少值`;
				index += 2;
				continue;
			}
			return `sqlite3 参数 ${arg}`;
		}
		if (!dbPath) {
			dbPath = arg;
			index += 1;
			continue;
		}
		commands.push(arg);
		index += 1;
	}
	if (!dbPath) return "sqlite3 缺少数据库路径";
	if (dbPath !== ":memory:" && (dbPath.startsWith("/") || dbPath.startsWith("~"))) {
		if (!existsSync(expandLocalPath(dbPath))) return "sqlite3 数据库文件不存在";
	}
	if (commands.length === 0) return "sqlite3 缺少只读命令";
	const safeDots = new Set([
		".tables",
		".schema",
		".indexes",
		".databases",
		".dump",
		".fullschema",
		".help",
		".show",
		".mode",
		".headers",
		".width",
		".nullvalue",
		".separator",
		".timeout",
		".timer",
		".changes",
		".stats",
		".eqp",
		".explain",
	]);
	for (const command of commands) {
		const trimmed = command.trim();
		if (!trimmed || /^\d?>&\d$/.test(trimmed) || /^\d?>>?\/dev\/null$/.test(trimmed)) continue;
		if (trimmed.startsWith(".")) {
			const dot = (/^\.[A-Za-z]+/.exec(trimmed)?.[0] ?? "").toLowerCase();
			if (!safeDots.has(dot)) return `sqlite3 命令 ${dot || trimmed}`;
			continue;
		}
		const readOnlyPragma = /^pragma\s+[A-Za-z_][A-Za-z0-9_.]*\s*(?:\([^;=]*\))?$/i.test(trimmed);
		if (!safeSql(trimmed) && !readOnlyPragma) return "sqlite3 非只读 SQL";
	}
	return undefined;
}

function checkTempHeredocWrite(command: string): ShuiBashDecision | undefined {
	const match =
		/^cat[ \t]+>[ \t]*(\/tmp\/[A-Za-z0-9._/-]+)[ \t]+<<-?[ \t]*(['"])([A-Za-z_][A-Za-z0-9_]*)\2[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\3[ \t]*\r?\n?$/.exec(
			command,
		);
	if (!match) return undefined;
	const path = match[1] ?? "";
	if (path.endsWith("/") || path.includes("..")) return { safe: false, reason: "临时文件路径不安全" };
	return { safe: true };
}

function extractCommandSubstitution(input: string, start: number): { content: string; end: number } | undefined {
	let depth = 0;
	let quote: "'" | '"' | null = null;
	let i = start;
	while (i < input.length) {
		const ch = input[i] ?? "";
		if (quote === "'") {
			if (ch === "'") quote = null;
			i += 1;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && i + 1 < input.length) {
				i += 2;
				continue;
			}
			if (ch === '"') quote = null;
			i += 1;
			continue;
		}
		if (ch === "\\" && i + 1 < input.length) {
			i += 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			i += 1;
			continue;
		}
		if (ch === "(") {
			depth += 1;
			i += 1;
			continue;
		}
		if (ch === ")") {
			if (depth === 0) return { content: input.slice(start, i), end: i + 1 };
			depth -= 1;
			i += 1;
			continue;
		}
		i += 1;
	}
	return undefined;
}

function sanitizeCommandSubstitutions(
	input: string,
	depth: number,
): { ok: true; command: string } | { ok: false; reason: string } {
	if (depth > 4) return { ok: false, reason: "命令替换嵌套过深" };
	let out = "";
	let quote: "'" | '"' | null = null;
	let i = 0;
	while (i < input.length) {
		const ch = input[i] ?? "";
		if (quote === "'") {
			out += ch;
			if (ch === "'") quote = null;
			i += 1;
			continue;
		}
		if (ch === "\\" && i + 1 < input.length) {
			out += ch + (input[i + 1] ?? "");
			i += 2;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
				out += ch;
				i += 1;
				continue;
			}
			if (ch === "$" && input[i + 1] === "(") {
				const inner = extractCommandSubstitution(input, i + 2);
				if (!inner) return { ok: false, reason: "未闭合的命令替换" };
				const result = checkBashCommandInternal(inner.content, depth + 1);
				if (!result.safe) return { ok: false, reason: `命令替换不安全：${result.reason ?? ""}` };
				out += "__SAFE_SUBST__";
				i = inner.end;
				continue;
			}
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "$" && input[i + 1] === "(") {
			const inner = extractCommandSubstitution(input, i + 2);
			if (!inner) return { ok: false, reason: "未闭合的命令替换" };
			const result = checkBashCommandInternal(inner.content, depth + 1);
			if (!result.safe) return { ok: false, reason: `命令替换不安全：${result.reason ?? ""}` };
			out += "__SAFE_SUBST__";
			i = inner.end;
			continue;
		}
		out += ch;
		i += 1;
	}
	return { ok: true, command: out };
}

function sanitizeForLoops(input: string, depth: number): { ok: true; command: string } | { ok: false; reason: string } {
	const pattern =
		/(^|[;\n])([ \t]*for[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+in[ \t\n]+([\s\S]+?)[ \t]*[;\n][ \t]*do[ \t\n]+([\s\S]+?)[ \t]*[;\n][ \t]*done[ \t]*)(?=$|[;\n])/;
	let current = input;
	for (let count = 0; count < 20; count += 1) {
		const match = pattern.exec(current);
		if (!match) return { ok: true, command: current };
		const variable = match[3] ?? "";
		const list = (match[4] ?? "").trim();
		const bodySource = (match[5] ?? "").trim();
		if (!list || !bodySource) return { ok: false, reason: "for 循环不完整" };
		const words = list.split(/\s+/).filter(Boolean);
		if (words.length === 0 || words.length > 100) return { ok: false, reason: "for 循环列表过多" };
		for (const word of words) {
			if (/[;&|`<>()$"'\\]/.test(word)) return { ok: false, reason: "for 循环列表包含危险字符" };
		}
		const variablePattern = new RegExp(`\\$\\{${variable}\\}|\\$${variable}(?![A-Za-z0-9_])`, "g");
		const body = bodySource.replace(variablePattern, "__LOOPVAR__");
		const result = checkBashCommandInternal(body, depth + 1);
		if (!result.safe) return { ok: false, reason: `for 循环体不安全：${result.reason ?? ""}` };
		const separator = match[1] ?? "";
		current = `${current.slice(0, match.index)}${separator}true${current.slice(match.index + match[0].length)}`;
	}
	return { ok: false, reason: "for 循环过多" };
}

function checkBashCommandInternal(command: string, depth: number): ShuiBashDecision {
	const trimmed = command.trim();
	if (!trimmed) return { safe: false, reason: "空命令" };
	if (trimmed.includes("\0")) return { safe: false, reason: "命令包含非法字符" };
	const critical = checkCriticalDangerCommand(trimmed);
	if (critical) return { safe: false, reason: critical, critical: true };
	const tempHeredoc = checkTempHeredocWrite(trimmed);
	if (tempHeredoc) return tempHeredoc;
	const pythonHeredoc = checkPythonHeredoc(trimmed, depth);
	if (pythonHeredoc) return pythonHeredoc;
	const sanitized = sanitizeCommandSubstitutions(trimmed, depth);
	if (!sanitized.ok) return { safe: false, reason: sanitized.reason };
	const loops = sanitizeForLoops(sanitized.command, depth);
	if (!loops.ok) return { safe: false, reason: loops.reason };
	const segments = splitShell(loops.command);
	if (!segments) return { safe: false, reason: "命令含命令替换、子shell或未闭合引号" };
	for (const segment of segments) {
		const redirect = checkRedirection(segment);
		if (redirect) return { safe: false, reason: redirect };
		const parsed = parseShellSegment(segment);
		if (!parsed) return { safe: false, reason: "无法安全解析命令" };
		const tokens: ShellToken[] = [];
		for (let index = 0; index < parsed.tokens.length; index += 1) {
			const token = parsed.tokens[index];
			if (!token) continue;
			if (!token.quoted && /^(?:\d?>>?|<|>&)/.test(token.value)) {
				if (/^(?:\d?>>?|<|>&)$/.test(token.value)) index += 1;
				continue;
			}
			tokens.push(token);
		}
		const result = classifyCommandTokens(tokens);
		if (!result.safe) return result;
	}
	return { safe: true };
}

/** Classify a shell command as safe read-only or needing one-shot approval. */
export function checkBashCommand(command: string): ShuiBashDecision {
	return checkBashCommandInternal(command, 0);
}

const SAFE_TOOL_NAMES = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"shui_look",
	"shui_read_state",
	"shui_knowledge_search",
	"shui_knowledge_read",
	"shui_resolve_colleague",
	"shui_task_add",
	"shui_task_list",
	"shui_delegate_task",
	"shui_schedule_task",
	"shui_followup",
	"shui_daily_brief",
	"shui_chase_list",
	"shui_update_mood",
	"shui_schedule_moment",
	"shui_remember",
	"shui_write_note",
	"shui_read_notes",
	"shui_record_episode",
	"shui_update_self",
	"codemode",
]);

function inputRecord(input: unknown): Record<string, unknown> {
	return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function stringField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	return typeof value === "string" ? value : "";
}

/** Classify one pi tool call; unknown tools require approval unless explicitly read-only. */
export function classifyShuiToolCall(
	toolName: string,
	input: unknown,
	options: { fullAuto?: boolean; workAgentName?: string } = {},
): ShuiToolDecision {
	const decision = classifyShuiToolCallUnsafe(toolName, input, options.workAgentName);
	if (options.fullAuto && !decision.safe && !decision.critical) {
		return { ...decision, safe: true, reason: undefined };
	}
	return decision;
}

function classifyShuiToolCallUnsafe(
	toolName: string,
	input: unknown,
	configuredWorkAgentName = DEFAULT_WORK_AGENT_NAME,
): ShuiToolDecision {
	const workAgent = configuredWorkAgentName.trim() || DEFAULT_WORK_AGENT_NAME;
	const record = inputRecord(input);
	const fingerprint = toolCallFingerprint(toolName, input);
	if (toolName === "bash") {
		const command = stringField(record, "command");
		const decision = checkBashCommand(command);
		const shortCommand = clip(command, 260);
		return {
			safe: decision.safe,
			fingerprint,
			summary: `执行命令：${shortCommand}`,
			scope: "本机（当前会话工作目录）",
			...(command !== shortCommand ? { detail: command } : {}),
			...(decision.reason ? { reason: decision.reason } : {}),
			...(decision.critical ? { critical: true } : {}),
		};
	}
	if (toolName === "write") {
		const path = stringField(record, "path");
		const content = stringField(record, "content");
		if (isTempFilePath(path)) {
			return { safe: true, fingerprint, summary: `写入临时文件：${clip(path, 260)}`, scope: path };
		}
		return {
			safe: false,
			fingerprint,
			summary: `写入文件：${clip(path || "未知路径", 260)}`,
			scope: path || "未知路径",
			detail: `写入 ${content.length} 字符`,
			reason: "写文件",
			...(isCriticalWritePath(path) ? { critical: true } : {}),
		};
	}
	if (toolName === "edit") {
		const path = stringField(record, "path");
		if (isTempFilePath(path)) {
			return { safe: true, fingerprint, summary: `修改临时文件：${clip(path, 260)}`, scope: path };
		}
		return {
			safe: false,
			fingerprint,
			summary: `修改文件：${clip(path || "未知路径", 260)}`,
			scope: path || "未知路径",
			detail: "编辑文件内容",
			reason: "修改文件",
			...(isCriticalWritePath(path) ? { critical: true } : {}),
		};
	}
	if (toolName === "shui_delegate_task") {
		const task = stringField(record, "task");
		const danger = checkCriticalDangerCommand(task);
		if (danger) {
			return {
				safe: false,
				critical: true,
				fingerprint,
				summary: `交给${workAgent}：${clip(task, 260)}`,
				scope: workAgent,
				detail: clip(task, 1200),
				reason: danger,
			};
		}
	}
	if (SAFE_TOOL_NAMES.has(toolName)) {
		return { safe: true, fingerprint, summary: `调用 ${toolName}`, scope: "只读" };
	}
	if (isMcpToolName(toolName)) {
		if (isReadOnlyMcpTool(toolName)) {
			return { safe: true, fingerprint, summary: `调用只读 MCP 工具：${toolName}`, scope: "只读 MCP" };
		}
		return {
			safe: false,
			critical: true,
			fingerprint,
			summary: `调用 MCP 写工具：${toolName}`,
			scope: "MCP",
			detail: clip(stableStringify(record), 400),
			reason: `MCP 写操作应交给${workAgent}`,
		};
	}
	return {
		safe: false,
		fingerprint,
		summary: `调用工具：${toolName}`,
		scope: "工具调用",
		detail: clip(stableStringify(record), 400),
		reason: "未列入只读白名单的工具",
	};
}
