/** Gentle consistency hints for Shui's self-model: duplicates or near-identical entries. Never enforced. */

import type { SelfModel } from "./self.ts";

const FIELDS: Array<{ key: keyof SelfModel; label: string }> = [
	{ key: "traits", label: "性格" },
	{ key: "values", label: "价值观" },
	{ key: "boundaries", label: "边界" },
	{ key: "voice", label: "说话方式" },
	{ key: "hobbies", label: "爱好" },
	{ key: "limits", label: "限制" },
	{ key: "goals", label: "目标" },
];

export interface SelfConsistencyReport {
	schema: 1;
	warnings: Array<{ field: string; label: string; a: string; b: string; similarity: number }>;
	lines: string[];
}

function normalize(text: string): string {
	return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function bigrams(text: string): Set<string> {
	const clean = normalize(text);
	const out = new Set<string>();
	for (let index = 0; index + 2 <= clean.length; index += 1) out.add(clean.slice(index, index + 2));
	return out;
}

function similarity(a: string, b: string): number {
	const left = bigrams(a);
	const right = bigrams(b);
	if (left.size === 0 || right.size === 0) return 0;
	let overlap = 0;
	for (const gram of left) if (right.has(gram)) overlap += 1;
	const union = left.size + right.size - overlap;
	return union > 0 ? overlap / union : 0;
}

export function checkSelfConsistency(model: SelfModel | undefined): SelfConsistencyReport {
	const warnings: SelfConsistencyReport["warnings"] = [];
	if (!model) return { schema: 1, warnings, lines: [] };
	for (const { key, label } of FIELDS) {
		const items = Array.isArray(model[key])
			? (model[key] as unknown[]).filter((item): item is string => typeof item === "string")
			: [];
		for (let i = 0; i < items.length; i += 1) {
			for (let j = i + 1; j < items.length; j += 1) {
				const a = items[i] ?? "";
				const b = items[j] ?? "";
				const na = normalize(a);
				const nb = normalize(b);
				const contained = na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na)) ? 0.8 : 0;
				const sim = Math.max(similarity(a, b), contained);
				if (sim >= 0.62) {
					warnings.push({ field: String(key), label, a, b, similarity: Math.round(sim * 100) / 100 });
				}
			}
		}
	}
	const lines = warnings
		.slice(0, 10)
		.map(
			(warning) =>
				`- ${warning.label}：「${warning.a.slice(0, 60)}」与「${warning.b.slice(0, 60)}」很相近（${warning.similarity}）`,
		);
	if (warnings.length > 10) lines.push(`- 另有 ${warnings.length - 10} 组相近条目`);
	return { schema: 1, warnings, lines };
}
