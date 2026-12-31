/**
 * Acceptance for autonomous work. The worker's `done` note is evidence, not proof:
 * deterministic checks run first; Ton (the base agent) reviews the remaining ambiguity read-only.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CIFS_REDLINE } from "../../core/cifs-safety.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { runAutoTask } from "../auto-task.ts";
import { postChatQuestion } from "./chat.ts";
import { reinforceExperienceForOutcome } from "./experience.ts";
import { AUTO_VERIFY_RETRY_LIMIT, autoFollowupCount, recordAutoFollowup } from "./followup.ts";
import { ghRunList } from "./github-runs.ts";
import { getAssistantDir } from "./paths.ts";
import { DEFAULT_WORK_AGENT_NAME } from "./profile/names.ts";
import { resolveWorkspace } from "./repo-match.ts";
import { loadSettings } from "./settings.ts";
import { AssistantStore, type EventRow } from "./store.ts";
import { isRecord } from "./util.ts";
import { parsePayload } from "./view.ts";

export type VerifyVerdict = "done" | "blocked" | "needs_user" | "unknown";
export type VerifyCheckStatus = "passed" | "failed" | "unknown";

export interface VerifyCheck {
	item: string;
	status: VerifyCheckStatus;
	reason?: string;
}

export interface VerifyResult {
	/** False means there was nothing to verify (no launch, no `done` note, or already verified). */
	checked: boolean;
	verdict?: VerifyVerdict;
	reason?: string;
	model?: boolean;
	checks?: VerifyCheck[];
}

export function normalizeVerificationChecks(raw: unknown): VerifyCheck[] {
	if (!Array.isArray(raw)) return [];
	const checks: VerifyCheck[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const item = String(entry.item ?? entry.name ?? entry.label ?? "")
			.trim()
			.slice(0, 200);
		const rawStatus = String(entry.status ?? entry.result ?? "").toLowerCase();
		const status: VerifyCheckStatus =
			rawStatus === "passed" || rawStatus === "pass" || rawStatus === "ok" || rawStatus === "done"
				? "passed"
				: rawStatus === "failed" || rawStatus === "fail" || rawStatus === "missing" || rawStatus === "blocked"
					? "failed"
					: "unknown";
		const reason = String(entry.reason ?? "")
			.trim()
			.slice(0, 300);
		if (!item && !reason) continue;
		checks.push({ item: item || "未命名检查项", status, ...(reason ? { reason } : {}) });
		if (checks.length >= 20) break;
	}
	return checks;
}

/** Shared feedback text used by automatic verification retries and the manual continue action. */
export function verificationFollowupText(reason: string, checks: VerifyCheck[]): string {
	const passed = checks.filter((check) => check.status === "passed").length;
	const failedChecks = checks.filter((check) => check.status !== "passed");
	const parts = [`验收未通过：${reason || "请根据验收意见补齐缺项"}`];
	if (checks.length > 0) {
		if (passed > 0) parts.push(`已通过 ${passed}/${checks.length} 项，不要重做已通过部分。`);
		if (failedChecks.length > 0) {
			parts.push("请只补齐以下未通过项：");
			for (const check of failedChecks.slice(0, 12)) {
				parts.push(`- ${check.item}${check.reason ? `：${check.reason}` : ""}`);
			}
		} else {
			parts.push("请根据验收意见补齐缺项。");
		}
		parts.push("完成后重新回写 done 和可复核证据。");
	} else {
		parts.push("请继续补齐未通过的部分；完成后重新回写 done 和可复核证据。");
	}
	return parts.join("\n");
}

const VERIFY_TIMEOUT_SECONDS = 600;
const LOG_TAIL = 8_000;

function detailOf(event: EventRow): Record<string, unknown> {
	try {
		const parsed = JSON.parse(event.detail ?? "{}");
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function launchFor(store: AssistantStore, itemId: string): EventRow | undefined {
	return store.db
		.prepare(
			`SELECT * FROM events WHERE item_id = ?
			   AND action IN ('auto_handle', 'act_open_zentao')
			   AND json_extract(detail, '$.result') = 'launched'
			 ORDER BY id DESC LIMIT 1`,
		)
		.get(itemId) as EventRow | undefined;
}

function readTail(path: string): string {
	try {
		const text = readFileSync(path, "utf8");
		return text.slice(-LOG_TAIL);
	} catch {
		return "";
	}
}

function gitSnapshot(cwd: string): string {
	const run = (args: string[]): string => {
		const result = spawnSync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			timeout: 3000,
			windowsHide: true,
		});
		return result.status === 0 ? String(result.stdout ?? "").trim() : "";
	};
	const status = run(["status", "--short"]);
	const commit = run(["log", "-1", "--oneline"]);
	return [commit ? `HEAD ${commit}` : "", status ? `未提交改动:\n${status}` : "工作区干净"].filter(Boolean).join("\n");
}

