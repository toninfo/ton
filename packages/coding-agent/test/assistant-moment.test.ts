import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import { extractTerms, lessonsPath, recentLessons } from "../src/extensions/assistant/auto-context.ts";
import { acquireNamedLock } from "../src/extensions/assistant/locks.ts";
import {
	appendMomentReply,
	buildMomentImagePrompt,
	formatRecentRepliesForPrompt,
	likeMoment,
	likesForMoment,
	loadArchivedMomentHistory,
	loadMomentState,
	loadMomentWish,
	momentDue,
	momentHistoryPage,
	momentImagePath,
	momentLargeDataUrl,
	momentPhase,
	momentRepliesState,
	momentReplyPending,
	normalizeDiaryText,
	refreshMoment,
	refreshMomentReplies,
	replyLockName,
	requestMomentRefresh,
	saveMomentState,
} from "../src/extensions/assistant/moment.ts";
import { getAssistantDir } from "../src/extensions/assistant/paths.ts";
import type {
	ShuiMaintenanceRunner,
	ShuiMaintenanceTurnOptions,
} from "../src/extensions/assistant/shui-maintenance.ts";

function fromComplete(complete: (system: string, user: string) => Promise<string> | string): ShuiMaintenanceRunner {
	return async (options: ShuiMaintenanceTurnOptions) => {
		const raw = String(await complete(options.taskInstructions, options.prompt));
		const tool = options.customTools.find(
			(entry: ToolDefinition) => entry.name === "shui_save_moment" || entry.name === "shui_reply_moment",
		);
		if (!tool) throw new Error("missing moment maintenance tool");
		await tool.execute("tool-1", JSON.parse(raw) as never, undefined, undefined, {} as never);
		return { reply: "" };
	};
}

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-moment-"));
	dirs.push(dir);
	return dir;
}

