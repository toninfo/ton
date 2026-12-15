/** `ton assistant moment`: Shui's autonomous current activity, mood, narrative and portrait. */

import { spawn } from "node:child_process";
import { tonCommand } from "../../../utils/ton-command.ts";
import { inspectNamedLock } from "../locks.ts";
import {
	loadMomentState,
	type MomentDuty,
	momentDue,
	momentImageDataUrl,
	momentImagePath,
	refreshMoment,
} from "../moment.ts";
import type { AssistantService } from "../service.ts";
import { parse } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

const SPAWN_THROTTLE_MS = 60_000;
const LOCK_MAX_AGE_MS = 10 * 60_000;

export function currentDuty(service: AssistantService, now: Date): MomentDuty {
	const paused = service.store.getCursor("paused_until");
	const onDuty = service.settings.enabled && !(paused && paused > now.toISOString());
	return onDuty ? "on" : "off";
}

function spawnDetachedMomentRefresh(agentDir: string): void {
	const [command, ...prefix] = tonCommand();
	if (!command) throw new Error("cannot locate the ton CLI entry");
	const child = spawn(command, [...prefix, "assistant", "moment", "refresh", "--json"], {
		detached: true,
		windowsHide: true,
		stdio: "ignore",
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.unref();
}

export async function runMomentCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, { json: "flag", detach: "flag" });
	const [action = "show"] = parsed.positionals;
	const now = new Date();
	const duty = currentDuty(service, now);
	if (action === "show") {
		const state = loadMomentState(service.agentDir) ?? null;
		const image = momentImageDataUrl(service.agentDir);
		const due = momentDue(service.agentDir, now, duty);
		const running = Boolean(inspectNamedLock(service.agentDir, "moment", LOCK_MAX_AGE_MS));
		out(
			{
				schema: 1,
				duty,
				state,
				image,
				image_path: momentImagePath(service.agentDir),
				pending: due.due,
				running,
				due,
			},
			() =>
				state
					? `此刻：${state.activity} · ${state.mood}\n${state.narrative}`
					: due.due
						? "正在想此刻在做什么"
						: "暂无此刻状态",
		);
		return 0;
	}
	if (action === "refresh") {
		if (parsed.flag("detach")) {
			const due = momentDue(service.agentDir, now, duty);
			if (!due.due) {
				out({ schema: 1, ok: true, skipped: true, reason: due.reason }, () => "此刻状态还新鲜，不用刷新");
				return 0;
			}
			if (inspectNamedLock(service.agentDir, "moment", LOCK_MAX_AGE_MS)) {
				out({ schema: 1, ok: true, skipped: true, reason: "running" }, () => "正在生成此刻状态");
				return 0;
			}
			const lastSpawn = service.store.getCursor("moment_spawn_at");
			if (lastSpawn && now.getTime() - Date.parse(lastSpawn) < SPAWN_THROTTLE_MS) {
				out({ schema: 1, ok: true, skipped: true, reason: "spawn throttled" }, () => "稍后会再试");
				return 0;
			}
			service.store.setCursor("moment_spawn_at", now.toISOString(), now);
			spawnDetachedMomentRefresh(service.agentDir);
			out({ schema: 1, ok: true, started: true }, () => "已开始生成此刻状态");
			return 0;
		}
		const result = await refreshMoment({
			agentDir: service.agentDir,
			cwd: service.cwd,
			now,
			duty,
			triageModel: service.settings.triageModel,
		});
		out({ schema: 1, ...result }, () =>
			result.ok
				? result.skipped
					? "此刻状态还新鲜，不用刷新"
					: `此刻状态已更新：${result.state?.activity ?? ""} · ${result.state?.mood ?? ""}`
				: `此刻状态刷新失败：${result.error ?? "unknown"}`,
		);
		return result.ok ? 0 : 1;
	}
	throw new Error(`unknown moment action "${action}"`);
}
