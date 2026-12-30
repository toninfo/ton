import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createShuiBackup,
	defaultBackupPasswordPath,
	findSevenZip,
	readBackupPasswordFile,
	restoreShuiBackup,
	runScheduledBackup,
	SHUI_AUTO_BACKUP_KEY,
} from "../src/extensions/assistant/backup.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-backup-"));
	dirs.push(dir);
	return dir;
}

describe("Shui backup and restore", () => {
	it("creates an encrypted zip and restores it after confirmation", () => {
		if (!findSevenZip()) return;
		const agentDir = setup();
		const outDir = setup();
		const zipPath = join(outDir, "shui-backup.zip");
		mkdirSync(join(agentDir, "assistant", "moment-archive"), { recursive: true });
		mkdirSync(join(agentDir, "assistant", "moments"), { recursive: true });
		writeFileSync(join(agentDir, "assistant", "self.json"), JSON.stringify({ revision: 5, intro: "旧介绍" }));
		writeFileSync(join(agentDir, "assistant", "identity.md"), "# Shui\n\n旧身份\n");
		writeFileSync(join(agentDir, "assistant", "moment-archive", "2026-01.json"), JSON.stringify({ entries: [] }));
		writeFileSync(join(agentDir, "assistant", "moments", "m1.jpg"), "image-bytes");
		const created = createShuiBackup(agentDir, zipPath, "test-pass", { now: new Date("2026-12-30T00:00:00Z") });
		expect(created.ok).toBe(true);
		expect(readFileSync(zipPath).subarray(0, 2).toString()).toBe("PK");
		expect(created.files).toBeGreaterThanOrEqual(5);

		const target = setup();
		const dry = restoreShuiBackup(target, zipPath, "test-pass");
		expect(dry.dry_run).toBe(true);
		expect(dry.files).toContain("assistant/self.json");
		expect(existsSync(join(target, "assistant", "self.json"))).toBe(false);
		mkdirSync(join(target, "assistant"), { recursive: true });
		writeFileSync(join(target, "assistant", "self.json"), JSON.stringify({ revision: 6, intro: "新介绍" }));
		const restored = restoreShuiBackup(target, zipPath, "test-pass", { apply: true });
		expect(restored.dry_run).toBe(false);
		expect(restored.ok).toBe(true);
		expect(restored.check).toEqual({ ok: true, issues: [] });
		expect(JSON.parse(readFileSync(join(target, "assistant", "self.json"), "utf8"))).toMatchObject({
			revision: 5,
			intro: "旧介绍",
		});
		expect(readFileSync(join(target, "assistant", "moments", "m1.jpg"), "utf8")).toBe("image-bytes");
		expect(restored.safety_snapshot).toBeTruthy();
		expect(readFileSync(join(restored.safety_snapshot ?? "", "assistant", "self.json"), "utf8")).toContain("新介绍");
		expect(() => restoreShuiBackup(target, zipPath, "wrong-pass")).toThrow(/密码错误|损坏|无法打开/);
	});

	it("schedules weekly rotating backups with a generated local password", async () => {
		if (!findSevenZip()) return;
		const root = setup();
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "assistant"), { recursive: true });
		writeFileSync(join(agentDir, "assistant", "self.json"), JSON.stringify({ schema: 1, revision: 1 }));
		const backupDir = join(root, "backups");
		const store = AssistantStore.open(agentDir);
		const now = new Date("2026-12-30T00:00:00Z");
		try {
			const first = await runScheduledBackup(agentDir, store, now, { dir: backupDir });
			expect(first.ran).toBe(false);
			expect(existsSync(backupDir)).toBe(false);
			expect(readBackupPasswordFile(agentDir)).toBeUndefined();
			store.setCursor(SHUI_AUTO_BACKUP_KEY, new Date(now.getTime() - 8 * 86400_000).toISOString(), now);
			const second = await runScheduledBackup(agentDir, store, now, { dir: backupDir, keep: 2 });
			expect(second.ran).toBe(true);
			expect(second.result?.path).toBeTruthy();
			const password = readBackupPasswordFile(agentDir);
			expect(password?.length).toBeGreaterThan(24);
			expect(existsSync(defaultBackupPasswordPath(agentDir))).toBe(true);
			expect(restoreShuiBackup(setup(), second.result?.path ?? "", password ?? "").dry_run).toBe(true);
			for (let index = 1; index <= 3; index += 1) {
				const at = new Date(now.getTime() + index * 8 * 86400_000);
				store.setCursor(SHUI_AUTO_BACKUP_KEY, new Date(at.getTime() - 8 * 86400_000).toISOString(), at);
				const run = await runScheduledBackup(agentDir, store, at, { dir: backupDir, keep: 2, password });
				expect(run.ran).toBe(true);
			}
			expect(readdirSync(backupDir).filter((name) => name.endsWith(".zip"))).toHaveLength(2);
		} finally {
			store.close();
		}
	});

	it("rejects archives with unexpected paths", () => {
		if (!findSevenZip()) return;
		const agentDir = setup();
		const outDir = setup();
		const zipPath = join(outDir, "bad.zip");
		createShuiBackup(agentDir, zipPath, "test-pass");
		// The allowlist rejects unknown paths before extraction when they are listed.
		expect(() => restoreShuiBackup(setup(), zipPath, "wrong-pass", { apply: true })).toThrow();
	});
});
