import { APP_NAME } from "../../../config.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import type { Actor } from "../store.ts";
import { listSuppressions, removeSuppression } from "../suppress.ts";
import { ACK_STATES, type AckState } from "../types.ts";
import { parse, parseNow, parseOffset, parsePositiveInt, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";
import { formatActivity, formatItem, STATE_LABEL, skippedSuffix } from "./view.ts";

export async function runInboxCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		history: "flag",
		read: "flag",
		limit: "value",
		offset: "value",
		query: "value",
	});
	const now = new Date();
	if (parsed.values.has("history")) {
		const items = service.history(parsePositiveInt(parsed, "limit", 50), parseOffset(parsed), text(parsed, "query"));
		out({ schema: 1, items }, () =>
			items.length === 0 ? "没有历史事项" : items.map((item) => formatItem(item, now)).join("\n"),
		);
		return 0;
	}
	if (parsed.flag("read")) service.markInboxRead(now);
	const inbox = service.inbox(text(parsed, "query"));
	out(inbox, () => {
		const { counts } = inbox;
		const quiet = [counts.later ? `稍后 ${counts.later}` : "", counts.muted ? `静默 ${counts.muted}` : ""]
			.filter(Boolean)
			.join(" · ");
		const header = `待办 ${counts.open}${quiet ? `（${quiet}）` : ""}${counts.new ? ` · 待判断 ${counts.new}` : ""}`;
		if (inbox.items.length === 0) return `${header}\n没有待办`;
		return [header, ...inbox.items.map((item, index) => formatItem(item, now, index))].join("\n");
	});
	return 0;
}

export async function runFlowCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", limit: "value" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant flow <id> [--limit <n>] [--json]`);
	const flow = service.flow(ref, parsePositiveInt(parsed, "limit", 20));
	out(flow, () => {
		const entries = flow.entries as { ts: string; title: string }[];
		return [
			`流程 ${String(flow.flow_title)}`,
			...entries.map((entry) => `${entry.ts.slice(11, 19)} ${entry.title}`),
		].join("\n");
	});
	return 0;
}

export async function runActivityCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		limit: "value",
		before: "value",
		query: "value",
		kind: "value",
		trigger: "value",
		hours: "value",
	});
	const before = text(parsed, "before") === undefined ? undefined : parsePositiveInt(parsed, "before", 1);
	const kindText = text(parsed, "kind");
	if (kindText !== undefined && kindText !== "agent" && kindText !== "draft") {
		throw new AssistantError("--kind must be agent or draft");
	}
	const triggerText = text(parsed, "trigger");
	if (triggerText !== undefined && triggerText !== "auto" && triggerText !== "manual") {
		throw new AssistantError("--trigger must be auto or manual");
	}
	const activity = service.activity(new Date(), parsePositiveInt(parsed, "limit", 30), before, text(parsed, "query"), {
		kind: kindText as "agent" | "draft" | undefined,
		trigger: triggerText as "auto" | "manual" | undefined,
		hours: text(parsed, "hours") === undefined ? undefined : parsePositiveInt(parsed, "hours", 1),
	});
	out(activity, () => formatActivity(activity));
	return 0;
}

export async function runAckCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		state: "value",
		for: "value",
		reason: "value",
		actor: "value",
		now: "value",
	});
	const refs = [...new Set(parsed.positionals)];
	const now = parseNow(parsed);
	const actorText = text(parsed, "actor") ?? "user";
	if (!["user", "desktop", "tui"].includes(actorText))
		throw new AssistantError("--actor must be user, desktop or tui");
	const actor = actorText as Actor;
	if (refs.length === 0) throw new AssistantError(`Usage: ${APP_NAME} assistant ack <id...> [--state ...]`);
	const stateText = text(parsed, "state") ?? "done";
	if (!ACK_STATES.includes(stateText as AckState)) {
		throw new AssistantError(`--state must be one of ${ACK_STATES.join(", ")}`);
	}
	const result = await service.ackMany(refs, {
		state: stateText as AckState,
		for: text(parsed, "for"),
		reason: text(parsed, "reason"),
		actor,
		now,
	});
	out({ schema: 1, ok: true, ...result }, () => {
		const item = result.acked.length === 1 && result.skipped.length === 0 ? result.acked[0] : undefined;
		const head = item
			? `${STATE_LABEL[item.state] ?? item.state}：${item.title}`
			: `已处理 ${result.acked.length} 项${skippedSuffix(result.skipped)}`;
		return [head, ...result.notes].join("\n");
	});
	return 0;
}

