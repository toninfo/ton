import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatHistory } from "../src/extensions/assistant/chat.ts";
import { AssistantService } from "../src/extensions/assistant/service.ts";
import { updateSettings } from "../src/extensions/assistant/settings.ts";
import {
	addSupportColleague,
	authenticateSupportToken,
	createSupportRequest,
	loadSupportMcpConfig,
	removeSupportColleague,
	rotateSupportColleagueToken,
	setSupportMcpServer,
	supportRequestStatus,
	updateSupportColleague,
} from "../src/extensions/assistant/support-mcp.ts";
import { startSupportMcpServer } from "../src/extensions/assistant/support-mcp-http.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): string {
	const dir = mkdtempSync(join(tmpdir(), "ton-support-mcp-"));
	dirs.push(dir);
	return dir;
}

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

describe("support-mcp tokens", () => {
	it("adds, authenticates, limits, rotates, updates and removes colleagues", () => {
		const dir = setup();
		const added = addSupportColleague(dir, { name: "张三", note: "测试", dailyCalls: 2 });
		expect(added.token).toMatch(/^shui_/);
		expect(added.colleague).toMatchObject({ name: "张三", note: "测试", dailyCalls: 2, hasToken: true });
		expect(JSON.stringify(added.colleague)).not.toContain(added.token);

		const auth = authenticateSupportToken(dir, added.token);
		expect(auth.ok).toBe(true);
		if (auth.ok) expect(auth.colleague.name).toBe("张三");
		expect(authenticateSupportToken(dir, added.token).ok).toBe(true);
		expect(authenticateSupportToken(dir, added.token)).toEqual({ ok: false, reason: "limit" });
		expect(authenticateSupportToken(dir, "shui_wrong")).toEqual({ ok: false, reason: "invalid" });

		updateSupportColleague(dir, added.colleague.id, { enabled: false });
		expect(authenticateSupportToken(dir, added.token)).toEqual({ ok: false, reason: "invalid" });
		updateSupportColleague(dir, added.colleague.id, { enabled: true, dailyCalls: 0 });

		const rotated = rotateSupportColleagueToken(dir, added.colleague.id);
		expect(rotated.token).not.toBe(added.token);
		expect(authenticateSupportToken(dir, added.token).ok).toBe(false);
		expect(authenticateSupportToken(dir, rotated.token).ok).toBe(true);

		expect(removeSupportColleague(dir, added.colleague.id)).toBe(true);
		expect(loadSupportMcpConfig(dir).colleagues).toHaveLength(0);
		expect(authenticateSupportToken(dir, rotated.token).ok).toBe(false);
	});

	it("is disabled and cannot be enabled while the assistant is off duty", () => {
		const dir = setup();
		const added = addSupportColleague(dir, { name: "赵六" });
		setSupportMcpServer(dir, { enabled: true });
		expect(authenticateSupportToken(dir, added.token).ok).toBe(true);
		updateSettings(dir, { enabled: false });
		expect(authenticateSupportToken(dir, added.token)).toEqual({ ok: false, reason: "off" });
		setSupportMcpServer(dir, { enabled: false });
		expect(() => setSupportMcpServer(dir, { enabled: true })).toThrow("助理未上班");
	});
});

describe("support-mcp HTTP server", () => {
	it("requires a token and serves profile and tools", async () => {
		const dir = setup();
		const port = await freePort();
		setSupportMcpServer(dir, { enabled: true, host: "127.0.0.1", port });
		const added = addSupportColleague(dir, { name: "李四" });
		const handle = await startSupportMcpServer(dir);
		try {
			const endpoint = `http://127.0.0.1:${port}/mcp`;
			const unauthorized = await fetch(endpoint, { method: "POST", body: "{}" });
			expect(unauthorized.status).toBe(401);

			const call = async (method: string, params: Record<string, unknown> = {}, id = 1) => {
				const response = await fetch(endpoint, {
					method: "POST",
					headers: { Authorization: `Bearer ${added.token}`, "Content-Type": "application/json" },
					body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
				});
				expect(response.status).toBe(200);
				return (await response.json()) as { result?: Record<string, unknown> };
			};
			const init = await call("initialize");
			expect(init.result?.protocolVersion).toBe("2025-06-18");
			const listed = await call("tools/list", {}, 2);
			const names = ((listed.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name);
			expect(names).toEqual(["shui_profile", "shui_ask", "shui_request", "shui_check"]);
			const profile = await call("tools/call", { name: "shui_profile", arguments: {} }, 3);
			const content = (profile.result?.content ?? []) as Array<{ text: string }>;
			expect(JSON.parse(content[0]?.text ?? "{}")).toMatchObject({ role: "特助" });
		} finally {
			await handle.close();
		}
	});
});

describe("support-mcp requests", () => {
	it("creates an approval request visible in owner chat and tracks rejection", async () => {
		const dir = setup();
		const added = addSupportColleague(dir, { name: "王五" });
		const colleague = loadSupportMcpConfig(dir).colleagues[0]!;
		expect(colleague.id).toBe(added.colleague.id);
		const created = await createSupportRequest(dir, colleague, {
			title: "修改测试配置",
			request: "请把测试环境的 foo 配置从 1 改成 2",
		});
		expect(created.status).toBe("pending_approval");
		expect((await supportRequestStatus(dir, colleague.id, created.request_id))?.status).toBe("pending_approval");
		expect(chatHistory(dir).messages.some((message) => message.kind === "question")).toBe(true);
		expect(chatHistory(dir).messages.some((message) => message.text.includes("王五"))).toBe(true);
		expect(await supportRequestStatus(dir, "someone-else", created.request_id)).toBeNull();

		const service = new AssistantService({ agentDir: dir, cwd: dir });
		try {
			await service.reject(created.item_id, "先不要改", new Date());
		} finally {
			await service.close();
		}
		expect((await supportRequestStatus(dir, colleague.id, created.request_id))?.status).toBe("rejected");
	});
});
