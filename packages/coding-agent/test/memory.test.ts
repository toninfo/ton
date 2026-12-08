import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runMemoryCommand, runTaskCommand } from "../src/extensions/memory/cli.ts";
import {
	loadMemoryConfig,
	resolveMemoryRoot,
	saveMemoryConfig,
	validateGithubUrl,
} from "../src/extensions/memory/config.ts";
import { parseFrontmatter, serializeFrontmatter } from "../src/extensions/memory/frontmatter.ts";
import { commitAndPush, ensureRepo, pullRepo } from "../src/extensions/memory/git-sync.ts";
import { createMemoryService, dueMs } from "../src/extensions/memory/service.ts";
import { MemoryStore } from "../src/extensions/memory/store.ts";
import type { MemoryItem, MemoryRepoConfig } from "../src/extensions/memory/types.ts";

function tempAgentDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-memory-"));
}

function capture() {
	const lines: string[] = [];
	return { lines, log: (line: string) => lines.push(line), error: (line: string) => lines.push(`ERR ${line}`) };
}

describe("memory frontmatter", () => {
	it("round-trips YAML frontmatter and body", () => {
		const text = serializeFrontmatter({ id: "abc", title: "标题", tags: ["a", "b"] }, "# Body\n\n内容");
		const parsed = parseFrontmatter(text);
		expect(parsed.data.id).toBe("abc");
		expect(parsed.data.title).toBe("标题");
		expect(parsed.body).toContain("# Body");
	});

	it("tolerates missing frontmatter", () => {
		const parsed = parseFrontmatter("plain text");
		expect(parsed.data).toEqual({});
		expect(parsed.body).toBe("plain text");
	});
});

describe("memory config", () => {
	it("accepts GitHub https URLs only", () => {
		expect(validateGithubUrl("https://github.com/toninfo/note.git")).toContain("github.com");
		expect(() => validateGithubUrl("https://gitlab.com/a/b.git")).toThrow();
		expect(() => validateGithubUrl("http://github.com/a/b.git")).toThrow();
		expect(() => validateGithubUrl("https://token@github.com/a/b.git")).toThrow();
	});

	it("defaults to local mode and round-trips config", () => {
		const agentDir = tempAgentDir();
		const config = loadMemoryConfig(agentDir);
		expect(config.repo).toBeNull();
		expect(resolveMemoryRoot(agentDir, config)).toBe(join(agentDir, "memory", "local"));
		saveMemoryConfig(agentDir, {
			repo: { provider: "github", url: "https://github.com/a/b.git", branch: "main", subdir: "memory" },
			sync: { pullBeforeWrite: true, autoCommit: true, push: true, failOpen: true },
		});
		const loaded = loadMemoryConfig(agentDir);
		expect(loaded.repo?.url).toBe("https://github.com/a/b.git");
		expect(resolveMemoryRoot(agentDir, loaded)).toBe(join(agentDir, "memory", "repo", "memory"));
	});
});

describe("memory store", () => {
	it("writes, lists and moves between status dirs", () => {
		const root = mkdtempSync(join(tmpdir(), "ton-mem-store-"));
		const store = new MemoryStore(root);
		const item: MemoryItem = {
			id: "a1b2c3d4e5f6",
			kind: "note",
			status: "open",
			title: "标题",
			body: "# 标题\n",
			host: "host",
			writer: "test",
			session: "",
			peer: "",
			createdAt: 1796000000,
			updatedAt: 1796000000,
			needsAction: null,
			tags: [],
			links: [],
			path: "",
			meta: {},
		};
		const path = store.save(item);
		expect(existsSync(path)).toBe(true);
		expect(readFileSync(path, "utf8")).toContain("source: ton-memory");
		expect(store.list(["open"])).toHaveLength(1);
		item.status = "done";
		const moved = store.save(item);
		expect(existsSync(moved)).toBe(true);
		expect(existsSync(path)).toBe(false);
		expect(store.list(["done"])).toHaveLength(1);
	});
});

