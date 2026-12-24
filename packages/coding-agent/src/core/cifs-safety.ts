/**
 * Shared CIFS safety rules for assistant agents and shell execution.
 *
 * CIFS mounts can hang the client when a recursive scan crosses them. Keep the mount list and
 * prompt redline in one place, and block the common dangerous shell patterns before they run.
 */

export const CIFS_MOUNTS = {
	"192.168.1.8": ["/data/remote/files", "/data/remote/jy_files", "/data/opennews/nginx/www/other/preupdate"],
	"本机 T": ["/mnt/25D", "/mnt/4D"],
} as const;

export const CIFS_REDLINE = [
	"CIFS 红线（必须遵守）：",
	"- 远端命令必须内置 timeout：ssh host 'timeout -k 5 20 ...'；不要只依赖本地 SSH 超时。",
	"- 禁止 find /；只能查具体目录并加 find <dir> -xdev，或用 -path ... -prune 排除 CIFS 挂载点。",
	"- 禁止对 /data、/data/opennews/nginx 之类父目录直接 grep -r；查配置直接指定 conf.d/xxx.conf 或 docker exec nginx nginx -T；必须递归时加 --exclude-dir=preupdate --exclude-dir=remote --exclude-dir=files --exclude-dir=jy_files，并加 -I。",
	"- 验收优先用已知路径。",
	`已知 CIFS 挂载：${Object.entries(CIFS_MOUNTS)
		.map(([host, paths]) => `${host}: ${paths.join("、")}`)
		.join("；")}。`,
].join("\n");

const ALL_CIFS_MOUNTS: readonly string[] = Object.values(CIFS_MOUNTS).flat();
const CIFS_PARENT_PATHS: readonly string[] = [
	"/",
	"/data",
	"/data/remote",
	"/data/opennews",
	"/data/opennews/nginx",
	"/data/opennews/nginx/www",
	"/data/opennews/nginx/www/other",
	"/mnt",
];
const REQUIRED_GREP_EXCLUDES = ["preupdate", "remote", "files", "jy_files"] as const;
const SSH_OPTIONS_WITH_ARG = new Set("BbcDEeFIiJLlmOopQRSWw".split(""));
const GREP_SHORT_OPTIONS_WITH_ARG = new Set("efmABCdD".split(""));
const GREP_LONG_OPTIONS_WITH_ARG = new Set([
	"--regexp",
	"--file",
	"--exclude",
	"--exclude-dir",
	"--include",
	"--exclude-from",
	"--binary-files",
	"--label",
	"--max-count",
	"--context",
	"--after-context",
	"--before-context",
	"--devices",
	"--directories",
]);

interface ShellToken {
	value: string;
}

export type ShellGuardResult = { ok: true } | { ok: false; reason: string };

