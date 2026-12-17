import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	appendMomentReply,
	loadMomentState,
	momentDue,
	momentHistoryPage,
	momentImagePath,
	momentRepliesState,
	refreshMoment,
	refreshMomentReplies,
} from "../src/extensions/assistant/moment.ts";
import { getAssistantDir } from "../src/extensions/assistant/paths.ts";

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
	it("lets the model choose freely both on and off duty", async () => {
		const agentDir = setup();
		const now = new Date("2026-12-15T07:00:00.000Z");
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
			triageModel: "deepseek-flash",
			complete,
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
		expect(momentDue(agentDir, new Date("2026-12-16T07:00:00.000Z"), "off").due).toBe(true);
		const later = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date("2026-12-15T08:00:00.000Z"),
			duty: "off",
			triageModel: "deepseek-flash",
			complete,
			imageBytes: async () => Buffer.from("fake-png"),
		});
		expect(later.skipped).toBe(true);
		const onDuty = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date("2026-12-15T09:00:00.000Z"),
			duty: "on",
			triageModel: "deepseek-flash",
			complete: async (_system: string, user: string) => {
				promptSeen = user;
				return JSON.stringify({
					activity: "边喝茶边把简历里的错字改了",
					mood: "轻松专注",
					narrative: "上班时间，先泡了杯茶，顺手把该改的东西改完。",
					scene: "at a tidy desk with a cup of tea, checking notes",
				});
			},
			imageBytes: async () => Buffer.from("fake-png-on"),
		});
		expect(onDuty.ok).toBe(true);
		expect(promptSeen).toContain("在上班");
		expect(onDuty.state?.duty).toBe("on");
		expect(onDuty.state?.activity).toContain("喝茶");
	});

	it("retries a failed portrait without regenerating the story", async () => {
		const agentDir = setup();
		const now = new Date("2026-12-15T07:00:00.000Z");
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
			triageModel: "deepseek-flash",
			complete,
			imageBytes: async () => {
				throw new Error("image down");
			},
		});
		expect(failed.ok).toBe(false);
		expect(textCalls).toBe(1);
		expect(loadMomentState(agentDir)?.narrative).toContain("加会儿班");
		expect(existsSync(momentImagePath(agentDir))).toBe(false);
		expect(momentDue(agentDir, new Date("2026-12-15T07:02:00.000Z"), "on")).toMatchObject({
			due: false,
			reason: "backoff",
		});
		const retryAt = new Date("2026-12-15T07:10:00.000Z");
		expect(momentDue(agentDir, retryAt, "on")).toMatchObject({ due: true, textDue: false, imageDue: true });
		const retried = await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: retryAt,
			duty: "on",
			triageModel: "deepseek-flash",
			complete,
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
			now: new Date("2026-12-15T07:00:00.000Z"),
			duty: "on",
			triageModel: "deepseek-flash",
			complete,
			imageBytes: async () => TINY_PNG,
		});
		expect(first.ok).toBe(true);
		expect(first.state?.id).toMatch(/^m-/);
		await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date("2026-12-15T09:00:00.000Z"),
			duty: "off",
			triageModel: "deepseek-flash",
			complete,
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
			now: new Date("2026-12-16T07:00:00.000Z"),
			duty: "on",
			triageModel: "deepseek-flash",
			complete,
			imageBytes: async () => TINY_PNG,
		});
		const momentId = first.state!.id!;
		await appendMomentReply(
			agentDir,
			momentId,
			"user",
			"今天辛苦啦，晚上早点休息。",
			new Date("2026-12-16T07:05:00.000Z"),
		);
		const replied = await refreshMomentReplies({
			agentDir,
			cwd: agentDir,
			momentId,
			now: new Date("2026-12-16T07:06:00.000Z"),
			triageModel: "deepseek-flash",
			delayMs: 0,
			complete: async (_system: string, prompt: string) => {
				expect(prompt).toContain("回复必须符合当前时刻和当前日期");
				return JSON.stringify({ reply: "知道啦，等忙完就歇会儿。", mood: "被关心后有点开心" });
			},
		});
		expect(replied.ok).toBe(true);
		expect(replied.replies?.map((reply) => reply.author)).toEqual(["user", "shui"]);
		expect(replied.replies?.[1]?.text).toBe("知道啦，等忙完就歇会儿。");
		expect(loadMomentState(agentDir)?.mood).toBe("被关心后有点开心");
		expect(momentRepliesState(agentDir, momentId).replies).toHaveLength(2);

		const history = await momentHistoryPage(agentDir);
		expect(history.items[0]?.replies).toHaveLength(2);
		await appendMomentReply(agentDir, momentId, "user", "别忘了喝水。", new Date("2026-12-16T07:07:00.000Z"));
		const second = await refreshMomentReplies({
			agentDir,
			cwd: agentDir,
			momentId,
			now: new Date("2026-12-16T07:08:00.000Z"),
			triageModel: "deepseek-flash",
			delayMs: 0,
			complete: async () => JSON.stringify({ reply: "好，这就去倒。", mood: "轻快" }),
		});
		expect(second.replies?.map((reply) => reply.author)).toEqual(["user", "shui", "user", "shui"]);
		expect(loadMomentState(agentDir)?.mood).toBe("轻快");

		await refreshMoment({
			agentDir,
			cwd: agentDir,
			now: new Date("2026-12-17T07:00:00.000Z"),
			duty: "on",
			triageModel: "deepseek-flash",
			complete,
			imageBytes: async () => TINY_PNG,
		});
		expect(promptSeen).toContain("你和亮哥最近的留言交流");
		expect(promptSeen).toContain("今天辛苦啦，晚上早点休息。");
	});
});