function deterministic(
	payload: Record<string, unknown>,
	evidence: string,
	workAgent = DEFAULT_WORK_AGENT_NAME,
): VerifyResult | undefined {
	if (!evidence.trim()) {
		const reason = `${workAgent}标记完成但没有提供证据`;
		return {
			checked: true,
			verdict: "blocked",
			reason,
			checks: [{ item: "提供可复核证据", status: "failed", reason }],
		};
	}
	if (payload.origin === "github-actions") {
		const repo = typeof payload.repo === "string" ? payload.repo : "";
		const workflow = typeof payload.workflow === "string" ? payload.workflow : "";
		const branch = typeof payload.branch === "string" ? payload.branch : "";
		const observed = Date.parse(typeof payload.observedAt === "string" ? payload.observedAt : "");
		if (repo && workflow && branch && Number.isFinite(observed)) {
			const latest = (ghRunList(repo, workflow, branch) ?? [])[0];
			if (latest) {
				const createdAt = latest.createdAt ? Date.parse(latest.createdAt) : Number.NaN;
				if (Number.isFinite(createdAt) && createdAt > observed) {
					if (latest.status !== "completed") {
						const reason = `最新 CI 仍在运行：${latest.url ?? ""}`;
						return {
							checked: true,
							verdict: "needs_user",
							reason,
							checks: [{ item: "CI 运行结果", status: "unknown", reason }],
						};
					}
					if (latest.conclusion === "success") {
						return { checked: true, verdict: "done", reason: `最新 CI 已成功：${latest.url ?? ""}` };
					}
					const reason = `最新 CI 仍失败：${latest.url ?? ""}`;
					return {
						checked: true,
						verdict: "blocked",
						reason,
						checks: [{ item: "CI 运行结果", status: "failed", reason }],
					};
				}
			}
		}
	}
	return undefined;
}

function jsonObjects(text: string): string[] {
	const objects: string[] = [];
	for (let start = 0; start < text.length; start++) {
		if (text[start] !== "{") continue;
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = start; i < text.length; i++) {
			const ch = text[i];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					objects.push(text.slice(start, i + 1));
					break;
				}
			}
		}
	}
	return objects;
}

export function parseVerdict(
	text: string,
): { verdict: VerifyVerdict; reason: string; evidence?: string; checks?: VerifyCheck[] } | undefined {
	let found: { verdict: VerifyVerdict; reason: string; evidence?: string; checks?: VerifyCheck[] } | undefined;
	for (const candidate of jsonObjects(text)) {
		try {
			const parsed = JSON.parse(candidate) as Record<string, unknown>;
			const verdict = parsed.verdict;
			if (verdict === "done" || verdict === "blocked" || verdict === "needs_user") {
				const checks = normalizeVerificationChecks(parsed.checks);
				found = {
					verdict,
					reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 500) : "",
					evidence: typeof parsed.evidence === "string" ? parsed.evidence.slice(0, 1000) : undefined,
					...(checks.length > 0 ? { checks } : {}),
				};
			}
		} catch {
			// Keep scanning other JSON-looking fragments.
		}
	}
	return found;
}

