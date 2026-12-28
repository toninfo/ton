/** Read-only naturalness metrics for Shui's recent diary: repetition, diversity, event response and engagement. */

import { loadAllMomentLikes, loadAllMomentReplies, loadMomentState } from "./moment.ts";
import { recentEventDigest } from "./shui-events.ts";
import { retrievalTerms } from "./shui-retrieval.ts";

export interface NaturalnessMetrics {
	schema: 1;
	count: number;
	avgLength: number;
	lengthSpread: number;
	duplicateNarratives: number;
	similarPairs: number;
	repeatMax: number;
	distinctOpenings: number;
	eventResponsive: number;
	replyCount: number;
	likeCount: number;
	lines: string[];
	suggestions: string[];
}

interface Entry {
	id: string;
	at: string;
	activity: string;
	mood: string;
	narrative: string;
	scene: string;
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

function jaccard(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let overlap = 0;
	for (const value of a) if (b.has(value)) overlap += 1;
	const union = a.size + b.size - overlap;
	return union > 0 ? overlap / union : 0;
}

function recentEntries(agentDir: string): Entry[] {
	const state = loadMomentState(agentDir);
	if (!state) return [];
	const entries: Entry[] = [];
	const seen = new Set<string>();
	if (state.activity || state.narrative) {
		entries.push({
			id: state.id ?? "current",
			at: state.updated_at,
			activity: state.activity,
			mood: state.mood,
			narrative: state.narrative,
			scene: state.scene,
		});
		seen.add(entries[0]?.id ?? "");
	}
	for (const entry of state.history ?? []) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		entries.push({
			id: entry.id,
			at: entry.at,
			activity: entry.activity,
			mood: entry.mood,
			narrative: entry.narrative,
			scene: entry.scene,
		});
	}
	return entries.sort((a, b) => a.at.localeCompare(b.at)).slice(-20);
}

function round(value: number): number {
	return Math.round(value * 100) / 100;
}

export function naturalnessReport(agentDir: string, now = new Date()): NaturalnessMetrics {
	const entries = recentEntries(agentDir).slice(-20);
	if (entries.length === 0) {
		return {
			schema: 1,
			count: 0,
			avgLength: 0,
			lengthSpread: 0,
			duplicateNarratives: 0,
			similarPairs: 0,
			repeatMax: 0,
			distinctOpenings: 0,
			eventResponsive: 0,
			replyCount: 0,
			likeCount: 0,
			lines: ["最近还没有自述，暂无可评估样本。"],
			suggestions: [],
		};
	}
	const lengths = entries.map((entry) => [...entry.narrative].length);
	const avgLength = lengths.reduce((sum, value) => sum + value, 0) / lengths.length;
	const variance = lengths.reduce((sum, value) => sum + (value - avgLength) ** 2, 0) / lengths.length;
	const lengthSpread = Math.sqrt(variance);
	const gramList = entries.map((entry) => bigrams(entry.narrative));
	const exact = new Set<string>();
	let duplicateNarratives = 0;
	for (const entry of entries) {
		const clean = normalize(entry.narrative);
		if (!clean) continue;
		if (exact.has(clean)) duplicateNarratives += 1;
		exact.add(clean);
	}
	let similarPairs = 0;
	let repeatMax = 0;
	for (let i = 0; i < gramList.length; i += 1) {
		for (let j = i + 1; j < gramList.length; j += 1) {
			const score = jaccard(gramList[i] ?? new Set(), gramList[j] ?? new Set());
			if (score > repeatMax) repeatMax = score;
			if (score >= 0.55) similarPairs += 1;
		}
	}
	const openings = new Set(entries.map((entry) => normalize(entry.narrative).slice(0, 6)).filter(Boolean));
	const digest = recentEventDigest(agentDir, { now, maxChars: 1600 });
	const eventTerms = retrievalTerms(digest)
		.filter((term) => term.length >= 2)
		.slice(0, 80);
	const recent = entries.slice(-10);
	const eventResponsive = recent.filter((entry) => {
		const haystack = `${entry.activity} ${entry.mood} ${entry.narrative} ${entry.scene}`.toLowerCase();
		return eventTerms.some((term) => haystack.includes(term));
	}).length;
	const replies = loadAllMomentReplies(agentDir);
	const likes = loadAllMomentLikes(agentDir);
	let replyCount = 0;
	let likeCount = 0;
	for (const entry of entries) {
		replyCount += (replies[entry.id] ?? []).length;
		likeCount += likes[entry.id] ?? 0;
	}
	const suggestions: string[] = [];
	if (duplicateNarratives > 0 || similarPairs >= 2) suggestions.push("最近自述有重复或高度相似，换个场景、动作或角度");
	if (openings.size <= Math.max(1, Math.floor(entries.length / 3)))
		suggestions.push("开头句式比较单一，可以试试不同起笔或更短的碎片表达");
	if (lengthSpread < 35 && entries.length >= 4) suggestions.push("篇幅太整齐，可以偶尔只写一句、一个念头或一个问题");
	if (eventResponsive === 0 && entries.length >= 3)
		suggestions.push("最近自述没有回应真实事件，可以先看近期事件，没有新感受就跳过");
	if (entries.length >= 5 && replyCount === 0 && likeCount === 0)
		suggestions.push("近期自述没有收到留言或点赞，可以收一收频率或写得更贴近日常");
	const lines = [
		`最近 ${entries.length} 条自述：平均 ${Math.round(avgLength)} 字（波动 ${Math.round(lengthSpread)}），不同开头 ${openings.size} 种`,
		`重复叙述 ${duplicateNarratives} 条，高相似对 ${similarPairs} 组（最高相似度 ${round(repeatMax)}）`,
		`最近 10 条中回应近期真实事件/笔记/对话的 ${eventResponsive} 条；留言 ${replyCount} 条，点赞 ${likeCount}`,
		...(suggestions.length > 0 ? [`建议：${suggestions.join("；")}`] : ["整体自然度看起来不错。"]),
	];
	return {
		schema: 1,
		count: entries.length,
		avgLength: round(avgLength),
		lengthSpread: round(lengthSpread),
		duplicateNarratives,
		similarPairs,
		repeatMax: round(repeatMax),
		distinctOpenings: openings.size,
		eventResponsive,
		replyCount,
		likeCount,
		lines,
		suggestions,
	};
}
