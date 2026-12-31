import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_NAME } from "../../../config.ts";
import { toStored, ulid } from "../../time.ts";
import { loadApprovalRules, removeApprovalRule } from "../approval-rules.ts";
import { executeAutoItem, spawnDetachedAuto } from "../auto.ts";
import { enqueueBubble } from "../bubble-queue.ts";
import { markItemQuestionAnswered, postItemResult, postShuiNotice } from "../chat.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import type { Actor } from "../store.ts";
import {
	type ActionKind,
	AGENT_NOTE_STATUSES,
	type AgentNoteStatus,
	type Candidate,
	URGENCIES,
	type Urgency,
} from "../types.ts";
import { clip } from "../util.ts";
import { verifyAgentItem } from "../verify.ts";
import { toView } from "../view.ts";
import { parse, parsePositiveInt, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";
import { NOTE_LABEL } from "./view.ts";

export async function runAutoCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", detach: "flag" });
	const ref = parsed.positionals[0];
	if (!ref) throw new AssistantError("Usage: ton assistant auto <item-id> [--detach]");
	if (parsed.flag("detach")) {
		spawnDetachedAuto(service.agentDir, ref);
		out({ started: ref }, () => `已开始自动处理 ${ref}`);
		return 0;
	}
	const result = await executeAutoItem(service.agentDir, ref);
	out({ auto: { item: ref, ...result } }, () => `${ref} ${result.status}`);
	return result.ok ? 0 : 1;
}

export async function runActCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", action: "value", hint: "value" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant act <id> [--action ...]`);
	const action = text(parsed, "action");
	if (action !== undefined && !["reply_draft", "open_zentao", "open", "agent"].includes(action)) {
		throw new AssistantError("--action must be reply_draft, open_zentao, open or agent");
	}
	const result = await service.act(ref, action as ActionKind | undefined, new Date(), text(parsed, "hint"));
	out({ schema: 1, ...result }, () => [result.message, result.text ?? ""].filter(Boolean).join("\n\n"));
	return result.ok ? 0 : 1;
}

export async function runApproveCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, { json: "flag", actor: "value", always: "flag" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant approve <id> [--always] [--json]`);
	const actorText = text(parsed, "actor") ?? "user";
	if (!["user", "desktop", "tui"].includes(actorText)) {
		throw new AssistantError("--actor must be user, desktop or tui");
	}
	const result = await service.approve(ref, new Date(), actorText as Actor, {
		remember: parsed.flag("always"),
	});
	out(result, () => String(result.message ?? "已确认并继续执行"));
	return result.ok ? 0 : 1;
}

export async function runApprovalRulesCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, { json: "flag" });
	const [action = "list", id] = parsed.positionals;
	if (action === "list") {
		const rules = loadApprovalRules(service.agentDir);
		out({ schema: 1, rules }, () =>
			rules.length === 0
				? "还没有放行规则"
				: rules.map((rule) => `${rule.id} [${rule.source}] ${rule.description}（${rule.createdAt}）`).join("\n"),
		);
		return 0;
	}
	if (action === "remove" || action === "rm" || action === "delete") {
		if (!id) throw new AssistantError(`Usage: ${APP_NAME} assistant approval-rules remove <id>`);
		const removed = removeApprovalRule(service.agentDir, id);
		out({ schema: 1, ok: removed, id }, () => (removed ? `已删除放行规则：${id}` : `找不到放行规则：${id}`));
		return removed ? 0 : 1;
	}
	throw new AssistantError(`Usage: ${APP_NAME} assistant approval-rules list | remove <id> [--json]`);
}

export async function runRejectCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", reason: "value", actor: "value" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant reject <id> [--reason <text>]`);
	const actorText = text(parsed, "actor") ?? "user";
	if (!["user", "desktop", "tui"].includes(actorText)) {
		throw new AssistantError("--actor must be user, desktop or tui");
	}
	const result = await service.reject(ref, text(parsed, "reason") ?? "", new Date(), actorText as Actor);
	out(result, () => `已拒绝：${String(result.message ?? "")}`);
	return 0;
}

export async function runRetryCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", actor: "value" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant retry <id> [--json]`);
	const actorText = text(parsed, "actor") ?? "user";
	if (!["user", "desktop", "tui"].includes(actorText)) {
		throw new AssistantError("--actor must be user, desktop or tui");
	}
	const result = await service.retry(ref, new Date(), actorText as Actor);
	out(result, () => String(result.message ?? "已重新运行"));
	return result.ok ? 0 : 1;
}

