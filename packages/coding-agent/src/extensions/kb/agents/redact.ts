/**
 * 摘要只保留短文本，并把常见凭证形状替换成 [REDACTED]。
 * 原始会话全文不会被复制进归档/索引。
 */

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
	[/\b(?:(?:sk|rk)-(?:ant-)?[A-Za-z0-9_-]{12,})\b/g, "[REDACTED]"],
	[/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
	[/\b(?:xox[baprs])-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]"],
	[/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, "Bearer [REDACTED]"],
	[
		/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|secret|client[_-]?secret)\b(\s*[:=]\s*)(["']?)([^\s"'`,;]{6,})/gi,
		"$1$2$3[REDACTED]",
	],
	[/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1$2:[REDACTED]@"],
];

export function redactSecrets(text: string): string {
	let out = text;
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

/** 一行化 + 去凭证 + 截断；用于摘要里的请求/结论。 */
export function cleanInline(text: string, max = 600): string {
	const cleaned = redactSecrets(text)
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t\f\v]+/g, " ")
		.replace(/\n+/g, " / ")
		.trim();
	return clip(cleaned, max);
}

export function clip(text: string, max: number): string {
	if (max <= 0) return "";
	if (text.length <= max) return text;
	if (max <= 1) return text.slice(0, max);
	return `${text.slice(0, max - 1)}…`;
}

export function sanitizeFileStem(value: string, fallback = "item"): string {
	const stem = value
		.normalize("NFKC")
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 100);
	return stem || fallback;
}
