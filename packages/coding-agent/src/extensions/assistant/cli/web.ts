/** `ton assistant web`: LAN iPhone gateway, pairing and device management. */

import { atomicWriteFile } from "../fs-atomic.ts";
import { assistantName } from "../profile/core.ts";
import { AssistantError, type AssistantService } from "../service.ts";
import { assistantIsWorking } from "../support-mcp.ts";
import {
	createPairingCode,
	loadWebConfig,
	pairingStatus,
	publicWebConfig,
	removeWebDevice,
	renameWebDevice,
	setWebServerConfig,
	webBootstrapUrls,
	webHttpsUrls,
	webPidPath,
} from "../web-config.ts";
import { startWebServer } from "../web-http.ts";
import {
	clearWebPid,
	probeWebHealth,
	readWebPid,
	reconcileWebProcess,
	webProcessAlive,
	webProcessStatus,
} from "../web-process.ts";
import { parse, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

function parseBool(value: string | undefined, flag: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (value === "true" || value === "1" || value === "on") return true;
	if (value === "false" || value === "0" || value === "off") return false;
	throw new AssistantError(`${flag} expects true or false`);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const silent: CommandOutput = () => {};

function serverStatus(agentDir: string) {
	const config = loadWebConfig(agentDir);
	const proc = webProcessStatus(agentDir);
	return {
		running: proc.running,
		pid: proc.pid,
		started_at: proc.started_at,
		https_urls: webHttpsUrls(config, agentDir),
		bootstrap_urls: webBootstrapUrls(config, agentDir),
		pairing: pairingStatus(agentDir),
		...publicWebConfig(agentDir, config),
	};
}

async function verifiedServerStatus(agentDir: string) {
	const status = serverStatus(agentDir);
	if (!status.running) return status;
	const config = loadWebConfig(agentDir);
	if (await probeWebHealth(config)) return status;
	return { ...status, running: false, pid: null, started_at: null };
}

function formatStatus(status: Awaited<ReturnType<typeof verifiedServerStatus>>): string {
	const lines = [
		`手机访问：${status.enabled ? "已启用" : "未启用"} · ${status.running ? `运行中（pid ${status.pid}）` : "未运行"}`,
		`HTTPS 地址：${status.https_urls.join("、") || "（没有局域网 IPv4）"}`,
		`证书安装页：${status.bootstrap_urls.join("、") || "（没有局域网 IPv4）"}`,
		`配对码：${status.pairing.active ? `有效至 ${status.pairing.expiresAt}` : "未生成"}`,
		`已配对设备：${status.devices.length} 个`,
	];
	for (const device of status.devices) {
		lines.push(
			`- ${device.name} (${device.id}) ${device.tokenPrefix}… ${device.lastUsedAt ? `最近 ${device.lastUsedAt}` : "未使用"} · 推送 ${device.pushCount}`,
		);
	}
	return lines.join("\n");
}

async function startServer(agentDir: string, out: CommandOutput): Promise<number> {
	const config = loadWebConfig(agentDir);
	if (!config.enabled) throw new AssistantError("手机访问未启用，请先设置 --enabled true");
	const result = await reconcileWebProcess(agentDir);
	if (result.state === "off-duty") throw new AssistantError("助理未上班，不能启动手机访问");
	if (result.state === "failed") {
		throw new AssistantError(`手机访问启动失败${result.error ? `：${result.error}` : ""}`);
	}
	if (result.state === "disabled") throw new AssistantError("手机访问未启用，请先设置 --enabled true");
	if (result.state !== "running" && result.state !== "started") {
		throw new AssistantError(`手机访问状态异常：${result.state}`);
	}
	const next = await verifiedServerStatus(agentDir);
	if (result.state === "running") {
		out({ ...next, schema: 1, ok: true, already: true }, () => `手机访问已在运行（pid ${next.pid}）`);
		return 0;
	}
	out({ ...next, schema: 1, ok: true }, () => `手机访问已启动：${next.bootstrap_urls[0] ?? next.https_urls[0] ?? ""}`);
	return 0;
}

async function stopServer(agentDir: string, out: CommandOutput): Promise<number> {
	const pidFile = readWebPid(agentDir);
	if (!pidFile || !webProcessAlive(pidFile.pid)) {
		clearWebPid(agentDir);
		out({ schema: 1, ok: true, running: false }, () => "手机访问未在运行");
		return 0;
	}
	try {
		process.kill(pidFile.pid, "SIGTERM");
	} catch {
		// Already exited.
	}
	for (let i = 0; i < 20 && webProcessAlive(pidFile.pid); i += 1) await sleep(100);
	if (webProcessAlive(pidFile.pid)) {
		try {
			process.kill(pidFile.pid, "SIGKILL");
		} catch {
			// Already exited.
		}
	}
	clearWebPid(agentDir);
	out({ schema: 1, ok: true, running: false }, () => "手机访问已停止");
	return 0;
}

export async function runWebCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		enabled: "value",
		host: "value",
		port: "value",
		"bootstrap-port": "value",
		"vapid-subject": "value",
		id: "value",
		name: "value",
	});
	const [action = "show"] = parsed.positionals;
	if (action === "show" || action === "status") {
		const status = await verifiedServerStatus(service.agentDir);
		out(status, () => formatStatus(status));
		return 0;
	}
	if (action === "set") {
		const portRaw = text(parsed, "port");
		const bootstrapRaw = text(parsed, "bootstrap-port");
		const port = portRaw === undefined ? undefined : Number(portRaw);
		const bootstrapPort = bootstrapRaw === undefined ? undefined : Number(bootstrapRaw);
		if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
			throw new AssistantError("--port expects 1-65535");
		}
		if (
			bootstrapPort !== undefined &&
			(!Number.isInteger(bootstrapPort) || bootstrapPort < 1 || bootstrapPort > 65535)
		) {
			throw new AssistantError("--bootstrap-port expects 1-65535");
		}
		const enabled = parseBool(text(parsed, "enabled"), "--enabled");
		const config = setWebServerConfig(service.agentDir, {
			...(enabled !== undefined ? { enabled } : {}),
			...(text(parsed, "host") !== undefined ? { host: text(parsed, "host") } : {}),
			...(port !== undefined ? { port } : {}),
			...(bootstrapPort !== undefined ? { bootstrapPort } : {}),
			...(text(parsed, "vapid-subject") !== undefined ? { vapidSubject: text(parsed, "vapid-subject") } : {}),
		});
		if (enabled === false) {
			await stopServer(service.agentDir, silent);
		}
		const status = await verifiedServerStatus(service.agentDir);
		out(
			{ ...status, schema: 1, ok: true },
			() => `已保存：手机访问${config.enabled ? "已启用" : "未启用"}\n${formatStatus(status)}`,
		);
		return 0;
	}
	if (action === "pair") {
		if (!loadWebConfig(service.agentDir).enabled) {
			throw new AssistantError("手机访问未启用，请先执行：ton assistant web set --enabled true");
		}
		if (!assistantIsWorking(service.agentDir)) throw new AssistantError("助理未上班，不能配对手机");
		const current = await verifiedServerStatus(service.agentDir);
		if (!current.running) await startServer(service.agentDir, silent);
		const config = loadWebConfig(service.agentDir);
		const code = createPairingCode(service.agentDir);
		const status = await verifiedServerStatus(service.agentDir);
		out(
			{
				schema: 1,
				ok: true,
				name: assistantName(service.agentDir),
				device_name: text(parsed, "name")?.trim() || "iPhone",
				...code,
				https_urls: webHttpsUrls(config, service.agentDir),
				bootstrap_urls: webBootstrapUrls(config, service.agentDir),
			},
			() =>
				[
					`配对码（${code.expiresAt} 前有效，仅用一次）：${code.code}`,
					`手机先打开证书安装页：${status.bootstrap_urls[0] ?? "（没有局域网地址）"}`,
					`安装并信任证书后打开：${config.enabled ? (webHttpsUrls(config, service.agentDir)[0] ?? "") : ""}`,
					"在手机页面输入配对码即可。锁屏通知需要在添加到主屏幕后开启。",
				].join("\n"),
		);
		return 0;
	}
	if (action === "devices") {
		const status = await verifiedServerStatus(service.agentDir);
		out(
			{
				schema: 1,
				ok: true,
				devices: status.devices,
				pairing: status.pairing,
			},
			() =>
				status.devices.length === 0
					? "还没有配对设备"
					: status.devices
							.map(
								(device) =>
									`${device.id} · ${device.name} · 推送 ${device.pushCount} · ${device.lastUsedAt ?? "未使用"}`,
							)
							.join("\n"),
		);
		return 0;
	}
	if (action === "rename") {
		const id = text(parsed, "id")?.trim();
		const name = text(parsed, "name")?.trim();
		if (!id || !name) throw new AssistantError("Usage: ton assistant web rename --id <id> --name <name>");
		const device = renameWebDevice(service.agentDir, id, name);
		if (!device) throw new AssistantError(`找不到设备：${id}`);
		out({ schema: 1, ok: true, device }, () => `已改为：${device.name}`);
		return 0;
	}
	if (action === "remove") {
		const id = text(parsed, "id")?.trim();
		if (!id) throw new AssistantError("Usage: ton assistant web remove --id <id>");
		const removed = removeWebDevice(service.agentDir, id);
		if (!removed) throw new AssistantError(`找不到设备：${id}`);
		out({ schema: 1, ok: true, removed: true }, () => "已注销设备");
		return 0;
	}
	if (action === "start") return startServer(service.agentDir, out);
	if (action === "stop") return stopServer(service.agentDir, out);
	if (action === "serve") {
		const config = loadWebConfig(service.agentDir);
		if (!config.enabled) throw new AssistantError("手机访问未启用");
		if (!assistantIsWorking(service.agentDir)) throw new AssistantError("助理未上班");
		const handle = await startWebServer(service.agentDir);
		atomicWriteFile(
			webPidPath(service.agentDir),
			`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
		);
		await new Promise<void>((resolve) => {
			let closing = false;
			const stop = () => {
				if (closing) return;
				closing = true;
				void handle.close().finally(() => {
					clearWebPid(service.agentDir);
					process.off("SIGTERM", stop);
					process.off("SIGINT", stop);
					resolve();
				});
			};
			process.once("SIGTERM", stop);
			process.once("SIGINT", stop);
		});
		return 0;
	}
	throw new AssistantError(`unknown web action "${action}"`);
}
