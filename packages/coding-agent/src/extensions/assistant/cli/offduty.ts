/** `ton assistant offduty`: Shui's self-chosen off-duty moment (state, narrative and portrait). */

import { spawn } from "node:child_process";
import { tonCommand } from "../../../utils/ton-command.ts";
import { inspectNamedLock } from "../locks.ts";
import { loadOffDutyState, offDutyDue, offDutyImageDataUrl, offDutyImagePath, refreshOffDuty } from "../off-duty.ts";
import type { AssistantService } from "../service.ts";
import { parse } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

const SPAWN_THROTTLE_MS = 60_000;
const LOCK_MAX_AGE_MS = 10 * 60_000;

function spawnDetachedOffDutyRefresh(agentDir: string): void {
	const [command, ...prefix] = tonCommand();
	if (!command) throw new Error("cannot locate the ton CLI entry");
	const child = spawn(command, [...prefix, "assistant", "offduty", "refresh", "--json"], {
		detached: true,
		windowsHide: true,
		stdio: "ignore",
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.unref();
}

export async function runOffDutyCommand(
	rest: string[],
	service: AssistantService,
	out: CommandOutput,
): Promise<number> {
	const parsed = parse(rest, { json: "flag", detach: "flag" });
	const [action = "show"] = parsed.positionals;
	const now = new Date();
	if (action === "show") {
		const state = loadOffDutyState(service.agentDir) ?? null;
		const image = offDutyImageDataUrl(service.agentDir);
		const due = offDutyDue(service.agentDir, now);
		const running = Boolean(inspectNamedLock(service.agentDir, "off-duty", LOCK_MAX_AGE_MS));
		out(
			{
				schema: 1,
				state,
				image,
				image_path: offDutyImagePath(service.agentDir),
				pending: due.due,
				running,
				due,
			},
			() =>
				state
					? `下班状态：${state.activity} · ${state.mood}\n${state.narrative}`
					: due.due
						? "还没有下班状态，正在准备"
						: "还没有下班状态",
		);
		return 0;
	}
	if (action === "refresh") {
		if (parsed.flag("detach")) {
			const due = offDutyDue(service.agentDir, now);
			if (!due.due) {
				out({ schema: 1, ok: true, skipped: true, reason: due.reason }, () => "下班状态还新鲜，不用刷新");
				return 0;
			}
			if (inspectNamedLock(service.agentDir, "off-duty", LOCK_MAX_AGE_MS)) {
				out({ schema: 1, ok: true, skipped: true, reason: "running" }, () => "正在生成下班状态");
				return 0;
			}
			const lastSpawn = service.store.getCursor("off_duty_spawn_at");
			if (lastSpawn && now.getTime() - Date.parse(lastSpawn) < SPAWN_THROTTLE_MS) {
				out({ schema: 1, ok: true, skipped: true, reason: "spawn throttled" }, () => "稍后会再试");
				return 0;
			}
			service.store.setCursor("off_duty_spawn_at", now.toISOString(), now);
			spawnDetachedOffDutyRefresh(service.agentDir);
			out({ schema: 1, ok: true, started: true }, () => "已开始生成下班状态");
			return 0;
		}
		const result = await refreshOffDuty({
			agentDir: service.agentDir,
			cwd: service.cwd,
			now,
			triageModel: service.settings.triageModel,
		});
		out({ schema: 1, ...result }, () =>
			result.ok
				? result.skipped
					? "下班状态还新鲜，不用刷新"
					: `下班状态已更新：${result.state?.activity ?? ""} · ${result.state?.mood ?? ""}`
				: `下班状态刷新失败：${result.error ?? "unknown"}`,
		);
		return result.ok ? 0 : 1;
	}
	throw new Error(`unknown offduty action "${action}"`);
}