describe("assistant moment", () => {
	it("archives old moment history by month and still returns it in the timeline", async () => {
		const agentDir = setup();
		const history = Array.from({ length: 130 }, (_, index) => ({
			id: `m${index}`,
			at: `2026-${String(Math.floor(index / 60) + 1).padStart(2, "0")}-01T00:00:00.000Z`,
			duty: "off" as const,
			activity: `活动${index}`,
			mood: "平静",
			narrative: `自述${index}`,
			scene: "",
		}));
		saveMomentState(agentDir, {
			schema: 1,
			updated_at: "2026-03-01T00:00:00.000Z",
			duty: "off",
			activity: "当前活动",
			mood: "平静",
			narrative: "当前自述",
			scene: "",
			history,
		});
		expect(loadMomentState(agentDir)?.history).toHaveLength(120);
		const archived = loadArchivedMomentHistory(agentDir);
		expect(archived).toHaveLength(10);
		expect(archived.map((entry) => entry.id)).toContain("m0");
		expect(archived.map((entry) => entry.id)).not.toContain("m10");
		const firstPage = await momentHistoryPage(agentDir, { limit: 100, offset: 0 });
		const secondPage = await momentHistoryPage(agentDir, { limit: 100, offset: 100 });
		expect(firstPage.total).toBe(131);
		expect(secondPage.items.some((item) => item.id === "m0")).toBe(true);
		expect(firstPage.items.some((item) => item.id === "m129")).toBe(true);
		const reply = await appendMomentReply(agentDir, "m0", "user", "旧自述还能留言", new Date("2026-03-02T00:00:00Z"));
		expect(reply.text).toBe("旧自述还能留言");
		expect(await likeMoment(agentDir, "m0")).toBe(1);
		expect(formatRecentRepliesForPrompt(agentDir)).toContain("关于「活动0」");
	});

	it("lets the model choose freely both on and off duty", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 15, 15, 0);
		expect(momentDue(agentDir, now, "off")).toMatchObject({ due: true, textDue: true, imageDue: true });
		let promptSeen = "";
		const complete = async (_system: string, user: string) => {
			promptSeen = user;
			return JSON.stringify({
				activity: "在家给小橘猫梳毛",
				mood: "松软又满足",
				narrative: "下班以后窝在窗边给猫梳毛，阳光晒得人发懒。",
				scene: "sunlit apartment window seat, brushing a ginger cat, oversized cardigan",
			});
		};
		const result = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now,
			duty: "off",
			agentTurn: fromComplete(complete),
			imageBytes: async () => Buffer.from("fake-png"),
		});
		expect(result.ok).toBe(true);
		expect(result.state?.activity).toBe("在家给小橘猫梳毛");
		expect(result.state?.mood).toBe("松软又满足");
		expect(result.state?.duty).toBe("off");
		expect(promptSeen).toContain("不在岗");
		expect(existsSync(momentImagePath(agentDir))).toBe(true);
		expect(momentDue(agentDir, now, "off").due).toBe(false);
		expect(momentDue(agentDir, now, "on")).toMatchObject({ due: true, textDue: true });
		expect(momentDue(agentDir, new Date(2026, 11, 16, 15, 0), "off").due).toBe(true);
		const later = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 15, 16, 0),
			duty: "off",
			agentTurn: fromComplete(complete),
			imageBytes: async () => Buffer.from("fake-png"),
		});
		expect(later.skipped).toBe(true);
		const onDuty = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 15, 17, 0),
			duty: "on",
			agentTurn: fromComplete(async (_system: string, user: string) => {
				promptSeen = user;
				return JSON.stringify({
					activity: "边喝茶边把简历里的错字改了",
					mood: "轻松专注",
					narrative: "上班时间，先泡了杯茶，顺手把该改的东西改完。",
					scene: "at a tidy desk with a cup of tea, checking notes",
				});
			}),
			imageBytes: async () => Buffer.from("fake-png-on"),
		});
		expect(onDuty.ok).toBe(true);
		expect(promptSeen).toContain("在上班");
		expect(onDuty.state?.duty).toBe("on");
		expect(onDuty.state?.activity).toContain("喝茶");
	});

	it("breaks a repeated diary loop and retries a repeated draft once", async () => {
		const agentDir = setup();
		const base = new Date(2026, 11, 16, 10, 0);
		const activities = ["在工位上把便签又看了一遍", "在工位上把便签重新抄了一遍", "在工位上把便签摆开看了一眼"];
		const history = activities.map((activity, index) => ({
			id: `m-old-${index}`,
			at: new Date(base.getTime() - (3 - index) * 3600_000).toISOString(),
			duty: "on",
			phase: "morning",
			activity,
			mood: "安静",
			narrative: `在工位上整理便签。${index}`,
			scene: `desk notes ${index}`,
		}));
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		writeFileSync(
			join(getAssistantDir(agentDir), "moment.json"),
			JSON.stringify({
				schema: 1,
				id: "m-current",
				updated_at: base.toISOString(),
				duty: "on",
				phase: "morning",
				activity: "在工位上把便签又看了一遍",
				mood: "安静",
				narrative: "上午又把便签看了一遍。",
				scene: "desk, notes",
				history,
			}),
		);
		const prompts: string[] = [];
		let calls = 0;
		const result = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(base.getTime() + 30 * 60_000),
			duty: "on",
			force: true,
			agentTurn: fromComplete(async (_system: string, user: string) => {
				prompts.push(user);
				calls += 1;
				if (calls === 1) {
					return JSON.stringify({
						activity: "在工位上把便签叠成一摞",
						mood: "安静",
						narrative: "还在工位上把便签理了理。",
						scene: "desk, notes",
					});
				}
				return JSON.stringify({
					activity: "起身给窗台的绿萝浇水",
					mood: "轻松",
					narrative: "起身走到窗边，给绿萝浇了点水，肩膀松下来。",
					scene: "standing by a sunny window watering a pothos plant",
				});
			}),
			imageBytes: async () => TINY_PNG,
		});
		expect(result.ok).toBe(true);
		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toContain("连续出现「在工位上把便签」");
		expect(prompts[0]).toContain("不是必须续写的剧情");
		expect(prompts[1]).toContain("重复了");
		expect(result.state?.activity).toBe("起身给窗台的绿萝浇水");
		expect(result.state?.narrative).toContain("绿萝");
	});

	it("retries a failed portrait without regenerating the story", async () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 15, 15, 0);
		let textCalls = 0;
		const complete = async () => {
			textCalls += 1;
			return JSON.stringify({
				activity: "泡一杯茶加班",
				mood: "安静",
				narrative: "泡了杯茶，自己决定在家加会儿班。",
				scene: "at a warm desk lamp with tea, working late at home",
			});
		};
		const failed = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now,
			duty: "on",
			agentTurn: fromComplete(complete),
			imageBytes: async () => {
				throw new Error("image down");
			},
		});
		expect(failed.ok).toBe(false);
		expect(textCalls).toBe(1);
		expect(loadMomentState(agentDir)?.narrative).toContain("加会儿班");
		expect(existsSync(momentImagePath(agentDir))).toBe(false);
		expect(momentDue(agentDir, new Date(2026, 11, 15, 15, 2), "on")).toMatchObject({
			due: false,
			reason: "backoff",
		});
		const retryAt = new Date(2026, 11, 15, 15, 10);
		expect(momentDue(agentDir, retryAt, "on")).toMatchObject({ due: true, textDue: false, imageDue: true });
		const retried = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: retryAt,
			duty: "on",
			agentTurn: fromComplete(complete),
			imageBytes: async () => Buffer.from("fake-png"),
		});
		expect(retried.ok).toBe(true);
		expect(textCalls).toBe(1);
		expect(existsSync(momentImagePath(agentDir))).toBe(true);
	});

	it("keeps moment history in newest-first timeline pages with thumbnails", async () => {
		const agentDir = setup();
		let reply = 0;
		const complete = async () => {
			reply += 1;
			return JSON.stringify({
				activity: `活动 ${reply}`,
				mood: `心情 ${reply}`,
				narrative: `自述 ${reply}`,
				scene: `场景 ${reply}`,
			});
		};
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 15, 15, 0),
			duty: "on",
			agentTurn: fromComplete(complete),
			imageBytes: async () => TINY_PNG,
		});
		expect(first.ok).toBe(true);
		expect(first.state?.id).toMatch(/^m-/);
		expect(momentLargeDataUrl(agentDir, first.state!.id!)).toMatch(/^data:image\/(png|jpeg);base64,/);
		await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 15, 17, 0),
			duty: "off",
			agentTurn: fromComplete(complete),
			imageBytes: async () => TINY_PNG,
		});
		const page1 = await momentHistoryPage(agentDir, { limit: 1, offset: 0 });
		expect(page1.total).toBe(2);
		expect(page1.has_more).toBe(true);
		expect(page1.items).toHaveLength(1);
		expect(page1.items[0]).toMatchObject({ activity: "活动 2", is_current: true });
		expect(page1.items[0]!.image).toMatch(/^data:image\/(png|jpeg);base64,/);
		const page2 = await momentHistoryPage(agentDir, { limit: 1, offset: 1 });
		expect(page2.has_more).toBe(false);
		expect(page2.items[0]).toMatchObject({ activity: "活动 1", is_current: false });
		expect(page2.items[0]!.image).toMatch(/^data:image\/(png|jpeg);base64,/);
	});

	it("persists repeated likes per moment", async () => {
		const agentDir = setup();
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 15, 15, 0),
			duty: "on",
			agentTurn: fromComplete(async () =>
				JSON.stringify({ activity: "活动", mood: "开心", narrative: "自述", scene: "场景" }),
			),
			imageBytes: async () => TINY_PNG,
		});
		const id = first.state!.id!;
		expect(likesForMoment(agentDir, id)).toBe(0);
		for (let i = 1; i <= 10; i += 1) expect(await likeMoment(agentDir, id)).toBe(i);
		expect(likesForMoment(agentDir, id)).toBe(10);
		const history = await momentHistoryPage(agentDir);
		expect(history.items.find((item) => item.id === id)?.likes).toBe(10);
		expect(momentRepliesState(agentDir, id).likes).toBe(10);
	});

	it("marks a moment as pending while Shui is preparing a reply", async () => {
		const agentDir = setup();
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 16, 15, 0),
			duty: "on",
			agentTurn: fromComplete(async () =>
				JSON.stringify({
					activity: "在窗边喝茶",
					mood: "平静",
					narrative: "下午在窗边喝茶。",
					scene: "window seat, tea",
				}),
			),
			imageBytes: async () => TINY_PNG,
		});
		const momentId = first.state!.id!;
		await appendMomentReply(agentDir, momentId, "user", "在忙什么？", new Date(2026, 11, 16, 15, 5));
		const lock = await acquireNamedLock(agentDir, replyLockName(momentId), { kind: "assistant" }, 0, 10 * 60_000);
		expect(lock).toBeDefined();
		try {
			expect(momentReplyPending(agentDir, momentId)).toBe(true);
			expect(momentRepliesState(agentDir, momentId).pending).toBe(true);
			const pendingPage = await momentHistoryPage(agentDir);
			expect(pendingPage.items.find((item) => item.id === momentId)?.pending).toBe(true);
		} finally {
			lock?.release();
		}
		expect(momentReplyPending(agentDir, momentId)).toBe(false);
		const settledPage = await momentHistoryPage(agentDir);
		expect(settledPage.items.find((item) => item.id === momentId)?.pending).toBe(false);
	});

	it("migrates legacy history without dropping entries beyond 12", async () => {
		const agentDir = setup();
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		const history = Array.from({ length: 15 }, (_, index) => ({
			at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
			duty: "on",
			activity: `旧活动 ${index}`,
			mood: "旧心情",
			narrative: `旧自述 ${index}`,
			scene: "旧场景",
		}));
		writeFileSync(
			join(getAssistantDir(agentDir), "moment.json"),
			JSON.stringify({
				schema: 1,
				updated_at: "2026-12-16T00:00:00.000Z",
				duty: "on",
				activity: "当前活动",
				mood: "当前心情",
				narrative: "当前自述",
				scene: "当前场景",
				history,
			}),
		);
		const page = await momentHistoryPage(agentDir, { limit: 20, offset: 0 });
		expect(page.total).toBe(16);
		expect(page.items[0]).toMatchObject({ activity: "当前活动", is_current: true });
		expect(page.items.filter((item) => item.id)).toHaveLength(16);
		expect(loadMomentState(agentDir)?.history).toHaveLength(15);
	});

	it("supports flat replies and lets the exchange affect mood and future prompts", async () => {
		const agentDir = setup();
		let promptSeen = "";
		const complete = async (_system: string, user: string) => {
			promptSeen = user;
			return JSON.stringify({
				activity: "在窗边喝茶",
				mood: "平静",
				narrative: "下午在窗边喝茶，等亮哥忙完。",
				scene: "window seat, tea",
			});
		};
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 16, 15, 0),
			duty: "on",
			agentTurn: fromComplete(complete),
			imageBytes: async () => TINY_PNG,
		});
		const momentId = first.state!.id!;
		await appendMomentReply(agentDir, momentId, "user", "今天辛苦啦，晚上早点休息。", new Date(2026, 11, 16, 15, 5));
		const replied = await refreshMomentReplies({
			agentDir,
			cwd: agentDir,
			momentId,
			now: new Date(2026, 11, 16, 15, 6),
			delayMs: 0,
			agentTurn: fromComplete(async (_system: string, prompt: string) => {
				expect(prompt).toContain("回复必须符合当前时刻和当前日期");
				return JSON.stringify({ reply: "知道啦，等忙完就歇会儿。", mood: "被关心后有点开心" });
			}),
		});
		expect(replied.ok).toBe(true);
		expect(replied.replies?.map((reply) => reply.author)).toEqual(["user", "shui"]);
		expect(replied.replies?.[1]?.text).toBe("知道啦，等忙完就歇会儿。");
		expect(loadMomentState(agentDir)?.mood).toBe("被关心后有点开心");
		expect(momentRepliesState(agentDir, momentId).replies).toHaveLength(2);

		const history = await momentHistoryPage(agentDir);
		expect(history.items[0]?.replies).toHaveLength(2);
		await appendMomentReply(agentDir, momentId, "user", "别忘了喝水。", new Date(2026, 11, 16, 15, 7));
		const second = await refreshMomentReplies({
			agentDir,
			cwd: agentDir,
			momentId,
			now: new Date(2026, 11, 16, 15, 8),
			delayMs: 0,
			agentTurn: fromComplete(async () => JSON.stringify({ reply: "好，这就去倒。", mood: "轻快" })),
		});
		expect(second.replies?.map((reply) => reply.author)).toEqual(["user", "shui", "user", "shui"]);
		expect(loadMomentState(agentDir)?.mood).toBe("轻快");

		await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 17, 15, 0),
			duty: "on",
			agentTurn: fromComplete(complete),
			imageBytes: async () => TINY_PNG,
		});
		expect(promptSeen).toContain("你最近的留言交流");
		expect(promptSeen).toContain("今天辛苦啦，晚上早点休息。");
		expect(promptSeen).toContain("要不要在自述里写时间");
		expect(promptSeen).not.toContain("亮哥");
	});

	it("saves durable instructions from a reply as a lesson for later auto work", async () => {
		const agentDir = setup();
		const at = new Date(2026, 11, 17, 16, 0);
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: at,
			duty: "on",
			agentTurn: fromComplete(async () =>
				JSON.stringify({
					activity: "在工位上整理清单",
					mood: "平静",
					narrative: "下午在工位上整理清单。",
					scene: "desk, checklist",
				}),
			),
			imageBytes: async () => TINY_PNG,
		});
		const momentId = first.state!.id!;
		await appendMomentReply(
			agentDir,
			momentId,
			"user",
			"jenkins 前面那个报错，后面再遇到的话可以找 claudecode 修复：先给 214（win-14）的 customize/CBDT_P_ZUIWEN 工作区做 reset --hard HEAD 和 clean -fd，删掉残留的 index.lock，保留 build-super 走增量构建。",
			new Date(at.getTime() + 60_000),
		);
		let systemSeen = "";
		const replied = await refreshMomentReplies({
			agentDir,
			cwd: agentDir,
			momentId,
			now: new Date(at.getTime() + 120_000),
			delayMs: 0,
			agentTurn: fromComplete(async (system: string) => {
				systemSeen = system;
				return JSON.stringify({
					reply: "记下了，下次 214 上 customize 报错就按这套来。",
					mood: "被托付了一点事，认真起来",
					remember:
						"Jenkins 构建失败或 214（win-14）customize/CBDT_P_ZUIWEN 报错时找 claudecode 修复：先 reset --hard HEAD + clean -fd，删 index.lock，保留 build-super 走增量构建。",
				});
			}),
		});
		expect(systemSeen).toContain("remember");
		expect(replied.ok).toBe(true);
		expect(replied.remembered).toHaveLength(1);
		const lessons = readFileSync(lessonsPath(agentDir), "utf8");
		expect(lessons).toContain("用户叮嘱：");
		expect(lessons).toContain("build-super");
		const terms = extractTerms("CBDTPZUIWEN 742 构建失败（39s）\n耗时 39s");
		expect(recentLessons(agentDir, terms).join("\n")).toContain("build-super");

		await appendMomentReply(agentDir, momentId, "user", "辛苦啦。", new Date(at.getTime() + 180_000));
		const casual = await refreshMomentReplies({
			agentDir,
			cwd: agentDir,
			momentId,
			now: new Date(at.getTime() + 240_000),
			delayMs: 0,
			agentTurn: fromComplete(async () => JSON.stringify({ reply: "不辛苦，应该的。", mood: "轻松" })),
		});
		expect(casual.ok).toBe(true);
		expect(casual.remembered).toBeUndefined();
		expect(readFileSync(lessonsPath(agentDir), "utf8").match(/用户叮嘱：/g)).toHaveLength(1);
	});

	it("keeps natural day phases as context without forcing a refresh at every phase change", async () => {
		const agentDir = setup();
		let calls = 0;
		const complete = async () => {
			calls += 1;
			return JSON.stringify({
				activity: `活动 ${calls}`,
				mood: `心情 ${calls}`,
				narrative: `自述 ${calls}`,
				scene: `场景 ${calls}`,
				outfit: `衣服 ${calls}`,
			});
		};
		const refreshAt = (now: Date) =>
			refreshMoment({
				agentDir,
				cwd: agentDir,
				now,
				duty: "on",
				agentTurn: fromComplete(complete),
				imageBytes: async () => TINY_PNG,
			});
		const morning = new Date(2026, 11, 17, 9, 0);
		const first = await refreshAt(morning);
		expect(first.ok).toBe(true);
		expect(first.state?.phase).toBe("morning");
		expect(momentDue(agentDir, new Date(2026, 11, 17, 12, 30), "on").due).toBe(false);
		expect(momentPhase(new Date(2026, 11, 17, 13, 0), "on")).toBe("midday");
		expect(momentPhase(new Date(2026, 11, 17, 16, 0), "on")).toBe("afternoon");
		expect(momentPhase(new Date(2026, 11, 17, 20, 0), "on")).toBe("evening");
		expect(momentPhase(new Date(2026, 11, 17, 22, 30), "on")).toBe("overtime");
		// Stale fallback still wakes her after the longer 4–6h baseline; phase alone is not a trigger.
		const afternoon = new Date(2026, 11, 17, 16, 30);
		expect(momentDue(agentDir, afternoon, "on")).toMatchObject({ due: true, reason: "stale" });
		const second = await refreshAt(afternoon);
		expect(second.state?.phase).toBe("afternoon");
		// Quiet night starts before midnight; crossing 00:00 is not a reset of its own.
		expect(momentDue(agentDir, new Date(2026, 11, 17, 23, 55), "on")).toMatchObject({ due: false, phase: "night" });
		expect(momentDue(agentDir, new Date(2026, 11, 18, 0, 10), "on")).toMatchObject({ due: false, phase: "night" });
	});

	it("keeps the same outfit through the day and frees it after work", async () => {
		const agentDir = setup();
		const prompts: string[] = [];
		let calls = 0;
		const complete = async (_system: string, user: string) => {
			prompts.push(user);
			calls += 1;
			return JSON.stringify({
				activity: `活动 ${calls}`,
				mood: "自在",
				narrative: `自述 ${calls}`,
				scene: `场景 ${calls}`,
				...(calls === 1 ? { outfit: "藏青色针织开衫，白色内搭", next_after_minutes: 180 } : {}),
				...(calls === 3 ? { outfit: "浅色家居卫衣" } : {}),
			});
		};
		const refreshAt = (now: Date) =>
			refreshMoment({
				agentDir,
				cwd: agentDir,
				now,
				duty: "on",
				agentTurn: fromComplete(complete),
				imageBytes: async () => TINY_PNG,
			});
		await refreshAt(new Date(2026, 11, 17, 9, 0));
		const midday = await refreshAt(new Date(2026, 11, 17, 12, 0));
		expect(prompts[1]).toContain("上一刻的衣着参考");
		expect(prompts[1]).toContain("藏青色针织开衫");
		expect(prompts[1]).toContain("也可以随时换一套完全不同的造型");
		expect(midday.state?.outfit).toBe("藏青色针织开衫，白色内搭");
		const evening = await refreshAt(new Date(2026, 11, 17, 19, 30));
		expect(prompts[2]).not.toContain("上一刻的衣着参考");
		expect(evening.state?.outfit).toBe("浅色家居卫衣");
		const state = loadMomentState(agentDir);
		expect(state?.history?.map((entry) => entry.outfit)).toContain("藏青色针织开衫，白色内搭");
		expect(state?.history?.map((entry) => entry.phase)).toContain("midday");

		const kept = buildMomentImagePrompt("same desk, new pose", {
			keepOutfit: true,
			outfit: "藏青色针织开衫",
			hasReference: true,
		});
		expect(kept).toContain("Image 2");
		expect(kept).not.toContain("exact same outfit");
		expect(kept).toContain("may continue or change");
		const free = buildMomentImagePrompt("evening at home", {});
		expect(free).not.toContain("same outfit");
	});

	it("lets a midday delight schedule a follow-up look without changing clothes", async () => {
		const agentDir = setup();
		let calls = 0;
		let secondPrompt = "";
		const complete = async (_system: string, user: string) => {
			calls += 1;
			if (calls === 1) {
				return JSON.stringify({
					activity: "准备去吃午饭",
					mood: "期待",
					narrative: "中午了，去吃顿好的。",
					scene: "standing by the office window before lunch",
					outfit: "米色毛衣，深色长裤",
					next_after_minutes: 45,
				});
			}
			secondPrompt = user;
			return JSON.stringify({
				activity: "吃到了很好吃的牛肉面",
				mood: "超满足",
				narrative: "吃到一碗很好吃的牛肉面，整个人都暖起来了。",
				scene: "happy after a delicious bowl of beef noodles at a small restaurant",
				outfit: "米色毛衣，深色长裤",
			});
		};
		const lunch = new Date(2026, 11, 17, 12, 0);
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: lunch,
			duty: "on",
			agentTurn: fromComplete(complete),
			imageBytes: async () => TINY_PNG,
		});
		expect(first.state?.next_at).toBe(new Date(lunch.getTime() + 45 * 60_000).toISOString());
		expect(momentDue(agentDir, new Date(lunch.getTime() + 10 * 60_000), "on").due).toBe(false);
		const later = new Date(lunch.getTime() + 46 * 60_000);
		expect(momentDue(agentDir, later, "on")).toMatchObject({
			due: true,
			textDue: true,
			reason: "followup",
			keepOutfit: true,
		});
		const second = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: later,
			duty: "on",
			agentTurn: fromComplete(complete),
			imageBytes: async () => TINY_PNG,
		});
		expect(second.ok).toBe(true);
		expect(second.state?.activity).toContain("牛肉面");
		expect(second.state?.outfit).toBe("米色毛衣，深色长裤");
		expect(second.state?.next_at).toBeUndefined();
		expect(secondPrompt).toContain("上一刻的衣着参考");
	});

	it("requests a fresh moment when a reply noticeably shifts her mood", async () => {
		const agentDir = setup();
		const at = new Date(2026, 11, 17, 12, 0);
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: at,
			duty: "on",
			agentTurn: fromComplete(async () =>
				JSON.stringify({
					activity: "在窗边喝茶",
					mood: "平静",
					narrative: "中午在窗边喝茶。",
					scene: "window seat, tea",
					outfit: "白色衬衫",
				}),
			),
			imageBytes: async () => TINY_PNG,
		});
		const momentId = first.state!.id!;
		await appendMomentReply(agentDir, momentId, "user", "中午吃啥好吃的啦？", at);
		const replied = await refreshMomentReplies({
			agentDir,
			cwd: agentDir,
			momentId,
			now: new Date(at.getTime() + 60_000),
			delayMs: 0,
			agentTurn: fromComplete(async () =>
				JSON.stringify({
					reply: "吃到超好吃的小笼包，心情一下亮了。",
					mood: "像被小笼包点亮了",
					mood_shift: "noticeable",
					moment_refresh: true,
					moment_after_minutes: 30,
				}),
			),
		});
		expect(replied.moment_requested).toBe(true);
		expect(loadMomentWish(agentDir)).toMatchObject({
			reason: "mood",
			after_minutes: 30,
			not_before: new Date(at.getTime() + 31 * 60_000).toISOString(),
		});
		expect(momentDue(agentDir, new Date(at.getTime() + 3 * 60_000), "on").due).toBe(false);
		const due = momentDue(agentDir, new Date(at.getTime() + 32 * 60_000), "on");
		expect(due).toMatchObject({ due: true, reason: "mood", keepOutfit: true });
		let promptSeen = "";
		const refreshed = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(at.getTime() + 32 * 60_000),
			duty: "on",
			agentTurn: fromComplete(async (_system: string, user: string) => {
				promptSeen = user;
				return JSON.stringify({
					activity: "吃到小笼包后心情很好",
					mood: "被点亮",
					narrative: "吃到超好吃的小笼包，开心。",
					scene: "happy at a small restaurant",
				});
			}),
			imageBytes: async () => TINY_PNG,
		});
		expect(refreshed.ok).toBe(true);
		expect(refreshed.state?.mood).toBe("被点亮");
		expect(refreshed.state?.outfit).toBe("白色衬衫");
		expect(promptSeen).toContain("上一刻的衣着参考");
		expect(loadMomentWish(agentDir)).toBeUndefined();
	});

	it("forces a fresh moment for an explicit chat look request", async () => {
		const agentDir = setup();
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 18, 15, 0),
			duty: "on",
			agentTurn: fromComplete(async () =>
				JSON.stringify({
					activity: "在工位上改稿",
					mood: "平静",
					narrative: "下午在工位上改稿。",
					scene: "desk, grey cardigan, glasses",
					outfit: "灰色开衫，细框眼镜",
				}),
			),
			imageBytes: async () => TINY_PNG,
		});
		expect(first.ok).toBe(true);
		expect(momentDue(agentDir, new Date(2026, 11, 18, 15, 5), "on").due).toBe(false);
		let promptSeen = "";
		const changed = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 18, 15, 5),
			duty: "on",
			look: "青春一些的衣服，不戴眼镜",
			agentTurn: fromComplete(async (_system: string, user: string) => {
				promptSeen = user;
				return JSON.stringify({
					activity: "换了新衣服在工位",
					mood: "轻快",
					narrative: "换了身青春点的衣服，眼镜也摘了。",
					scene: "bright casual hoodie, no glasses, office desk",
					outfit: "浅色卫衣，不戴眼镜",
				});
			}),
			imageBytes: async () => TINY_PNG,
		});
		expect(changed.ok).toBe(true);
		expect(changed.state?.outfit).toBe("浅色卫衣，不戴眼镜");
		expect(promptSeen).toContain("青春一些的衣服，不戴眼镜");
		expect(promptSeen).toContain("不要沿用上一刻");
		expect(promptSeen).not.toContain("衣着连续性");
		expect(buildMomentImagePrompt("scene", { look: "青春一些的衣服，不戴眼镜" })).toContain("不戴眼镜");
	});

	it("stores an explicit wish with the model-chosen delay instead of firing immediately", () => {
		const agentDir = setup();
		const now = new Date(2026, 11, 17, 12, 0);
		requestMomentRefresh(agentDir, { now, reason: "delight", afterMinutes: 45 });
		expect(loadMomentWish(agentDir)).toMatchObject({
			reason: "delight",
			after_minutes: 45,
			not_before: new Date(now.getTime() + 45 * 60_000).toISOString(),
		});
	});
	it("lets the model skip a scheduled moment without posting and records the trigger", async () => {
		const agentDir = setup();
		const base = new Date(2026, 11, 17, 12, 0);
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: base,
			duty: "on",
			agentTurn: fromComplete(async () =>
				JSON.stringify({
					activity: "在窗边喝茶",
					mood: "平静",
					narrative: "中午在窗边喝茶。",
					scene: "window seat, tea",
					next_after_minutes: 45,
				}),
			),
			imageBytes: async () => TINY_PNG,
		});
		expect(first.state?.next_at).toBe(new Date(base.getTime() + 45 * 60_000).toISOString());
		const later = new Date(base.getTime() + 46 * 60_000);
		expect(momentDue(agentDir, later, "on")).toMatchObject({ due: true, reason: "followup" });
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		writeFileSync(
			join(getAssistantDir(agentDir), "chat.json"),
			JSON.stringify({ messages: [{ author: "user", at: "2026-12-17T04:30:00.000Z", text: "新消息测试" }] }),
		);
		let promptSeen = "";
		const skipped = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: later,
			duty: "on",
			agentTurn: async (options) => {
				promptSeen = options.prompt;
				const tool = options.customTools.find((entry) => entry.name === "shui_skip_moment");
				expect(tool).toBeDefined();
				await tool?.execute("t", { reason: "没有想写的" } as never, undefined, undefined, {} as never);
				return { reply: "" };
			},
		});
		expect(skipped).toMatchObject({ ok: true, agentSkipped: true, trigger: "followup" });
		expect(skipped.state?.activity).toBe("在窗边喝茶");
		expect(skipped.state?.next_at).toBeUndefined();
		expect(skipped.state?.skipped_at).toBe(later.toISOString());
		expect(skipped.state?.trigger).toBe("skip:followup");
		expect(promptSeen).toContain("shui_skip_moment");
		expect(promptSeen).toContain("不必为了发而发");
		expect(promptSeen).toContain("最近真实发生的事");
		expect(promptSeen).toContain("新消息测试");
		expect(momentDue(agentDir, new Date(later.getTime() + 60_000), "on").due).toBe(false);

		requestMomentRefresh(agentDir, { now: later, afterMinutes: 1, source: "user" });
		const skippedNext = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(later.getTime() + 2 * 60_000),
			duty: "on",
			agentTurn: async (options) => {
				const tool = options.customTools.find((entry) => entry.name === "shui_skip_moment");
				await tool?.execute("t", { next_after_minutes: 90 } as never, undefined, undefined, {} as never);
				return { reply: "" };
			},
		});
		expect(skippedNext.state?.next_at).toBe(new Date(later.getTime() + 92 * 60_000).toISOString());
		expect(skippedNext.state?.trigger).toBe("skip:mood");
	});

	it("suppresses automatic wishes at night but still fires an explicit user wish", () => {
		const agentDir = setup();
		mkdirSync(getAssistantDir(agentDir), { recursive: true });
		const night = new Date(2026, 11, 17, 2, 0);
		expect(momentPhase(night, "on")).toBe("night");
		writeFileSync(
			join(getAssistantDir(agentDir), "moment.json"),
			JSON.stringify({
				schema: 1,
				id: "m-night",
				updated_at: new Date(night.getTime() - 4 * 3600_000).toISOString(),
				duty: "on",
				activity: "夜里在窗边",
				mood: "安静",
				narrative: "夜里在窗边坐了一会儿。",
				scene: "window at night",
				image_at: new Date(night.getTime() - 4 * 3600_000).toISOString(),
			}),
		);
		writeFileSync(momentImagePath(agentDir), TINY_PNG);
		requestMomentRefresh(agentDir, { now: night, afterMinutes: 1, source: "auto" });
		expect(momentDue(agentDir, new Date(night.getTime() + 2 * 60_000), "on").due).toBe(false);
		requestMomentRefresh(agentDir, { now: night, afterMinutes: 1, source: "user" });
		expect(momentDue(agentDir, new Date(night.getTime() + 2 * 60_000), "on")).toMatchObject({
			due: true,
			reason: "mood",
		});
	});

	it("does not queue a new moment from a reply unless she explicitly asks", async () => {
		const agentDir = setup();
		const at = new Date(2026, 11, 17, 12, 0);
		const first = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: at,
			duty: "on",
			agentTurn: fromComplete(async () =>
				JSON.stringify({
					activity: "在窗边喝茶",
					mood: "平静",
					narrative: "中午在窗边喝茶。",
					scene: "window seat, tea",
				}),
			),
			imageBytes: async () => TINY_PNG,
		});
		await appendMomentReply(agentDir, first.state!.id!, "user", "下午做什么？", at);
		const replied = await refreshMomentReplies({
			agentDir,
			cwd: agentDir,
			momentId: first.state!.id!,
			now: new Date(at.getTime() + 60_000),
			delayMs: 0,
			agentTurn: fromComplete(async () =>
				JSON.stringify({
					reply: "还没想好。",
					mood: "平静",
					mood_shift: "noticeable",
					moment_after_minutes: 30,
				}),
			),
		});
		expect(replied.ok).toBe(true);
		expect(replied.moment_requested).toBe(false);
		expect(loadMomentWish(agentDir)).toBeUndefined();
	});

	it("normalizes literal backslash-n escapes when saving a moment", async () => {
		const agentDir = setup();
		const result = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date(2026, 11, 17, 12, 0),
			duty: "on",
			agentTurn: fromComplete(async () =>
				JSON.stringify({
					activity: "在窗边喝茶",
					mood: "平静",
					narrative: "第一段。\\n\\n第二段，还是同一句话。",
					scene: "window seat, tea",
				}),
			),
			imageBytes: async () => TINY_PNG,
		});
		expect(result.ok).toBe(true);
		expect(result.state?.narrative).toBe("第一段。\n\n第二段，还是同一句话。");
	});
});