export async function runSkipCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", actor: "value", now: "value" });
	const refs = [...new Set(parsed.positionals)];
	if (refs.length === 0) throw new AssistantError(`Usage: ${APP_NAME} assistant skip <id...>`);
	const now = parseNow(parsed);
	const actorText = text(parsed, "actor") ?? "user";
	if (!["user", "desktop", "tui"].includes(actorText)) {
		throw new AssistantError("--actor must be user, desktop or tui");
	}
	const actor = actorText as Actor;
	const skipped: string[] = [];
	for (const ref of refs) {
		const item = service.store.getItem(ref);
		if (!item) continue;
		// Forget the notification mark so the next tick batches it again instead of waiting
		// out the 24h cooldown. The inbox state is unchanged.
		service.store.updateItem(item.id, { notified_at: null });
		service.store.event({ now, actor, action: "bubble_skip", itemId: item.id });
		skipped.push(item.id);
	}
	out({ schema: 1, ok: true, skipped }, () => `已跳过 ${skipped.length} 项的本次提醒，下一轮重新判断`);
	return 0;
}

export async function runDeleteCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", actor: "value" });
	const [kind, ...rawIds] = parsed.positionals;
	if (!kind || rawIds.length === 0) {
		throw new AssistantError(
			`Usage: ${APP_NAME} assistant delete <item|activity|run> <id...> [--actor user|desktop|tui]`,
		);
	}
	if (!["item", "activity", "run"].includes(kind)) {
		throw new AssistantError(`unknown delete kind "${kind}" (expected item, activity or run)`);
	}
	const actorText = text(parsed, "actor") ?? "user";
	if (!["user", "desktop", "tui"].includes(actorText)) {
		throw new AssistantError("--actor must be user, desktop or tui");
	}
	const ids = [...new Set(rawIds)];
	const now = new Date();
	let result: { deleted: (string | number)[]; skipped: { id: string | number; reason: string }[] };
	if (kind === "item") {
		result = service.deleteItems(ids, now, actorText as Actor);
		if (result.deleted.length > 0) await service.reconcileChatQuestions(now);
	} else {
		const numeric = ids.map((id) => {
			if (!/^\d+$/.test(id)) throw new AssistantError(`${kind} id must be a positive integer, got "${id}"`);
			return Number(id);
		});
		result =
			kind === "activity"
				? service.deleteActivityEvents(numeric, now, actorText as Actor)
				: service.deleteRuns(numeric, now);
	}
	out({ schema: 1, ok: true, ...result }, () => `已删除 ${result.deleted.length} 项${skippedSuffix(result.skipped)}`);
	return 0;
}

export async function runSuppressCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, { json: "flag" });
	const [action, ref] = parsed.positionals;
	if (action === "list") {
		const rules = listSuppressions(service.agentDir);
		out({ schema: 1, rules }, () =>
			rules.length === 0
				? "没有抑制规则"
				: rules
						.map(
							(rule) =>
								`${rule.id}  ${rule.source}${rule.repo ? ` ${rule.repo}` : ""}${rule.workflow ? ` ${rule.workflow}` : ""}${rule.peer ? ` ${rule.peer}` : ""}  ${rule.note ?? ""}`,
						)
						.join("\n"),
		);
		return 0;
	}
	if (action === "rm" && ref) {
		const removed = removeSuppression(service.agentDir, ref);
		if (!removed) throw new AssistantError(`no suppression "${ref}"`);
		out({ schema: 1, ok: true, removed }, () => `已删除抑制规则：${removed.id}`);
		return 0;
	}
	throw new AssistantError(`Usage: ${APP_NAME} assistant suppress list | rm <id>`);
}
