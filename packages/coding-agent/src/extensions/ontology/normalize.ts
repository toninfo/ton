/** Alias normalization used for exact matching and conflict detection. */

export function cleanAlias(value: string): string {
	return value
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** NFKC + trim + collapse whitespace + lowercase (Latin); CJK is preserved. */
export function normalizeAlias(value: string): string {
	return cleanAlias(value.normalize("NFKC")).toLowerCase();
}

export function uniqueAliases(values: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		const cleaned = cleanAlias(value);
		const key = normalizeAlias(cleaned);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		out.push(cleaned);
	}
	return out;
}
