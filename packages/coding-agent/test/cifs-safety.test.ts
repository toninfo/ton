import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CIFS_MOUNTS, CIFS_REDLINE, checkShellCommand } from "../src/core/cifs-safety.ts";
import { setDangerGuardEnabled } from "../src/core/danger-safety.ts";
import { type BashOperations, createBashTool } from "../src/core/tools/bash.ts";
import { autoTaskPrompt } from "../src/extensions/assistant/auto.ts";
import { reviewPrompt } from "../src/extensions/assistant/review.ts";
import { defaultSettings } from "../src/extensions/assistant/settings.ts";
import type { ItemRow } from "../src/extensions/assistant/types.ts";

function item(overrides: Partial<ItemRow> = {}): ItemRow {
	return {
		id: "itm_test",
		title: "测试事项",
		why: "说明",
		context: "",
		state: "reported",
		urgency: "P2",
		server: "ton-memory",
		stream: "tasks",
		first_seen_at: "2026-12-24T08:00:00.000Z",
		last_seen_at: "2026-12-24T08:00:00.000Z",
		reported_at: "2026-12-24T08:00:00.000Z",
		notified_at: null,
		snooze_until: null,
		muted_until: null,
		closed_at: null,
		close_reason: null,
		batch_id: null,
		suggested: "none",
		payload: "{}",
		item_key: "task:test",
		auto_kind: "agent",
		needs_approval: 0,
		needs_answer: 0,
		...overrides,
	};
}

function allowed(command: string, cwd?: string): void {
	expect(checkShellCommand(command, cwd), command).toEqual({ ok: true });
}

function blocked(command: string, cwd?: string, pattern?: RegExp): void {
	const result = checkShellCommand(command, cwd);
	expect(result.ok, command).toBe(false);
	if (!result.ok && pattern) expect(result.reason).toMatch(pattern);
}