describe("normalizeDiaryText", () => {
	it("turns literal backslash-n into real newlines", () => {
		expect(normalizeDiaryText("第一行\\n第二行")).toBe("第一行\n第二行");
		expect(normalizeDiaryText("灰蓝。\\n\\n昨夜就这么翻篇了。")).toBe("灰蓝。\n\n昨夜就这么翻篇了。");
	});

	it("turns literal backslash-r-backslash-n into a single newline", () => {
		expect(normalizeDiaryText("第一行\\r\\n第二行")).toBe("第一行\n第二行");
		expect(normalizeDiaryText("第一行\\r\\n\\r\\n第二行")).toBe("第一行\n\n第二行");
	});

	it("leaves real newlines unchanged", () => {
		expect(normalizeDiaryText("第一行\n第二行")).toBe("第一行\n第二行");
		expect(normalizeDiaryText("第一行\r\n第二行")).toBe("第一行\r\n第二行");
	});

	it("does not damage ordinary text with r/n combinations or lone backslash-r", () => {
		expect(normalizeDiaryText("普通文本 r/n、rn、return、normal 都不该变")).toBe(
			"普通文本 r/n、rn、return、normal 都不该变",
		);
		expect(normalizeDiaryText("宽松的 \\r 不该被当成换行")).toBe("宽松的 \\r 不该被当成换行");
		expect(normalizeDiaryText("已经转义过的 \\\\n 也不该变")).toBe("已经转义过的 \\\\n 也不该变");
	});
});