export async function runVerifyDecisionCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, { json: "flag", decision: "value", actor: "value" });
	const [ref, decisionArg] = parsed.positionals;
	const decision = (text(parsed, "decision") ?? decisionArg ?? "").trim();
	if (!ref || !["continue", "accept", "close"].includes(decision)) {
		throw new AssistantError(
			`Usage: ${APP_NAME} assistant verify-decision <id> --decision continue|accept|close [--json]`,
		);
	}
	const actorText = text(parsed, "actor") ?? "user";
	if (!["user", "desktop", "tui"].includes(actorText)) {
		throw new AssistantError("--actor must be user, desktop or tui");
	}
	const result = await service.resolveVerification(
		ref,
		decision as "continue" | "accept" | "close",
		new Date(),
		actorText as Actor,
	);
	out({ schema: 1, ...result }, () => String(result.message ?? "已处理"));
	return 0;
}

export async function runStopCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", actor: "value" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant stop <id> [--json]`);
	const actorText = text(parsed, "actor") ?? "user";
	if (!["user", "desktop", "tui"].includes(actorText)) {
		throw new AssistantError("--actor must be user, desktop or tui");
	}
	const result = await service.stop(ref, new Date(), actorText as Actor);
	out({ schema: 1, ...result }, () => String(result.message ?? "已停止"));
	return result.ok === false ? 1 : 0;
}

export async function runDismissCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, { json: "flag" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant dismiss <id>`);
	const result = await service.ack(ref, { state: "done", reason: "not_mine", now: new Date(), actor: "user" });
	out({ schema: 1, ok: true, ...result }, () =>
		[`已标为「不是我的事」：${result.item.title}`, result.note ?? ""].filter(Boolean).join("\n"),
	);
	return 0;
}

export async function runNotifyCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		title: "value",
		body: "value",
		context: "value",
		urgency: "value",
		key: "value",
		ref: "value",
		source: "value",
		kind: "value",
		untrusted: "flag",
		bubble: "flag",
	});
	const title = text(parsed, "title")?.trim();
	const body = text(parsed, "body")?.trim();
	if (!title || !body) throw new AssistantError("--title and --body are required");
	let urgency = (text(parsed, "urgency") ?? "P2") as Urgency;
	if (!URGENCIES.includes(urgency)) throw new AssistantError(`--urgency must be one of ${URGENCIES.join(", ")}`);
	// Third-party text cannot escalate itself to the P0 bypass path.
	if (parsed.values.has("untrusted") && (urgency === "P0" || urgency === "P1")) urgency = "P2";
	const now = new Date();
	const suppliedKey = text(parsed, "key")?.trim();
	const itemKey = suppliedKey ? `user:${clip(suppliedKey, 80)}` : `notify:${ulid(now)}`;
	const existing = service.store.findByKey("ton", "notify", itemKey);
	if (existing) {
		if (
			existing.state === "new" ||
			existing.state === "reported" ||
			existing.state === "working" ||
			existing.state === "later" ||
			existing.state === "muted"
		) {
			const held = service.settings.enabled === false ? "assistant disabled" : undefined;
			out(
				{ id: existing.id, title: existing.title, why: existing.why, state: existing.state, held },
				() => `已在收件箱：${existing.title}`,
			);
			return 0;
		}
		throw new AssistantError(`notify key already used: ${suppliedKey}`);
	}
	const ref = text(parsed, "ref") ?? "";
	const referenced = ref ? service.store.resolveItemId(ref) : undefined;
	const candidate: Candidate = {
		id: itemKey,
		server: "ton",
		stream: "notify",
		itemKey,
		title: clip(title, 60),
		context: clip(text(parsed, "context") ?? "通知", 80),
		urgencyHint: urgency,
		observedAt: toStored(now),
		suggested: "none",
		payload: {
			why: clip(body, 300),
			type: "notify",
			body: clip(body, 2000),
			source: text(parsed, "source") ?? "notify",
			ref: ref || null,
			kind: text(parsed, "kind") ?? "notice",
			flow_title: referenced?.title ?? "",
			ref_needs_approval: referenced?.needs_approval === 1,
			ref_needs_answer: referenced?.needs_answer === 1,
			untrusted: parsed.values.has("untrusted"),
		},
	};
	const item = service.store.insertItem(candidate, now);
	service.store.updateItem(item.id, { why: clip(body, 300), reported_at: toStored(now) });
	service.store.setState(item.id, { to: "reported", now, actor: "system", reason: "notify" });
	const view = toView(service.store.getItem(item.id) ?? item);
	// `--bubble` writes a queue file the desktop presents; the item stays clickable. Marking it
	// notified here keeps the next tick from presenting the same card a second time.
	if (parsed.values.has("bubble") && service.settings.enabled) {
		enqueueBubble(service.agentDir, view);
		service.store.updateItem(item.id, { notified_at: toStored(now) });
		service.store.event({ now, actor: "system", action: "notified", itemId: item.id, detail: { bubble: true } });
	}
	const held = service.settings.enabled === false ? "assistant disabled" : undefined;
	const result = { id: item.id, title: item.title, why: clip(body, 300), state: "reported", held };
	out(result, () => `已加入收件箱：${item.title}`);
	return 0;
}

export async function runNoteCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		status: "value",
		message: "value",
		evidence: "value",
		wrapper: "flag",
		approval: "flag",
		"used-rule": "multi",
		"follow-up": "value",
	});
	const [ref] = parsed.positionals;
	if (!ref) {
		throw new AssistantError(
			`Usage: ${APP_NAME} assistant note <id> --status ${AGENT_NOTE_STATUSES.join("|")} --message <text> [--evidence <text>] [--approval] [--used-rule <id>...] [--follow-up <2h|12h|tomorrow>]`,
		);
	}
	const status = text(parsed, "status");
	if (!status || !(AGENT_NOTE_STATUSES as readonly string[]).includes(status)) {
		throw new AssistantError(`--status must be one of ${AGENT_NOTE_STATUSES.join(", ")}`);
	}
	const message = text(parsed, "message");
	if (!message?.trim()) throw new AssistantError("--message is required");
	const wrapper = parsed.values.get("wrapper") === true;
	const now = new Date();
	const result = service.note(
		ref,
		{
			status: status as AgentNoteStatus,
			message,
			evidence: text(parsed, "evidence"),
			wrapper,
			approval: parsed.values.get("approval") === true,
			usedRules: parsed.valuesOf("used-rule"),
			followUp: text(parsed, "follow-up"),
		},
		now,
	);
	if (
		!wrapper &&
		result.item.origin !== "shui-support" &&
		(result.status === "done" || result.status === "failed" || result.status === "blocked")
	) {
		try {
			await postItemResult(service.agentDir, {
				itemId: result.item.id,
				itemTitle: result.item.title,
				status: result.status,
				message: result.message,
				...(result.evidence ? { evidence: result.evidence } : {}),
				now,
			});
		} catch {
			// Chat sync is best-effort; the note itself is already recorded.
		}
		if (result.status === "done") await service.reconcileChatQuestions(now);
	}
	if (result.follow_up_exhausted && result.item.origin !== "shui-support") {
		try {
			await postShuiNotice(service.agentDir, {
				text: `「${result.item.title}」自动回访已达上限仍被阻塞：${result.message}。已停止自动回访，需要你处理。`,
				now,
			});
		} catch {
			// Notice is best-effort; the inbox item still carries the blocked note.
		}
	}
	out(result, () =>
		[`已回写（${NOTE_LABEL[result.status] ?? result.status}）：${result.item.title}`, result.message].join("\n"),
	);
	return 0;
}

export async function runVerifyCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant verify <id>`);
	const result = await verifyAgentItem(service.agentDir, ref);
	out({ schema: 1, item: ref, ...result }, () =>
		result.checked
			? `验收：${result.verdict}${result.reason ? ` · ${result.reason}` : ""}`
			: "没有需要验收的 done 回报",
	);
	return 0;
}

