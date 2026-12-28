/** Lightweight keyword relevance scoring for injecting related memory/lessons/experience. */

const STOP_WORDS = new Set([
	"the",
	"and",
	"for",
	"with",
	"from",
	"this",
	"that",
	"you",
	"your",
	"are",
	"was",
	"what",
	"who",
	"how",
	"the",
	"一个",
	"这个",
	"那个",
	"什么",
	"怎么",
	"可以",
	"需要",
	"一下",
	"我们",
	"你们",
	"他们",
	"已经",
	"然后",
	"就是",
	"还是",
	"但是",
	"因为",
	"所以",
	"没有",
]);

export function retrievalTerms(text: string): string[] {
	const terms = new Set<string>();
	const lowered = text.toLowerCase();
	for (const match of lowered.matchAll(/[a-z0-9][a-z0-9_.@/-]{1,}/g)) {
		const word = match[0];
		if (word.length >= 2 && !STOP_WORDS.has(word)) terms.add(word);
	}
	for (const match of lowered.matchAll(/[一-鿿]{2,}/g)) {
		const run = match[0];
		if (!STOP_WORDS.has(run)) terms.add(run);
		if (run.length >= 3) {
			for (let index = 0; index + 2 <= run.length; index += 1) {
				const pair = run.slice(index, index + 2);
				if (!STOP_WORDS.has(pair)) terms.add(pair);
			}
		}
	}
	return [...terms].slice(0, 80);
}

export function scoreRetrieval(text: string, terms: readonly string[]): number {
	if (terms.length === 0) return 0;
	const haystack = text.toLowerCase();
	let score = 0;
	for (const term of terms) {
		if (haystack.includes(term)) score += Math.max(1, Math.min(term.length, 8));
	}
	return score;
}