describe("CIFS safety guard", () => {
	it("contains the shared redline and known mounts", () => {
		expect(CIFS_REDLINE).toContain("ssh host 'timeout -k 5 20 ...'");
		expect(CIFS_REDLINE).toContain("find <dir> -xdev");
		expect(CIFS_REDLINE).toContain("--exclude-dir=preupdate");
		expect(CIFS_REDLINE).toContain("并加 -I");
		for (const paths of Object.values(CIFS_MOUNTS)) {
			for (const path of paths) expect(CIFS_REDLINE).toContain(path);
		}
		expect(
			autoTaskPrompt(item(), defaultSettings(), { memories: [], kb: [], skills: [], lessons: [] }, []),
		).toContain(CIFS_REDLINE);
		expect(reviewPrompt(item(), defaultSettings(), "- 旧记录")).toContain(CIFS_REDLINE);
	});

	it("requires a remote timeout on CIFS hosts and remote scans", () => {
		blocked("ssh root@192.168.1.8 'uptime'", undefined, /远端 timeout/);
		blocked("ssh root@192.168.1.8", undefined, /远端 timeout/);
		blocked("ssh -o BatchMode=yes root@192.168.1.8 'ps -ef'", undefined, /远端 timeout/);
		blocked("timeout 10 ssh root@192.168.1.8 'uptime'", undefined, /远端 timeout/);
		blocked("ssh root@192.168.1.8 -- uptime", undefined, /远端 timeout/);
		blocked("ssh 2.4 'grep -rn foo /tmp/x'", undefined, /远端 timeout/);
		blocked("ssh -T root@gcp-host -- grep -rn foo /tmp/x", undefined, /远端 timeout/);
		allowed("ssh root@192.168.1.8 'timeout -k 5 20 uptime'");
		allowed("ssh root@192.168.1.8 -- timeout -k 5 20 uptime");
		allowed("ssh -T -o BatchMode=yes root@192.168.1.8 'timeout -k 5 20 bash -lc \"hostname; date\"'");
		allowed("ssh -V");
		allowed("ssh -G root@192.168.1.8");
	});

	it("allows non-scan deploy commands on non-CIFS hosts", () => {
		allowed('ssh 2.4 "pwsh -NoProfile -ExecutionPolicy Bypass -File C:/Users/Silen/ton-deploy-windows.ps1"');
		allowed("ssh -T -o BatchMode=yes silen@compute.host -- mkdir -p /tmp/ton-web");
		allowed("ssh -T root@gcp-host -- timeout -k 5 60 mkdir -p /tmp/ton-web");
		blocked("ssh 2.4 'find / -name x'", undefined, /远端 timeout/);
	});

	it("blocks find / without -xdev or a CIFS prune", () => {
		blocked("find / -maxdepth 6 -name ai.conf", undefined, /find \//);
		blocked("find / -name ai.conf 2>/dev/null", undefined, /find \//);
		blocked("find /data/opennews/nginx -name '*.conf'", undefined, /find \//);
		blocked("find / -path /proc -prune -o -name x -print", undefined, /find \//);
		allowed("find / -xdev -name ai.conf");
		allowed("find / -mount -name ai.conf");
		allowed("find / -path /data/remote -prune -o -name ai.conf -print");
		allowed("find /home/work/github/ton -name ai.conf");
		allowed("find . -name ai.conf", "/home/work/github/ton");
	});

	it("guards recursive grep on CIFS roots and parent paths", () => {
		blocked("grep -rn 'upstream servicelist' -A8 /data/opennews/nginx/", undefined, /递归 grep/);
		blocked("grep -R foo /data", undefined, /递归 grep/);
		blocked("grep --recursive foo /data/remote/files", undefined, /递归 grep/);
		blocked("grep -r foo .", "/data/opennews/nginx", /递归 grep/);
		blocked(
			"grep -rn --exclude-dir=preupdate --exclude-dir=remote --exclude-dir=files foo /data/opennews/nginx/",
			undefined,
			/递归 grep/,
		);
		blocked(
			"grep -rn --exclude-dir=preupdate --exclude-dir=remote --exclude-dir=files --exclude-dir=jy_files foo /data/opennews/nginx/",
			undefined,
			/-I/,
		);
		allowed(
			"grep -rnI --exclude-dir=preupdate --exclude-dir=remote --exclude-dir=files --exclude-dir=jy_files foo /data/opennews/nginx/",
		);
		allowed("grep -rn foo /data/opennews/nginx/conf.d/service.conf");
		allowed("grep -r foo /home/work/github/ton/packages");
		allowed("grep -r '/data/opennews/nginx' /home/work/github/ton");
		allowed("grep -rn --exclude-dir=preupdate -I foo /home/work/github/ton");
	});

	it("also guards bash commands nested in SSH timeout wrappers", () => {
		blocked('ssh root@192.168.1.8 "timeout -k 5 20 grep -rn foo /data/opennews/nginx/"', undefined, /递归 grep/);
		blocked('ssh root@192.168.1.8 "timeout -k 5 20 find / -name ai.conf"', undefined, /find \//);
		allowed('ssh root@192.168.1.8 "timeout -k 5 20 grep -rn foo /data/opennews/nginx/conf.d/service.conf"');
	});

	it("does not false-positive on quoted text or normal commands", () => {
		allowed("echo \"ssh host 'find /' && grep -r x /data\"");
		allowed("git status");
		allowed("grep -rn foo packages/coding-agent/src");
		allowed("find packages/coding-agent/src -name '*.ts'");
		allowed("scp /tmp/a root@192.168.1.8:/tmp/a");
	});
});

describe("Bash tool guard", () => {
	it("blocks dangerous commands before spawning the shell", async () => {
		let calls = 0;
		const operations: BashOperations = {
			exec: async () => {
				calls += 1;
				return { exitCode: 0 };
			},
		};
		const dir = mkdtempSync(join(tmpdir(), "ton-cifs-guard-"));
		try {
			const tool = createBashTool(dir, { operations });
			await expect(tool.execute("c1", { command: "grep -rn x /data/opennews/nginx/" })).rejects.toThrow(
				/CIFS 安全拦截/,
			);
			expect(calls).toBe(0);
			await tool.execute("c2", { command: "echo ok" });
			expect(calls).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("blocks catastrophic commands when the danger guard is enabled in-process", async () => {
		let calls = 0;
		const operations: BashOperations = {
			exec: async () => {
				calls += 1;
				return { exitCode: 0 };
			},
		};
		const dir = mkdtempSync(join(tmpdir(), "ton-danger-guard-"));
		const previous = process.env.TON_DANGER_GUARD;
		delete process.env.TON_DANGER_GUARD;
		setDangerGuardEnabled(true);
		try {
			const tool = createBashTool(dir, { operations });
			await expect(tool.execute("d1", { command: "rm -rf /" })).rejects.toThrow(/极其危险/);
			expect(calls).toBe(0);
			await tool.execute("d2", { command: "echo ok" });
			expect(calls).toBe(1);
		} finally {
			setDangerGuardEnabled(false);
			if (previous !== undefined) process.env.TON_DANGER_GUARD = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
