/** `ton assistant moment`: Shui's autonomous current activity, mood, narrative and portrait. */

import { spawn } from "node:child_process";
import { tonCommand } from "../../../utils/ton-command.ts";
import { inspectNamedLock } from "../locks.ts";
import {
	appendMomentReply,
	likeMoment,
	likesForMoment,
	loadMomentState,
	type MomentDuty,
	momentDue,
	momentHistoryPage,
	momentImageDataUrl,
	momentImagePath,
	momentLargeDataUrl,
	momentRepliesState,
	momentReplyPending,
	momentThumbDataUrl,
	refreshMoment,
	refreshMomentReplies,
	repliesForMoment,
} from "../moment.ts";
import type { AssistantService } from "../service.ts";
import { parse, parseOffset, parsePositiveInt, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

const SPAWN_THROTTLE_MS = 60_000;

function formatTimeLabel(at: string): string {
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return at || "未知时间";
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
const LOCK_MAX_AGE_MS = 10 * 60_000;

export function currentDuty(service: AssistantService, now: Date): MomentDuty {
	const paused = service.store.getCursor("paused_until");
	const onDuty = service.settings.enabled && !(paused && paused > now.toISOString());
	return onDuty ? "on" : "off";
}

function spawnDetachedMomentAction(agentDir: string, args: string[]): void {
	const [command, ...prefix] = tonCommand();
	if (!command) throw new Error("cannot locate the ton CLI entry");
	const child = spawn(command, [...prefix, "assistant", "moment", ...args, "--json"], {
		detached: true,
		windowsHide: true,
		stdio: "ignore",
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.unref();
}

export async function runMomentCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		detach: "flag",
		limit: "value",
		offset: "value",
		id: "value",
		text: "value",
		"exclude-current": "flag",
	});
	const [action = "show"] = parsed.positionals;
	const now = new Date();
	const duty = currentDuty(service, now);
	const enabled = service.settings.enabled !== false;
	if (action === "show") {
		const state = loadMomentState(service.agentDir) ?? null;
		const image = momentImageDataUrl(service.agentDir);
		const due = momentDue(service.agentDir, now, duty);
		const running = Boolean(inspectNamedLock(service.agentDir, "moment", LOCK_MAX_AGE_MS));
		out(
			{
				schema: 1,
				enabled,
				duty,
				state,
				replies: state?.id ? repliesForMoment(service.agentDir, state.id) : [],
				likes: state?.id ? likesForMoment(service.agentDir, state.id) : 0,
				replies_pending: state?.id ? momentReplyPending(service.agentDir, state.id) : false,
				image,
				image_path: momentImagePath(service.agentDir),
				pending: enabled && due.due,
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
	if (action === "history") {
		const limit = Math.min(100, parsePositiveInt(parsed, "limit", 20));
		const offset = parseOffset(parsed);
		const page = await momentHistoryPage(service.agentDir, {
			limit,
			offset,
			includeCurrent: !parsed.flag("exclude-current"),
		});
		out({ schema: 1, ...page }, () =>
			page.items.length === 0
				? "还没有自述"
				: page.items
						.map(
							(item) =>
								`${formatTimeLabel(item.at)}  ${item.is_current ? "此刻" : item.duty === "on" ? "上班" : "不在岗"} · ${item.mood}\n${item.activity}`,
						)
						.join("\n\n"),
		);
		return 0;
	}
	if (action === "image") {
		const requested = text(parsed, "id")?.trim();
		const state = loadMomentState(service.agentDir);
		const id = !requested || requested === "current" ? state?.id : requested;
		if (!id) {
			out({ schema: 1, id: null, image: null, source: null }, () => "还没有自述");
			return 0;
		}
		const large = momentLargeDataUrl(service.agentDir, id);
		const full = id === state?.id ? momentImageDataUrl(service.agentDir) : null;
		const thumb = momentThumbDataUrl(service.agentDir, id);
		const image = large || full || thumb;
		const source = large ? "large" : full ? "full" : thumb ? "thumb" : null;
		out({ schema: 1, id, image, source }, () =>
			image ? (source === "thumb" ? "这条旧自述只保留了头像尺寸" : "已读取自述大图") : "找不到这张自述图片",
		);
		return 0;
	}
	if (action === "like") {
		const requested = text(parsed, "id")?.trim();
		const state = loadMomentState(service.agentDir);
		const momentId = !requested || requested === "current" ? state?.id : requested;
		if (!momentId) throw new Error("还没有自述");
		const likes = await likeMoment(service.agentDir, momentId);
		out({ schema: 1, ok: true, id: momentId, likes }, () => `已喜欢（${likes} 次）`);
		return 0;
	}
	if (action === "reply") {
		const message = text(parsed, "text")?.trim();
		if (!message) throw new Error("--text 不能为空");
		const state = loadMomentState(service.agentDir);
		const momentId = text(parsed, "id")?.trim() || state?.id;
		if (!momentId) throw new Error("还没有自述可以回复");
		const reply = await appendMomentReply(service.agentDir, momentId, "user", message, now);
		spawnDetachedMomentAction(service.agentDir, ["reply-shui", "--id", momentId]);
		out(
			{ schema: 1, ok: true, moment_id: momentId, reply, pending: true },
			() => `已回复这条自述，等 ${service.settings.assistantName} 接话`,
		);
		return 0;
	}
	if (action === "reply-shui") {
		const momentId = text(parsed, "id")?.trim();
		if (!momentId) throw new Error("--id 不能为空");
		const result = await refreshMomentReplies({
			agentDir: service.agentDir,
			cwd: service.cwd,
			momentId,
			now,
		});
		out({ schema: 1, moment_id: momentId, ...result }, () =>
			result.ok
				? result.skipped
					? "已有回复正在生成"
					: `已回复（${result.replies?.length ?? 0} 条留言${result.remembered?.length ? `，记下 ${result.remembered.length} 条备忘` : ""}）`
				: `回复生成失败：${result.error ?? "unknown"}`,
		);
		return result.ok ? 0 : 1;
	}
	if (action === "replies") {
		const state = loadMomentState(service.agentDir);
		const momentId = text(parsed, "id")?.trim() || state?.id;
		if (!momentId) throw new Error("还没有自述");
		const result = momentRepliesState(service.agentDir, momentId);
		out({ schema: 1, ...result }, () =>
			result.replies.length === 0
				? "还没有留言"
				: result.replies
						.map((reply) => `${reply.author === "user" ? "对方" : service.settings.assistantName}：${reply.text}`)
						.join("\n"),
		);
		return 0;
	}
	if (action === "refresh") {
		if (parsed.flag("detach")) {
			if (!enabled) {
				out(
					{ schema: 1, ok: true, skipped: true, reason: "assistant disabled" },
					() => "助理未上班，不自动更新此刻状态",
				);
				return 0;
			}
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
			spawnDetachedMomentAction(service.agentDir, ["refresh"]);
			out({ schema: 1, ok: true, started: true }, () => "已开始生成此刻状态");
			return 0;
		}
		const result = await refreshMoment({
			agentDir: service.agentDir,
			cwd: service.cwd,
			now,
			duty,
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