export async function verifyAgentItem(agentDir: string, itemId: string): Promise<VerifyResult> {
	const store = AssistantStore.open(agentDir);
	try {
		const item = store.getItem(itemId);
		if (!item || item.state === "deleted") return { checked: false };
		const launch = launchFor(store, item.id);
		if (!launch) return { checked: false };
		const notes = store.notesForItem(item.id, launch.id);
		const latest = notes.at(-1);
		if (!latest) return { checked: false };
		const note = detailOf(latest);
		if (note.status !== "done") return { checked: false };
		const already = store.db
			.prepare("SELECT 1 FROM events WHERE item_id = ? AND action = 'agent_verified' AND id > ? LIMIT 1")
			.get(item.id, launch.id);
		if (already) return { checked: false };

		const payload = parsePayload(item);
		const evidence = typeof note.evidence === "string" ? note.evidence : "";
		const settings = loadSettings(agentDir).settings;
		const workAgent = settings.workAgentName?.trim() || DEFAULT_WORK_AGENT_NAME;
		const quick = deterministic(payload, evidence, workAgent);
		if (quick?.verdict) {
			await applyVerdict(store, item.id, quick.verdict, quick.reason ?? "", agentDir, quick.checks ?? []);
			return quick;
		}

		const workspace = resolveWorkspace(settings, payload, `${item.title}\n${item.context ?? ""}`);
		const prompt = [
			"你是 ton 的验收员。只读核验，不要修改文件、不要改外部系统、不要发送消息。",
			`${workAgent}声称任务已完成，但它的“done”只是证据，不是结论。`,
			"",
			`事项：${item.title}`,
			`说明：${item.why}`,
			item.context ? `上下文：${item.context}` : "",
			`${workAgent}回报：${String(note.message ?? "")}`,
			`证据：${evidence || "（无）"}`,
			workspace ? `工作区：${workspace.path}` : "工作区：未定位",
			workspace ? gitSnapshot(workspace.path) : "",
			"",
			"自动任务日志尾部：",
			readTail(join(getAssistantDir(agentDir), "auto", `${item.id}.log`)) || "（无日志）",
			"",
			"判断是否真的完成：必须有可复核的证据（测试/构建、commit、CI、禅道回写、文件或数据结果）。",
			"证据缺失、与日志矛盾、或只有口头声明，判 blocked/needs_user，不要勉强 done。",
			"把任务拆成可核对的小项逐项验收，checks 列出每项 item 和 status（passed/failed/unknown）以及原因。",
			CIFS_REDLINE,
			'只输出一个 JSON 对象，不要 Markdown：{"verdict":"done|blocked|needs_user","reason":"...","evidence":"...","checks":[{"item":"...","status":"passed|failed|unknown","reason":"..."}]}',
		]
			.filter(Boolean)
			.join("\n");
		const [command, ...commandPrefix] = tonCommand();
		const name = `verify:${item.title}`.slice(0, 60);
		const result = await runAutoTask({
			name,
			agentDir,
			cwd: workspace?.path ?? homedir(),
			prompt,
			timeoutSeconds: VERIFY_TIMEOUT_SECONDS,
			logPath: join(getAssistantDir(agentDir), "auto", `${item.id}.verify.log`),
			env: { TON_VERIFY_ITEM: item.id },
			// Verification needs no MCP servers or skills; skipping them avoids startup overhead and
			// keeps the prompt small. Low thinking is enough to compare claims against evidence.
			command: {
				file: command,
				args: [
					...commandPrefix,
					"-p",
					"--no-session",
					"--no-approve",
					"--no-mcp",
					"--no-skills",
					"--thinking",
					"low",
					"--name",
					name,
				],
			},
		});
		const parsed = parseVerdict(
			`${readTail(join(getAssistantDir(agentDir), "auto", `${item.id}.verify.log`))}\n${result.error ?? ""}`,
		);
		if (!parsed) {
			// A verifier that could not produce a verdict is not proof that the work failed. Keep the
			// item as-is (usually done) and record the unknown verdict for audit.
			const reason = result.ok ? "验收 Agent 没有给出可解析的结论" : `验收 Agent 运行失败：${result.status}`;
			store.event({
				now: new Date(),
				actor: "system",
				action: "agent_verified",
				itemId: item.id,
				detail: { verdict: "unknown", reason: reason.slice(0, 1000) },
			});
			return { checked: true, verdict: "unknown", reason, model: true };
		}
		await applyVerdict(store, item.id, parsed.verdict, parsed.reason, agentDir, parsed.checks ?? []);
		return {
			checked: true,
			verdict: parsed.verdict,
			reason: parsed.reason,
			model: true,
			...(parsed.checks ? { checks: parsed.checks } : {}),
		};
	} finally {
		store.close();
	}
}

function injectedExperienceIds(store: AssistantStore, itemId: string): string[] | undefined {
	const row = store.db
		.prepare(
			`SELECT detail FROM events WHERE item_id = ? AND action = 'auto_context'
			 ORDER BY id DESC LIMIT 1`,
		)
		.get(itemId) as { detail?: string | null } | undefined;
	if (!row) return undefined;
	if (!row.detail) return [];
	try {
		const detail = JSON.parse(row.detail) as { experience_ids?: unknown };
		if (!Array.isArray(detail.experience_ids)) return [];
		return detail.experience_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
	} catch {
		return [];
	}
}

