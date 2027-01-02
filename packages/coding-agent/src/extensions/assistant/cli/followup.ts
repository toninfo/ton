import { APP_NAME } from "../../../config.ts";
import { ScheduleStore } from "../../schedule/store.ts";
import { parseTime } from "../../time.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { MAX_FOLLOWUP_ATTEMPTS, nextPromiseFollowup, parseFollowupPrompt } from "../shui-followup.ts";
import { formatLocal } from "../shui-schedule-tools.ts";
import { parse, parseNow, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

function snippet(value: string, max = 40): string {
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export async function runFollowupCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		all: "flag",
		job: "value",
		"after-minutes": "value",
		at: "value",
		note: "value",
		now: "value",
	});
	const [sub] = parsed.positionals;
	const action = sub ?? "list";
	if (action === "list") {
		const store = ScheduleStore.open(service.agentDir);
		try {
			const entries = store
				.listJobs()
				.filter((job) => job.name.startsWith("回访-") && (parsed.flag("all") || job.enabled))
				.map((job) => {
					const info = parseFollowupPrompt(job.prompt);
					return {
						id: job.id,
						name: job.name,
						attempt: info?.attempt ?? null,
						max_attempts: MAX_FOLLOWUP_ATTEMPTS,
						target: info?.what ?? "",
						enabled: job.enabled,
						one_shot: job.oneShot,
						next_run_at: job.nextRunAt,
						last_run_at: job.lastRunAt,
						last_status: job.lastStatus,
					};
				});
			out({ schema: 1, followups: entries }, () =>
				entries.length === 0
					? "没有回访任务"
					: entries
							.map((entry) => {
								const attempt = entry.attempt === null ? "" : ` 第 ${entry.attempt}/${entry.max_attempts} 次`;
								const state = entry.enabled
									? `下次 ${formatLocal(new Date(entry.next_run_at))}`
									: `已结束${entry.last_status ? `（${entry.last_status}）` : ""}`;
								return `${entry.name}${attempt} · ${state}${entry.target ? ` · ${snippet(entry.target)}` : ""}`;
							})
							.join("\n"),
			);
			return 0;
		} finally {
			store.close();
		}
	}
	if (action === "next") {
		const now = parseNow(parsed);
		const atRaw = text(parsed, "at")?.trim();
		const afterRaw = text(parsed, "after-minutes")?.trim();
		if (atRaw && afterRaw !== undefined && afterRaw !== "") {
			throw new AssistantError("--at 和 --after-minutes 只能提供一个");
		}
		let at: Date | undefined;
		if (atRaw) {
			at = parseTime(atRaw);
			if (!at) throw new AssistantError(`invalid --at "${atRaw}"`);
		}
		const afterMinutes = afterRaw === undefined || afterRaw === "" ? undefined : Number(afterRaw);
		const result = nextPromiseFollowup(service.agentDir, {
			now,
			...(text(parsed, "job") ? { jobId: text(parsed, "job") } : {}),
			...(at ? { at } : {}),
			...(afterMinutes !== undefined ? { afterMinutes } : {}),
			...(text(parsed, "note") ? { note: text(parsed, "note") } : {}),
		});
		if (!result.ok) {
			out(
				{
					schema: 1,
					ok: false,
					reason: result.reason,
					attempt: result.attempt,
					max_attempts: MAX_FOLLOWUP_ATTEMPTS,
					job_id: result.jobId,
					name: result.name,
				},
				() => `已是最后一次回访（第 ${result.attempt}/${MAX_FOLLOWUP_ATTEMPTS} 次），不再安排新的回访。`,
			);
			return 0;
		}
		const when = formatLocal(result.target);
		out(
			{
				schema: 1,
				ok: true,
				id: result.job.id,
				name: result.job.name,
				attempt: result.attempt,
				max_attempts: MAX_FOLLOWUP_ATTEMPTS,
				next_run_at: result.job.nextRunAt,
				next_run_local: when,
				deduped: result.deduped,
			},
			() =>
				result.deduped
					? `已有待执行的第 ${result.attempt} 次回访「${result.job.name}」：${when} 核实后汇报（未重复安排）。`
					: `已安排第 ${result.attempt} 次回访「${result.job.name}」：${when} 核实后汇报（最多 ${MAX_FOLLOWUP_ATTEMPTS} 次）。`,
		);
		return 0;
	}
	throw new AssistantError(
		`Usage: ${APP_NAME} assistant followup [list [--all] | next [--job <id>] [--after-minutes <n>] [--at <iso>] [--note <text>]]`,
	);
}
