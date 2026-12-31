import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectCodingAgents } from "../src/extensions/assistant/agents.ts";
import { executeRun } from "../src/extensions/schedule/runner.ts";
import { createJob, createManualRun } from "../src/extensions/schedule/service.ts";
import { ScheduleStore } from "../src/extensions/schedule/store.ts";

const dirs: string[] = [];
const originalBin = process.env.TON_BIN;
const originalPath = process.env.PATH;
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (originalBin === undefined) delete process.env.TON_BIN;
	else process.env.TON_BIN = originalBin;
	process.env.PATH = originalPath;
	detectCodingAgents({ refresh: true });
});

function setup(script: string, timeoutSeconds = 30) {
	const dir = mkdtempSync(join(tmpdir(), "ton-schedule-run-"));
	dirs.push(dir);
	const bin = join(dir, "fake-ton");
	writeFileSync(bin, script, { mode: 0o755 });
	chmodSync(bin, 0o755);
	process.env.TON_BIN = bin;
	const store = ScheduleStore.open(dir);
	const job = createJob(
		store,
		{ name: "run", cron: "0 * * * *", prompt: "hello\nworld", cwd: dir, timeoutSeconds, executor: "ton" },
		new Date(),
	);
	const manual = createManualRun(store, job.name, new Date());
	store.close();
	return { dir, runId: manual.run.id };
}

describe("schedule runner", () => {
	it("writes the prompt to stdin and records output and stderr", async () => {
		const { dir, runId } = setup(
			"#!/bin/sh\ninput=$(cat)\nprintf 'got:%s\\n' \"$input\"\nprintf 'oops\\n' >&2\nexit 0\n",
		);
		const run = await executeRun(dir, runId);
		expect(run.status).toBe("ok");
		expect(run.outputTail).toContain("got:hello");
		expect(run.errorTail).toContain("oops");
		expect(run.exitCode).toBe(0);
		expect(run.logPath).toBeTruthy();
	});

	it("records a non-zero exit as failed", async () => {
		const { dir, runId } = setup("#!/bin/sh\nexit 3\n");
		const run = await executeRun(dir, runId);
		expect(run.status).toBe("failed");
		expect(run.exitCode).toBe(3);
	});

	it("disables a one-shot job after its run completes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-schedule-oneshot-"));
		dirs.push(dir);
		const bin = join(dir, "fake-ton");
		writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		chmodSync(bin, 0o755);
		process.env.TON_BIN = bin;
		const store = ScheduleStore.open(dir);
		const job = createJob(
			store,
			{
				name: "one-shot",
				cron: "0 9 * * *",
				prompt: "一次性任务",
				cwd: dir,
				timeoutSeconds: 30,
				executor: "ton",
				oneShot: true,
			},
			new Date(),
		);
		const manual = createManualRun(store, job.name, new Date());
		store.close();
		const run = await executeRun(dir, manual.run.id);
		expect(run.status).toBe("ok");
		const after = ScheduleStore.open(dir);
		try {
			expect(after.getJob(job.id)?.oneShot).toBe(true);
			expect(after.getJob(job.id)?.enabled).toBe(false);
		} finally {
			after.close();
		}
	});

	it("runs a prompt job through the configured work Agent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-schedule-workagent-"));
		dirs.push(dir);
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const claude = join(binDir, "claude");
		writeFileSync(claude, "#!/bin/sh\nfor last do :; done\nprintf 'agent:%s\\n' \"$last\"\n", { mode: 0o755 });
		chmodSync(claude, 0o755);
		process.env.PATH = `${binDir}:${originalPath}`;
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify({ codingAgent: "claude" }));
		detectCodingAgents({ refresh: true });
		const store = ScheduleStore.open(dir);
		const job = createJob(
			store,
			{ name: "work", cron: "0 * * * *", prompt: "work prompt body", cwd: dir, executor: "work" },
			new Date(),
		);
		const manual = createManualRun(store, job.name, new Date());
		store.close();
		const run = await executeRun(dir, manual.run.id);
		expect(run.status).toBe("ok");
		expect(run.outputTail).toContain("agent:work prompt body");
	});

	it("lets the ton agent route auto jobs to the configured work Agent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-schedule-auto-work-"));
		dirs.push(dir);
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		const claude = join(binDir, "claude");
		writeFileSync(claude, "#!/bin/sh\nfor last do :; done\nprintf 'agent:%s\\n' \"$last\"\n", { mode: 0o755 });
		chmodSync(claude, 0o755);
		process.env.PATH = `${binDir}:${originalPath}`;
		const fakeTon = join(dir, "fake-ton");
		writeFileSync(
			fakeTon,
			`#!/bin/sh
if echo "$*" | grep -q -- "--no-tools"; then
  cat >/dev/null
  printf '%s\\n' '{"executor":"work","reason":"needs repo edits"}'
else
  input=$(cat)
  printf 'ton:%s\\n' "$input"
fi
`,
			{ mode: 0o755 },
		);
		chmodSync(fakeTon, 0o755);
		process.env.TON_BIN = fakeTon;
		mkdirSync(join(dir, "assistant"), { recursive: true });
		writeFileSync(join(dir, "assistant", "settings.json"), JSON.stringify({ codingAgent: "claude" }));
		detectCodingAgents({ refresh: true });
		const store = ScheduleStore.open(dir);
		const job = createJob(
			store,
			{ name: "auto-work", cron: "0 * * * *", prompt: "work prompt body", cwd: dir },
			new Date(),
		);
		const manual = createManualRun(store, job.name, new Date());
		store.close();
		const run = await executeRun(dir, manual.run.id);
		expect(run.status).toBe("ok");
		expect(run.outputTail).toContain("[dispatch] auto -> work");
		expect(run.outputTail).toContain("agent:work prompt body");
	});

	it("lets the ton agent keep a simple auto job on the ton agent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-schedule-auto-ton-"));
		dirs.push(dir);
		const fakeTon = join(dir, "fake-ton");
		writeFileSync(
			fakeTon,
			`#!/bin/sh
if echo "$*" | grep -q -- "--no-tools"; then
  cat >/dev/null
  printf '%s\\n' '{"executor":"ton","reason":"simple reminder"}'
else
  input=$(cat)
  printf 'ton:%s\\n' "$input"
fi
`,
			{ mode: 0o755 },
		);
		chmodSync(fakeTon, 0o755);
		process.env.TON_BIN = fakeTon;
		const store = ScheduleStore.open(dir);
		const job = createJob(
			store,
			{ name: "auto-ton", cron: "0 * * * *", prompt: "simple prompt body", cwd: dir },
			new Date(),
		);
		const manual = createManualRun(store, job.name, new Date());
		store.close();
		const run = await executeRun(dir, manual.run.id);
		expect(run.status).toBe("ok");
		expect(run.outputTail).toContain("[dispatch] auto -> ton");
		expect(run.outputTail).toContain("ton:simple prompt body");
	});

	it("kills a child that exceeds the timeout", async () => {
		const { dir, runId } = setup("#!/bin/sh\nsleep 10\n", 1);
		const started = Date.now();
		const run = await executeRun(dir, runId);
		expect(run.status).toBe("timeout");
		expect(Date.now() - started).toBeLessThan(5000);
	});
});