describe("memory service (local mode)", () => {
	it("writes, lists and closes memories", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		const item = await service.write({ title: "测试记忆", body: "内容", kind: "note", tags: ["t"] });
		expect(item.status).toBe("open");
		const open = await service.list({ status: "open" });
		expect(open.map((entry) => entry.id)).toContain(item.id);
		const closed = await service.close(item.id, "done", "已完成");
		expect(closed?.status).toBe("done");
		expect(closed?.outcome).toBe("已完成");
		expect(await service.list({ status: "open" })).toHaveLength(0);
	});

	it("dedupes tasks by idempotency key and handles direction", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		const first = await service.addTask({ title: "催款", idempotencyKey: "k1", due: "2026-12-10" });
		const second = await service.addTask({ title: "催款", idempotencyKey: "k1" });
		expect(second.deduped).toBe(true);
		expect(second.item.id).toBe(first.item.id);
		expect(first.item.needsAction).toBe(true);
		const owes = await service.addTask({ title: "等对方", direction: "owes_me" });
		expect(owes.item.needsAction).toBe(false);
	});

	it("updates and completes tasks, clears fields", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		const { item } = await service.addTask({ title: "写文档", due: "2026-12-01", priority: "P1" });
		const updated = await service.updateTask(item.id, {
			due: "",
			priority: "",
			appendNote: "开始写",
		});
		expect(updated?.due).toBeUndefined();
		expect(updated?.priority).toBeUndefined();
		expect(updated?.body).toContain("开始写");
		const done = await service.doneTask(item.id, "完成");
		expect(done?.status).toBe("done");
		expect(done?.outcome).toBe("完成");
	});

	it("sorts tasks by due date and priority", async () => {
		const agentDir = tempAgentDir();
		const service = createMemoryService(agentDir);
		await service.prepare();
		await service.addTask({ title: "later", due: "2026-12-20" });
		await service.addTask({ title: "sooner", due: "2026-12-01" });
		const byDue = await service.listTasks({ sort: "due" });
		expect(byDue.map((task) => task.title)).toEqual(["sooner", "later"]);
		expect(dueMs("2026-12-01")).toBe(new Date("2026-12-01T23:59").getTime());
	});
});

describe("memory git sync", () => {
	it("clones, commits and pushes to a bare remote", async () => {
		const base = mkdtempSync(join(tmpdir(), "ton-mem-git-"));
		const bare = join(base, "remote.git");
		execFileSync("git", ["init", "--bare", bare]);
		const seedWork = join(base, "seed-work");
		execFileSync("git", ["clone", bare, seedWork]);
		writeFileSync(join(seedWork, "README.md"), "seed\n");
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "README.md"], { cwd: seedWork });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "seed"], { cwd: seedWork });
		execFileSync("git", ["push", "origin", "HEAD:main"], { cwd: seedWork });
		execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: bare });

		const work = join(base, "work");
		const repo: MemoryRepoConfig = {
			provider: "github",
			url: `file://${bare}`,
			branch: "main",
			subdir: "memory",
		};
		await ensureRepo(work, repo);
		expect(existsSync(join(work, "README.md"))).toBe(true);
		mkdirSync(join(work, "memory", "open"), { recursive: true });
		const file = join(work, "memory", "open", "2026-12-02__host__abc.md");
		writeFileSync(file, "---\nid: abc\n---\n");
		const committed = await commitAndPush(work, repo, [file], "test commit");
		expect(committed).toBe(true);
		const log = execFileSync("git", ["--git-dir", bare, "log", "--oneline"], { encoding: "utf8" });
		expect(log).toContain("test commit");
		await pullRepo(work, repo);
	});
});

describe("memory CLI", () => {
	it("adds, lists and closes via commands", async () => {
		const agentDir = tempAgentDir();
		const out = capture();
		expect(await runMemoryCommand(["add", "--title", "CLI 记忆"], { cwd: process.cwd(), agentDir, ...out })).toBe(0);
		expect(out.lines.join("\n")).toContain("CLI 记忆");
		out.lines.length = 0;
		expect(await runMemoryCommand(["list", "--json"], { cwd: process.cwd(), agentDir, ...out })).toBe(0);
		const list = JSON.parse(out.lines[0] ?? "[]") as Array<{ title: string; id: string }>;
		expect(list.some((item) => item.title === "CLI 记忆")).toBe(true);
		const id = list.find((item) => item.title === "CLI 记忆")?.id ?? "";
		expect(
			await runTaskCommand(["add", "--title", "CLI 任务", "--due", "2026-12-05"], {
				cwd: process.cwd(),
				agentDir,
				...out,
			}),
		).toBe(0);
		out.lines.length = 0;
		expect(await runTaskCommand(["list", "--json"], { cwd: process.cwd(), agentDir, ...out })).toBe(0);
		const tasks = JSON.parse(out.lines[0] ?? "[]") as Array<{ title: string }>;
		expect(tasks.some((task) => task.title === "CLI 任务")).toBe(true);
		out.lines.length = 0;
		expect(await runMemoryCommand(["close", id], { cwd: process.cwd(), agentDir, ...out })).toBe(0);
		const dirs = readdirSync(join(agentDir, "memory", "local"));
		expect(dirs).toContain("done");
	});
});
