import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	loadOffDutyState,
	offDutyDue,
	offDutyImagePath,
	refreshOffDuty,
} from "../src/extensions/assistant/off-duty.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ton-offduty-"));
	dirs.push(dir);
	return dir;
}

describe("off-duty moment", () => {
	it("lets the model choose freely and generates a matching portrait", async () => {
		const agentDir = setup();
		const now = new Date("2026-12-15T07:00:00.000Z");
		expect(offDutyDue(agentDir, now)).toMatchObject({ due: true, textDue: true, imageDue: true });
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
		const result = await refreshOffDuty({
			agentDir,
			cwd: agentDir,
			now,
			triageModel: "deepseek-flash",
			complete,
			imageBytes: async () => Buffer.from("fake-png"),
		});
		expect(result.ok).toBe(true);
		expect(result.state?.activity).toBe("在家给小橘猫梳毛");
		expect(result.state?.mood).toBe("松软又满足");
		expect(promptSeen).toContain("你的设定");
		expect(existsSync(offDutyImagePath(agentDir))).toBe(true);
		expect(offDutyDue(agentDir, now).due).toBe(false);
		expect(offDutyDue(agentDir, new Date("2026-12-16T07:00:00.000Z")).due).toBe(true);
		const later = await refreshOffDuty({
			agentDir,
			cwd: agentDir,
			now: new Date("2026-12-15T08:00:00.000Z"),
			triageModel: "deepseek-flash",
			complete,
			imageBytes: async () => Buffer.from("fake-png"),
		});
		expect(later.skipped).toBe(true);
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
		const failed = await refreshOffDuty({
			agentDir,
			cwd: agentDir,
			now,
			triageModel: "deepseek-flash",
			complete,
			imageBytes: async () => {
				throw new Error("image down");
			},
		});
		expect(failed.ok).toBe(false);
		expect(textCalls).toBe(1);
		expect(loadOffDutyState(agentDir)?.narrative).toContain("加会儿班");
		expect(existsSync(offDutyImagePath(agentDir))).toBe(false);
		expect(offDutyDue(agentDir, new Date("2026-12-15T07:02:00.000Z"))).toMatchObject({
			due: false,
			reason: "backoff",
		});
		const retryAt = new Date("2026-12-15T07:10:00.000Z");
		expect(offDutyDue(agentDir, retryAt)).toMatchObject({ due: true, textDue: false, imageDue: true });
		const retried = await refreshOffDuty({
			agentDir,
			cwd: agentDir,
			now: retryAt,
			triageModel: "deepseek-flash",
			complete,
			imageBytes: async () => Buffer.from("fake-png"),
		});
		expect(retried.ok).toBe(true);
		expect(textCalls).toBe(1);
		expect(existsSync(offDutyImagePath(agentDir))).toBe(true);
	});
});
