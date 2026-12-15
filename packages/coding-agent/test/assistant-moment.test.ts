import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadMomentState, momentDue, momentImagePath, refreshMoment } from "../src/extensions/assistant/moment.ts";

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
});
