import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	autoRunPath,
	clearAutoRunHandle,
	readAutoRunHandle,
	registerAutoRunHandle,
	updateAutoRunChild,
} from "../src/extensions/assistant/auto.ts";
import { chatHistory } from "../src/extensions/assistant/chat.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { AssistantStore } from "../src/extensions/assistant/store.ts";
import type { Candidate } from "../src/extensions/assistant/types.ts";
import { verifyAgentItem } from "../src/extensions/assistant/verify.ts";

const dirs: string[] = [];
const services: AssistantService[] = [];
const childPids: number[] = [];

afterEach(async () => {
	for (const service of services.splice(0)) await service.close();
	for (const pid of childPids.splice(0)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-controls-"));
	dirs.push(dir);
	return dir;
}

function candidate(key: string, now: Date): Candidate {
	return {
		id: "c1",
		server: "ton-memory",
		stream: "tasks",
		itemKey: `task:${key}`,
		title: "写个测试",
		context: "",
		urgencyHint: "P2",
		observedAt: now.toISOString(),
		suggested: "none",
		payload: {},
	};
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
	}
}

async function waitDead(pid: number): Promise<boolean> {
	for (let i = 0; i < 40; i += 1) {
		if (!alive(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return !alive(pid);
}

async function verifiedFailure(agentDir: string): Promise<string> {
	const now = new Date("2026-12-31T10:00:00Z");
	const store = AssistantStore.open(agentDir);
	const item = store.insertItem(candidate("verify", now), now);
	store.event({ now, actor: "system", action: "auto_handle", itemId: item.id, detail: { result: "launched" } });
	store.event({
		now,
		actor: "agent",
		action: "agent_note",
		itemId: item.id,
		detail: { status: "done", message: "做完了" },
	});
	store.close();
	const verification = await verifyAgentItem(agentDir, item.id);
	expect(verification).toMatchObject({ checked: true, verdict: "blocked" });
	return item.id;
}

describe("stopping running work agents", () => {
	it("tracks the wrapper and child pids and clears the handle", () => {
		const dir = setup();
		const now = new Date("2026-12-31T10:00:00Z");
		registerAutoRunHandle(dir, "itm_1", now);
		expect(readAutoRunHandle(dir, "itm_1")).toMatchObject({ item_id: "itm_1", pid: process.pid });
		updateAutoRunChild(dir, "itm_1", 424242);
		expect(readAutoRunHandle(dir, "itm_1")?.child_pid).toBe(424242);
		clearAutoRunHandle(dir, "itm_1");
		expect(readAutoRunHandle(dir, "itm_1")).toBeUndefined();
		expect(existsSync(autoRunPath(dir, "itm_1"))).toBe(false);
	});

	it("kills the running process tree and marks the item as cancelled", async () => {
		const dir = setup();
		const now = new Date("2026-12-31T10:00:00Z");
		const service = new AssistantService({ agentDir: dir, cwd: dir });
		services.push(service);
		const item = service.store.insertItem(candidate("stop", now), now);
		service.store.updateItem(item.id, { auto_kind: "agent", reported_at: now.toISOString() });
		service.store.setState(item.id, { to: "reported", now, actor: "system", reason: "test" });
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			stdio: "ignore",
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		if (child.pid) childPids.push(child.pid);
		const path = autoRunPath(dir, item.id);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ item_id: item.id, pid: child.pid, started_at: now.toISOString() }));
		service.store.setState(item.id, { to: "working", now, actor: "system", reason: "test" });
		const result = await service.stop(item.id, now);
		expect(result).toMatchObject({ ok: true, stopped: true });
		expect(await waitDead(child.pid ?? 0)).toBe(true);
		expect(existsSync(path)).toBe(false);
		const after = service.store.getItem(item.id);
		expect(after?.state).toBe("reported");
		const events = service.store.eventsForItem(item.id);
		expect(events.some((event) => event.action === "auto_cancelled")).toBe(true);
		const note = events.filter((event) => event.action === "agent_note").at(-1);
		expect(JSON.parse(note?.detail ?? "{}")).toMatchObject({ cancelled: true, status: "blocked" });
	});
});

describe("failed verification decisions", () => {
	it("posts a structured question and lets the user continue with the missing parts", async () => {
		const dir = setup();
		const itemId = await verifiedFailure(dir);
		const question = chatHistory(dir).messages.find((message) => message.kind === "question");
		expect(question).toMatchObject({ ref_item_id: itemId, verification: true });
		expect(question?.text).toContain("验收未通过");

		const spawns: string[] = [];
		const service = new AssistantService({
			agentDir: dir,
			cwd: dir,
			spawnAuto: (itemIdValue) => spawns.push(itemIdValue),
		});
		services.push(service);
		expect(service.inbox().items.find((item) => item.id === itemId)?.verification_failed).toBe(true);
		const result = await service.resolveVerification(itemId, "continue", new Date("2026-12-31T10:05:00Z"));
		expect(result).toMatchObject({ ok: true, decision: "continue" });
		expect(spawns).toEqual([itemId]);
		expect(service.store.getItem(itemId)?.state).toBe("working");
		const messages = chatHistory(dir).messages;
		expect(messages.find((message) => message.id === question?.id)?.resolved_at).toBeTruthy();
		expect(messages.some((message) => message.author === "user" && message.text === "继续补缺项")).toBe(true);
	});

	it("accepts a partial result and closes the item", async () => {
		const dir = setup();
		const itemId = await verifiedFailure(dir);
		const service = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto: () => {} });
		services.push(service);
		const result = await service.resolveVerification(itemId, "accept", new Date("2026-12-31T10:05:00Z"));
		expect(result).toMatchObject({ ok: true, decision: "accept" });
		const item = service.store.getItem(itemId);
		expect(item?.state).toBe("done");
		expect(item?.close_reason).toBe("accepted_partial");
		expect(chatHistory(dir).messages.some((message) => message.text === "接受已完成部分")).toBe(true);
	});

	it("closes a failed verification without accepting it", async () => {
		const dir = setup();
		const itemId = await verifiedFailure(dir);
		const service = new AssistantService({ agentDir: dir, cwd: dir, spawnAuto: () => {} });
		services.push(service);
		const result = await service.resolveVerification(itemId, "close", new Date("2026-12-31T10:05:00Z"));
		expect(result).toMatchObject({ ok: true, decision: "close" });
		const item = service.store.getItem(itemId);
		expect(item?.state).toBe("done");
		expect(item?.close_reason).toBe("verification_closed");
	});
});