function normalizeAbsolutePath(raw: string): string | undefined {
	if (!raw.startsWith("/")) return undefined;
	const parts: string[] = [];
	for (const part of raw.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	return `/${parts.join("/")}`;
}

function resolvePath(raw: string, cwd: string | undefined): string | undefined {
	if (raw.startsWith("/")) return normalizeAbsolutePath(raw);
	if (!cwd || !cwd.startsWith("/")) return undefined;
	if (raw === "." || raw === ".." || raw.startsWith("./") || raw.startsWith("../")) {
		return normalizeAbsolutePath(`${cwd}/${raw}`);
	}
	return undefined;
}

function withinMount(path: string, mount: string): boolean {
	return path === mount || path.startsWith(`${mount}/`);
}

function isBroadCifsPath(path: string): boolean {
	return CIFS_PARENT_PATHS.includes(path) || ALL_CIFS_MOUNTS.some((mount) => withinMount(path, mount));
}

function isWithinCifsMount(path: string): boolean {
	return ALL_CIFS_MOUNTS.some((mount) => withinMount(path, mount));
}

function isFindProtectedStart(path: string): boolean {
	return isBroadCifsPath(path) && !ALL_CIFS_MOUNTS.some((mount) => withinMount(path, mount));
}

function baseName(value: string): string {
	const slash = value.lastIndexOf("/");
	return slash >= 0 ? value.slice(slash + 1) : value;
}

function isAssignment(value: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(value);
}

function skipQuoted(command: string, index: number, quote: string): number {
	let i = index + 1;
	while (i < command.length) {
		if (command[i] === quote) return i + 1;
		if (quote === '"' && command[i] === "\\" && i + 1 < command.length) {
			i += 2;
			continue;
		}
		i += 1;
	}
	return i;
}

function tokenizeShell(command: string): ShellToken[][] {
	const segments: ShellToken[][] = [];
	let current: ShellToken[] = [];
	let i = 0;
	const flush = () => {
		if (current.length > 0) segments.push(current);
		current = [];
	};
	while (i < command.length) {
		const ch = command[i];
		if (ch === " " || ch === "\t" || ch === "\r") {
			i += 1;
			continue;
		}
		if (ch === "\n" || ch === ";") {
			flush();
			i += 1;
			continue;
		}
		if (ch === "&" || ch === "|") {
			flush();
			i += command[i + 1] === ch ? 2 : 1;
			continue;
		}
		if (ch === "#") {
			while (i < command.length && command[i] !== "\n") i += 1;
			continue;
		}
		let value = "";
		let started = false;
		while (i < command.length) {
			const c = command[i];
			if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|" || c === "&") break;
			if (c === ">" || c === "<") {
				if (/^\d*$/.test(value)) {
					value = "";
					started = false;
				} else if (value.length > 0) {
					current.push({ value });
					value = "";
					started = false;
				}
				while (
					i < command.length &&
					(command[i] === ">" || command[i] === "<" || command[i] === "&" || command[i] === "|")
				)
					i += 1;
				while (i < command.length && (command[i] === " " || command[i] === "\t")) i += 1;
				while (i < command.length) {
					const t = command[i];
					if (
						t === " " ||
						t === "\t" ||
						t === "\r" ||
						t === "\n" ||
						t === ";" ||
						t === "|" ||
						t === "&" ||
						t === ">" ||
						t === "<"
					)
						break;
					if (t === "'" || t === '"') {
						i = skipQuoted(command, i, t);
						continue;
					}
					if (t === "\\" && i + 1 < command.length) {
						i += 2;
						continue;
					}
					i += 1;
				}
				break;
			}
			if (c === "'") {
				i += 1;
				while (i < command.length && command[i] !== "'") {
					value += command[i];
					i += 1;
				}
				if (i < command.length) i += 1;
				started = true;
				continue;
			}
			if (c === '"') {
				i += 1;
				while (i < command.length && command[i] !== '"') {
					if (command[i] === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) {
						value += command[i + 1];
						i += 2;
						continue;
					}
					value += command[i];
					i += 1;
				}
				if (i < command.length) i += 1;
				started = true;
				continue;
			}
			if (c === "\\" && i + 1 < command.length) {
				value += command[i + 1];
				i += 2;
				started = true;
				continue;
			}
			value += c;
			i += 1;
			started = true;
		}
		if (started && value.length > 0) current.push({ value });
	}
	flush();
	return segments;
}

interface TimeoutCommand {
	commandTokens: ShellToken[];
}

function parseTimeout(tokens: readonly ShellToken[]): TimeoutCommand | undefined {
	if (tokens.length === 0 || baseName(tokens[0].value) !== "timeout") return undefined;
	let i = 1;
	while (i < tokens.length) {
		const token = tokens[i].value;
		if (token === "--") {
			i += 1;
			break;
		}
		if (!token.startsWith("-") || token === "-") break;
		if (token === "-v" || token === "--preserve-status" || token === "--foreground" || token === "--verbose") {
			i += 1;
			continue;
		}
		if (token === "-k" || token === "--kill-after" || token === "-s" || token === "--signal") {
			i += 2;
			continue;
		}
		if (token.startsWith("--kill-after=") || token.startsWith("--signal=")) {
			i += 1;
			continue;
		}
		if (token === "--help" || token === "--version") return undefined;
		i += 1;
	}
	if (i >= tokens.length) return undefined;
	const duration = tokens[i].value;
	if (!/^\d+(?:\.\d+)?[smhd]?$/.test(duration)) return undefined;
	i += 1;
	if (i >= tokens.length) return undefined;
	return { commandTokens: tokens.slice(i) };
}

function analyzeFind(args: readonly ShellToken[], cwd: string | undefined): string | undefined {
	let i = 0;
	while (i < args.length) {
		const token = args[i].value;
		if (token === "-H" || token === "-L" || token === "-P") {
			i += 1;
			continue;
		}
		if (token === "-D") {
			i += 2;
			continue;
		}
		if (token.startsWith("-O")) {
			i += 1;
			continue;
		}
		break;
	}
	const starts: string[] = [];
	while (i < args.length) {
		const token = args[i].value;
		if (token.startsWith("-") || token === "(" || token === ")" || token === "!" || token === ",") break;
		starts.push(token);
		i += 1;
	}
	const protectedStart = starts.some((start) => {
		const path = resolvePath(start, cwd);
		return path !== undefined && isFindProtectedStart(path);
	});
	if (!protectedStart) return undefined;
	const expression = args.slice(i).map((token) => token.value);
	if (expression.includes("-xdev") || expression.includes("-mount")) return undefined;
	if (hasCifsPrune(expression)) return undefined;
	return "CIFS 安全拦截：禁止 find /（或 /data、/data/opennews/nginx 等挂载父目录）不带 -xdev 递归；请查具体目录并加 find <dir> -xdev，或用 -path ... -prune 排除 CIFS 挂载点。";
}

function hasCifsPrune(expression: readonly string[]): boolean {
	if (!expression.includes("-prune")) return false;
	for (let i = 0; i + 1 < expression.length; i += 1) {
		if (expression[i] !== "-path" && expression[i] !== "-wholename") continue;
		const path = normalizeAbsolutePath(expression[i + 1]);
		if (path && isBroadCifsPath(path)) return true;
	}
	return false;
}

function parseGrep(args: readonly ShellToken[]): {
	recursive: boolean;
	binaryIgnored: boolean;
	excludeDirs: Set<string>;
	paths: string[];
} {
	let recursive = false;
	let binaryIgnored = false;
	let hasPatternOption = false;
	let patternSeen = false;
	let endOfOptions = false;
	const excludeDirs = new Set<string>();
	const paths: string[] = [];
	let i = 0;
	while (i < args.length) {
		const token = args[i].value;
		if (!endOfOptions && token === "--") {
			endOfOptions = true;
			i += 1;
			continue;
		}
		if (!endOfOptions && token.startsWith("--") && token.length > 2) {
			const equal = token.indexOf("=");
			const name = equal >= 0 ? token.slice(0, equal) : token;
			const attached = equal >= 0 ? token.slice(equal + 1) : undefined;
			if (name === "--recursive" || name === "--dereference-recursive") {
				recursive = true;
				i += 1;
				continue;
			}
			if (name === "--binary-files") {
				const value = attached ?? args[i + 1]?.value;
				if (value === "without-match") binaryIgnored = true;
				i += attached === undefined ? 2 : 1;
				continue;
			}
			if (name === "--exclude-dir") {
				const value = attached ?? args[i + 1]?.value;
				if (value !== undefined) excludeDirs.add(value);
				i += attached === undefined ? 2 : 1;
				continue;
			}
			if (name === "--regexp" || name === "--file") {
				hasPatternOption = true;
				i += attached === undefined ? 2 : 1;
				continue;
			}
			if (GREP_LONG_OPTIONS_WITH_ARG.has(name)) {
				i += attached === undefined ? 2 : 1;
				continue;
			}
			i += 1;
			continue;
		}
		if (!endOfOptions && token.startsWith("-") && token !== "-") {
			let j = 1;
			while (j < token.length) {
				const ch = token[j];
				if (ch === "r" || ch === "R") {
					recursive = true;
					j += 1;
					continue;
				}
				if (ch === "I") {
					binaryIgnored = true;
					j += 1;
					continue;
				}
				if (ch === "e" || ch === "f") {
					hasPatternOption = true;
					if (j === token.length - 1) i += 1;
					j = token.length;
					continue;
				}
				if (GREP_SHORT_OPTIONS_WITH_ARG.has(ch)) {
					if (j === token.length - 1) i += 1;
					j = token.length;
					continue;
				}
				j += 1;
			}
			i += 1;
			continue;
		}
		if (!hasPatternOption && !patternSeen) {
			patternSeen = true;
			i += 1;
			continue;
		}
		paths.push(token);
		i += 1;
	}
	return { recursive, binaryIgnored, excludeDirs, paths };
}

function analyzeGrep(args: readonly ShellToken[], cwd: string | undefined): string | undefined {
	const parsed = parseGrep(args);
	if (!parsed.recursive) return undefined;
	const targets = parsed.paths.length > 0 ? parsed.paths : ["."];
	const dangerous = targets
		.map((target) => resolvePath(target, cwd))
		.filter((target): target is string => target !== undefined && isBroadCifsPath(target));
	if (dangerous.length === 0) return undefined;
	const insideCifs = dangerous.some(isWithinCifsMount);
	const protectedAccess =
		!insideCifs && parsed.binaryIgnored && REQUIRED_GREP_EXCLUDES.every((dir) => parsed.excludeDirs.has(dir));
	if (protectedAccess) return undefined;
	return "CIFS 安全拦截：递归 grep 指向 CIFS 挂载或父目录；请改查具体配置文件（如 conf.d/xxx.conf）或 docker exec nginx nginx -T；必须递归时加 --exclude-dir=preupdate --exclude-dir=remote --exclude-dir=files --exclude-dir=jy_files 与 -I。";
}

/** Remote scan commands that must carry a remote timeout so client disconnects do not leave orphans. */
const REMOTE_SCAN_COMMAND =
	/(^|[;&|()\s])(find|grep|egrep|fgrep|rg|clamscan|clamdscan|du|tree|tar|zip|rsync)(?=$|[;&|()\s"'])/;

function sshDestinationHost(destination: string): string {
	const withoutUser = destination.includes("@") ? destination.slice(destination.lastIndexOf("@") + 1) : destination;
	const colon = withoutUser.indexOf(":");
	return colon > 0 && !withoutUser.includes("::") ? withoutUser.slice(0, colon) : withoutUser;
}

function analyzeSsh(tokens: readonly ShellToken[], cwd: string | undefined, depth: number): string | undefined {
	let i = 0;
	let noExec = false;
	while (i < tokens.length) {
		const token = tokens[i].value;
		if (token === "--") {
			i += 1;
			break;
		}
		if (!token.startsWith("-") || token === "-") break;
		if (token === "-V" || token === "--version" || token === "-G" || token === "-h" || token === "--help") {
			noExec = true;
			i += 1;
			continue;
		}
		const flag = token[1];
		if (SSH_OPTIONS_WITH_ARG.has(flag)) {
			i += token.length === 2 ? 2 : 1;
			continue;
		}
		i += 1;
	}
	if (noExec || i >= tokens.length) return undefined;
	const host = sshDestinationHost(tokens[i].value);
	const cifsHost = Object.keys(CIFS_MOUNTS).includes(host);
	const remoteTokens = tokens.slice(i + 1);
	// OpenSSH accepts `ssh host -- command` (gcloud compute ssh emits this form).
	let commandTokens = remoteTokens;
	if (commandTokens[0]?.value === "--") commandTokens = commandTokens.slice(1);
	if (commandTokens.length === 0) {
		return "CIFS 安全拦截：SSH 必须带远端 timeout，例如 ssh host 'timeout -k 5 20 ...'。";
	}
	const remoteText = commandTokens.map((token) => token.value).join(" ");
	const remoteSegments = tokenizeShell(remoteText);
	const firstRemote = remoteSegments[0] ?? [];
	const remote = parseTimeout(firstRemote);
	if (!remote) {
		// Non-CIFS hosts may run bounded non-scan commands (deploy scripts, scp internals, gcloud).
		// CIFS hosts and remote scans still require the explicit remote timeout.
		if (cifsHost || REMOTE_SCAN_COMMAND.test(remoteText)) {
			return "CIFS 安全拦截：SSH 命令缺少远端 timeout；请写成 ssh host 'timeout -k 5 20 ...'，不要只靠本地超时。";
		}
		if (depth < 4) {
			for (const segment of remoteSegments) {
				const segmentReason = analyzeTokens(segment, cwd, depth + 1);
				if (segmentReason) return segmentReason;
			}
		}
		return undefined;
	}
	if (depth < 4) {
		const reason = analyzeTokens(remote.commandTokens, cwd, depth + 1);
		if (reason) return reason;
		for (const segment of remoteSegments.slice(1)) {
			const segmentReason = analyzeTokens(segment, cwd, depth + 1);
			if (segmentReason) return segmentReason;
		}
	}
	return undefined;
}

function skipWrapper(tokens: readonly ShellToken[], index: number): number {
	let i = index + 1;
	while (i < tokens.length) {
		const token = tokens[i].value;
		if (isAssignment(token)) {
			i += 1;
			continue;
		}
		if (token === "-u" || token === "-g" || token === "-p" || token === "--user" || token === "--group") {
			i += 2;
			continue;
		}
		if (token.startsWith("-")) {
			i += 1;
			continue;
		}
		break;
	}
	return i;
}

function analyzeTokens(tokens: readonly ShellToken[], cwd: string | undefined, depth: number): string | undefined {
	let i = 0;
	while (i < tokens.length && isAssignment(tokens[i].value)) i += 1;
	if (i >= tokens.length) return undefined;
	let name = baseName(tokens[i].value);
	if (name === "sudo" || name === "env" || name === "command" || name === "nohup") {
		i = skipWrapper(tokens, i);
		if (i >= tokens.length) return undefined;
		name = baseName(tokens[i].value);
	}
	if (name === "timeout") {
		const inner = parseTimeout(tokens.slice(i));
		if (inner) return analyzeTokens(inner.commandTokens, cwd, depth + 1);
		return undefined;
	}
	if (name === "ssh") return analyzeSsh(tokens.slice(i + 1), cwd, depth);
	if (name === "find") return analyzeFind(tokens.slice(i + 1), cwd);
	if (name === "grep" || name === "egrep" || name === "fgrep") return analyzeGrep(tokens.slice(i + 1), cwd);
	return undefined;
}

/** Return a clear reason when a shell command is likely to scan CIFS or leak an orphan remote scan. */
export function checkShellCommand(command: string, cwd?: string): ShellGuardResult {
	const segments = tokenizeShell(command);
	for (const segment of segments) {
		const reason = analyzeTokens(segment, cwd, 0);
		if (reason) return { ok: false, reason };
	}
	return { ok: true };
}
