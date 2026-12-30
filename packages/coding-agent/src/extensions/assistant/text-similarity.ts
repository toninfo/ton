/** Lightweight normalized text similarity for deduplicating small rule/memory entries. */

export function normalizeSimilarityText(text: string): string {
	return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function bigrams(normalized: string): Set<string> {
	const out = new Set<string>();
	if (normalized.length <= 2) {
		if (normalized) out.add(normalized);
		return out;
	}
	for (let index = 0; index < normalized.length - 1; index += 1) out.add(normalized.slice(index, index + 2));
	return out;
}

export function textSimilarity(a: string, b: string): number {
	const na = normalizeSimilarityText(a);
	const nb = normalizeSimilarityText(b);
	if (!na || !nb) return 0;
	if (na === nb) return 1;
	const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na];
	if (shorter.length >= 4 && longer.includes(shorter)) return 1;
	const left = bigrams(na);
	const right = bigrams(nb);
	let overlap = 0;
	for (const gram of left) if (right.has(gram)) overlap += 1;
	const union = left.size + right.size - overlap;
	return union > 0 ? overlap / union : 0;
}