async function applyVerdict(
	store: AssistantStore,
	itemId: string,
	verdict: VerifyVerdict,
	reason: string,
	agentDir?: string,
	checks: VerifyCheck[] = [],
): Promise<void> {
	const item = store.getItem(itemId);
	if (!item || item.state === "deleted") return;
	const now = new Date();
	store.event({
		now,
		actor: "system",
		action: "agent_verified",
		itemId,
		detail: { verdict, reason: reason.slice(0, 1000), ...(checks.length ? { checks } : {}) },
	});
	if (agentDir && (verdict === "done" || verdict === "blocked" || verdict === "needs_user")) {
		try {
			const ids = injectedExperienceIds(store, itemId);
			reinforceExperienceForOutcome(agentDir, {
				...(ids !== undefined ? { ids } : {}),
				text: `${item.title}\n${item.context ?? ""}`,
				success: verdict === "done",
				evidence: `verify:${verdict}:${itemId}`,
				now,
			});
		} catch {
			// Experience confidence is best effort; verification still stands.
		}
	}
	if (verdict === "done" || verdict === "unknown") {
		if (verdict === "done" && item.state !== "done") {
			store.setState(itemId, { to: "done", now: new Date(), actor: "system", reason: "verified" });
		}
		return;
	}
	const failedAt = new Date();
	const passed = checks.filter((check) => check.status === "passed").length;
	const progress = checks.length > 0 ? ` ${passed}/${checks.length}` : "";
	const message = `验收未通过${progress}：${reason.slice(0, 500)}`;
	// When auto handling is on, retry a bounded number of times on our own before bothering the
	// user. The retry consumes the same follow-up event path as blocked-task revisits.
	const retryable = verdict === "blocked" || checks.some((check) => check.status === "failed");
	const autoHandleEnabled = agentDir ? loadSettings(agentDir).settings.autoHandle !== false : false;
	const priorRetries = agentDir && autoHandleEnabled ? autoFollowupCount(store, itemId, "verification") : 0;
	const autoRetry = Boolean(agentDir && autoHandleEnabled && retryable && priorRetries < AUTO_VERIFY_RETRY_LIMIT);
	store.event({
		now: failedAt,
		actor: "system",
		action: "agent_note",
		itemId,
		detail: {
			status: verdict === "blocked" ? "blocked" : "waiting_user",
			message,
			reason: reason.slice(0, 500),
			verified: true,
			...(autoRetry ? { auto_retry: true } : {}),
			...(checks.length ? { checks } : {}),
		},
	});
	if (item.state !== "reported") {
		store.setState(itemId, { to: "reported", now: failedAt, actor: "system", reason: "verification_failed" });
	}
	store.updateItem(itemId, {
		needs_answer: autoRetry ? 0 : 1,
		needs_approval: 0,
		why: message,
	});
	if (autoRetry) {
		recordAutoFollowup(
			store,
			itemId,
			{
				reason: "verification",
				at: failedAt,
				attempt: priorRetries + 1,
				max: AUTO_VERIFY_RETRY_LIMIT,
			},
			failedAt,
		);
		return;
	}
	if (agentDir) {
		try {
			const checkLines =
				checks.length > 0
					? [
							`通过 ${passed}/${checks.length} 项`,
							...checks
								.filter((check) => check.status !== "passed")
								.slice(0, 10)
								.map((check) => `- ${check.item}${check.reason ? `：${check.reason}` : ""}`),
						]
					: [];
			await postChatQuestion(agentDir, {
				text: [
					`验收未通过：${reason.slice(0, 1500)}`,
					...(checkLines.length ? ["", ...checkLines] : []),
					"",
					"已完成的部分继续保留。你想怎么继续？",
				].join("\n"),
				itemId,
				itemTitle: item.title,
				now: failedAt,
				verification: true,
			});
		} catch {
			// Chat mirror is best-effort; the inbox item still carries the verification note.
		}
	}
}

/** Convenience for the desktop/CLI: verify only when a done note exists. */
export function verifyLogPath(agentDir: string, itemId: string): string {
	return join(getAssistantDir(agentDir), "auto", `${itemId}.verify.log`);
}

export function hasVerifyLog(agentDir: string, itemId: string): boolean {
	return existsSync(verifyLogPath(agentDir, itemId));
}