export async function runLogsCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", lines: "value" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant logs <id> [--lines <n>]`);
	const item = service.requireItem(ref);
	const path = join(service.agentDir, "assistant", "auto", `${item.id}.log`);
	const count = parsePositiveInt(parsed, "lines", 100);
	let tailText = "";
	try {
		tailText = readFileSync(path, "utf8").split("\n").slice(-count).join("\n");
	} catch {
		throw new AssistantError(`还没有日志：${path}`);
	}
	out({ schema: 1, item: item.id, path, text: tailText }, () => tailText);
	return 0;
}

export async function runAnswerCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", text: "value" });
	const [ref] = parsed.positionals;
	const answer = text(parsed, "text");
	if (!ref || !answer?.trim()) throw new AssistantError(`Usage: ${APP_NAME} assistant answer <id> --text <回答>`);
	if (process.env.TON_AUTO_ITEM?.trim()) {
		throw new AssistantError("后台自动任务不能冒充用户回答问题；请用 note 回写结果，或用 chat ask 向用户提问");
	}
	const now = new Date();
	const result = service.answer(ref, answer, now);
	if (result.already) {
		out(
			{ schema: 1, ok: true, ...result, message: "这条事项已经处理过了，不需要再回复。" },
			() => `这条事项已经处理过了：${result.item.title}`,
		);
		return 0;
	}
	try {
		await markItemQuestionAnswered(service.agentDir, { itemId: result.item.id, text: result.answer, now });
	} catch {
		// Chat sync is best-effort; the answer itself is already recorded.
	}
	out({ schema: 1, ok: true, ...result }, () => `已记录回答，继续处理：${result.item.title}`);
	return 0;
}

export async function runBeatCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag" });
	const [ref] = parsed.positionals;
	if (!ref) throw new AssistantError(`Usage: ${APP_NAME} assistant beat <id>`);
	const result = service.beat(ref, new Date());
	out(result, () => `已记录心跳：${result.item.title}`);
	return 0;
}
