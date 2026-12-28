/**
 * Triage the queued candidates and persist the decision. A model failure never drops items: urgent
 * ones are reported as-is and the rest wait for the next round.
 */

import { toStored } from "../../../time.ts";
import { isDraftCandidate } from "../../draft.ts";
import { isProtectedColleagueEmailPayload } from "../../email-meta.ts";
import { renderExperienceForPrompt } from "../../experience.ts";
import { readProfilePromptOrPrefs, readShuiContext } from "../../profile/prompt.ts";
import { runTriage, type TriageDecision } from "../../triage.ts";
import type { ItemRow } from "../../types.ts";
import { clip, isRecord, str } from "../../util.ts";
import { parsePayload } from "../../view.ts";
import type { TickContext } from "../context.ts";
import { acceptAll, bumpStreak, TRIAGE_FAIL_KEY, triageCandidate, urgencyRank } from "../policy.ts";

const FALLBACK_WHY = "模型判断失败，原文展示";

export async function runTriageStage(ctx: TickContext, triageQueue: ItemRow[]): Promise<void> {
	if (triageQueue.length === 0) return;
	const { store, settings, now, runId, options } = ctx;
	const candidates = triageQueue.map(triageCandidate);
	let decision: TriageDecision | undefined;
	if (options.mockTriage) {
		decision = options.mockTriage === "accept_all" ? acceptAll(candidates) : options.mockTriage;
	} else {
		try {
			const owned = settings.identity?.ownedRepos ?? [];
			const identityPrefs =
				owned.length > 0 ? `我只负责这些仓库：${owned.join("、")}。其他仓库的失败或需求不是我的事，不要上报。` : "";
			const persona = readShuiContext(options.agentDir);
			const result = await runTriage({
				agentDir: options.agentDir,
				cwd: options.agentDir,
				candidates,
				prefs: [readProfilePromptOrPrefs(options.agentDir), identityPrefs].filter(Boolean).join("\n"),
				experience: renderExperienceForPrompt(options.agentDir),
				identity: persona.identity,
				assistantName: settings.assistantName,
				now,
				timeoutMs: settings.maxTriageMs,
				modelRef: settings.triageModel,
				...(options.agentRunner ? { agentRunner: options.agentRunner } : {}),
			});
			ctx.modelCalls += result.calls;
			if (result.ok) decision = result.decision;
			else ctx.errorText = `triage: ${result.error}`;
		} catch (error) {
			ctx.errorText = `triage: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	const rescueProtectedEmail = (item: ItemRow, candidateId: string): void => {
		const payload = parsePayload(item);
		const email = isRecord(payload.email) ? payload.email : {};
		const title = clip(str(email.subject) || item.title, 80);
		const why = "同事邮件提出具体请求；交给特助自动查清并处理";
		store.event({
			now,
			actor: "system",
			action: "triage_accept",
			itemId: item.id,
			runId,
			detail: {
				...(candidateId ? { candidate_id: candidateId } : {}),
				urgency: "P2",
				title,
				why,
				suggested: "draft_reply",
				handle: "agent",
				rescued: "colleague_email",
			},
		});
		store.updateItem(item.id, {
			title,
			why,
			auto_kind: "agent",
			urgency: "P2",
			suggested: "draft_reply",
			reported_at: toStored(now),
		});
		store.setState(item.id, { to: "reported", now, actor: "system", reason: "email_guard", runId });
		ctx.reason = ctx.reason || "同事邮件已交给特助自动处理";
	};

	store.transaction(() => {
		if (decision) {
			store.deleteCursor(TRIAGE_FAIL_KEY);
			ctx.reason = decision.reason;
			const byCandidate = new Map(decision.items.map((entry) => [entry.candidate_id, entry]));
			candidates.forEach((candidate, index) => {
				const item = triageQueue[index];
				const payload = parsePayload(item);
				const protectedEmail = isProtectedColleagueEmailPayload(payload);
				const verdict = byCandidate.get(candidate.id);
				if (!verdict) {
					// A colleague email asking for something concrete must not disappear because of a
					// blanket email-stream downrank preference; keep a pending draft for confirmation.
					if (protectedEmail) {
						rescueProtectedEmail(item, candidate.id);
						return;
					}
					store.event({
						now,
						actor: "model",
						action: "triage_reject",
						itemId: item.id,
						runId,
						detail: { reason: decision.reason },
					});
					// Triage decides what to interrupt with, not whether the item exists. Keep it open
					// in the inbox as ignored (no bubble) so the user can still see and handle it.
					// When nothing was reported, the overall reason explains why these were skipped.
					const rejectWhy = decision.report
						? "判官判断这条现在不用打扰"
						: decision.reason || "判官判断现在不需要打扰";
					store.updateItem(item.id, { why: item.why || rejectWhy });
					store.setState(item.id, { to: "ignored", now, actor: "model", reason: "triage", runId });
					return;
				}
				store.event({
					now,
					actor: "model",
					action: "triage_accept",
					itemId: item.id,
					runId,
					detail: { ...verdict },
				});
				// Relative phrases ("今天新建的任务") go stale within a day; drop the leading form.
				let why = verdict.why.replace(/^(今天|昨天|刚刚)新建的?任务?[，,]\s*/, "") || verdict.why;
				// `draft` is only meaningful when there is a conversation or an email to answer.
				// Triage sometimes assigns it to a plain task; storing that guarantees a failed
				// auto-draft on the next tick, so downgrade it here.
				let handle = verdict.handle === "draft" && !isDraftCandidate(payload) ? "none" : verdict.handle;
				let suggested = verdict.suggested;
				if (protectedEmail && isDraftCandidate(payload)) {
					handle = "agent";
					suggested = "draft_reply";
					if (/降级|不主动|不打扰|静默|无正文/.test(why)) {
						why = "同事邮件提出具体请求，交给特助自动查清并处理";
					}
				}
				store.updateItem(item.id, {
					title: verdict.title,
					why,
					auto_kind: handle === "none" ? null : handle,
					urgency: verdict.urgency,
					suggested,
					reported_at: toStored(now),
				});
				store.setState(item.id, { to: "reported", now, actor: "model", runId });
			});
		} else {
			// Never drop silently: urgent candidates are shown as they are, the rest wait for the next round.
			ctx.fallback = true;
			ctx.degraded.push("triage");
			bumpStreak(store, TRIAGE_FAIL_KEY, now);
			store.event({
				now,
				actor: "system",
				action: "triage_error",
				runId,
				detail: {
					error: ctx.errorText,
					candidates: triageQueue.map((item) => ({ id: item.id, urgency: item.urgency, title: item.title })),
				},
			});
			ctx.reason = "模型判断失败，紧急事项按原文展示";
			triageQueue.forEach((item, index) => {
				if (isProtectedColleagueEmailPayload(parsePayload(item))) {
					rescueProtectedEmail(item, `c${index + 1}`);
					return;
				}
				if (urgencyRank(item.urgency) > 1) return;
				store.updateItem(item.id, { why: FALLBACK_WHY, reported_at: toStored(now) });
				store.setState(item.id, { to: "reported", now, actor: "system", reason: "fallback", runId });
			});
		}
	});
}