describe("gated schedule runner", () => {
	function gatedSetup(gateBody: string) {
		const dir = mkdtempSync(join(tmpdir(), "ton-schedule-gate-"));
		dirs.push(dir);
		const gate = join(dir, "gate.sh");
		writeFileSync(gate, `#!/bin/sh\ncat >/dev/null\n${gateBody}\n`, { mode: 0o755 });
		chmodSync(gate, 0o755);
		const bin = join(dir, "fake-ton");
		writeFileSync(bin, "#!/bin/sh\ncat\n", { mode: 0o755 });
		chmodSync(bin, 0o755);
		process.env.TON_BIN = bin;
		const store = ScheduleStore.open(dir);
		const job = createJob(
			store,
			{
				name: "gate",
				kind: "gated",
				cron: "* * * * *",
				prompt: "fallback",
				cwd: dir,
				script: gate,
				executor: "ton",
			},
			new Date(),
		);
		const manual = createManualRun(store, job.name, new Date());
		store.close();
		return { dir, runId: manual.run.id };
	}

	it("does not call the model when the gate says no", async () => {
		const { dir, runId } = gatedSetup('printf \'%s\\n\' \'{"send":false,"reason":"nothing"}\'');
		const run = await executeRun(dir, runId);
		expect(run.status).toBe("gated");
		expect(run.sent).toBe(false);
		expect(run.gate).toBe("nothing");
	});

	it("uses the prompt printed by the gate", async () => {
		const { dir, runId } = gatedSetup('printf \'%s\\n\' \'{"send":true,"prompt":"from gate"}\'');
		const run = await executeRun(dir, runId);
		expect(run.status).toBe("ok");
		expect(run.sent).toBe(true);
		expect(run.outputTail).toContain("from gate");
	});

	it("passes the planned time, not the wall clock, to the gate", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ton-schedule-gatetime-"));
		dirs.push(dir);
		const gate = join(dir, "gate.sh");
		writeFileSync(gate, `#!/bin/sh\ncat > ${join(dir, "input.json")}\nprintf '%s\\n' '{"send":false}'\n`, {
			mode: 0o755,
		});
		chmodSync(gate, 0o755);
		const store = ScheduleStore.open(dir);
		const job = createJob(
			store,
			{ name: "gate", kind: "gated", cron: "* * * * *", prompt: "", cwd: dir, script: gate, executor: "ton" },
			new Date(),
		);
		const manual = createManualRun(store, job.name, new Date());
		store.close();
		await executeRun(dir, manual.run.id);
		const input = JSON.parse(readFileSync(join(dir, "input.json"), "utf8")) as { trigger: { scheduled_for: string } };
		expect(input.trigger.scheduled_for).toBe(manual.run.scheduledFor);
	});

	it("treats an invalid gate output as an error", async () => {
		const { dir, runId } = gatedSetup("printf '%s\\n' 'not json'");
		const run = await executeRun(dir, runId);
		expect(run.status).toBe("error");
		expect(run.sent).toBe(false);
	});

	it("clears a stale gate error after a later successful check", async () => {
		const { dir, runId } = gatedSetup("printf '%s\\n' 'not json'");
		const failed = await executeRun(dir, runId);
		expect(failed.status).toBe("error");
		let store = ScheduleStore.open(dir);
		expect(store.getJob("gate")?.lastStatus).toBe("error");
		const next = createManualRun(store, "gate", new Date());
		store.close();
		const gate = join(dir, "gate.sh");
		writeFileSync(gate, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{"send":false,"reason":"recovered"}'\n`, {
			mode: 0o755,
		});
		chmodSync(gate, 0o755);
		const run = await executeRun(dir, next.run.id);
		expect(run.status).toBe("gated");
		store = ScheduleStore.open(dir);
		const job = store.getJob("gate");
		expect(job?.lastStatus ?? null).toBeNull();
		expect(job?.lastRunAt ?? null).toBeNull();
		expect(job?.lastCheckedAt).toBeTruthy();
		expect(job?.lastGate).toBe("recovered");
		expect(store.listRuns(job?.id ?? "", 10)).toHaveLength(0);
		store.close();
	});
});
