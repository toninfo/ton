/**
 * `ton fleet`：节点身份、tick/来源租约与共享配置。
 * 对等节点没有主从；这里只查看/申领职责租约。
 */

import { APP_NAME } from "../../config.ts";
import { collectFleetDoctor } from "./doctor.ts";
import { claimSources, nodeId, pullLeases, readLeases, releaseSource, takeSource } from "./leases.ts";
import { pullFleet, pushFleet } from "./sync.ts";

const HELP = `${APP_NAME} fleet status [--json]
  ${APP_NAME} fleet doctor [--json]
  ${APP_NAME} fleet claim <source>
  ${APP_NAME} fleet take <source>   (强制接管，另一节点下一轮停止)
  ${APP_NAME} fleet release <source>
  ${APP_NAME} fleet sync        (拉取共享配置)
  ${APP_NAME} fleet push        (发布本机共享配置)`;

export interface FleetCommandOptions {
	agentDir: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
}

export async function runFleetCommand(args: string[], options: FleetCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [cmd, ...rest] = args;
	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		log(HELP);
		return 0;
	}
	if (cmd === "doctor") {
		const report = collectFleetDoctor(options.agentDir);
		if (rest.includes("--json")) log(JSON.stringify(report));
		else {
			log(`fleet key: ${report.fleetKey.present ? "已配置" : "缺失"}`);
			log(`memory repo: ${report.memory.configured ? "已配置" : "未配置"}`);
			for (const item of report.credentials) {
				log(`  ${item.ok ? (item.warn ? "!" : "✓") : "✗"} ${item.label}: ${item.detail}`);
			}
		}
		return 0;
	}
	if (cmd === "status") {
		const leases = await pullLeases(options.agentDir);
		const payload = {
			node: nodeId(),
			tick: leases.tick ?? null,
			sources: leases.sources,
		};
		if (rest.includes("--json")) log(JSON.stringify(payload));
		else {
			log(`node: ${payload.node}`);
			log(`tick: ${payload.tick ? `${payload.tick.node} epoch=${payload.tick.epoch}` : "(none)"}`);
			for (const [source, lease] of Object.entries(payload.sources)) {
				log(`  ${source}: ${lease.node} epoch=${lease.epoch}`);
			}
		}
		return 0;
	}
	if (cmd === "claim") {
		const source = rest[0];
		if (!source) {
			error("用法: ton fleet claim <source>");
			return 2;
		}
		const result = (await claimSources(options.agentDir, [source], Date.now())).get(source);
		if (!result || !result.ok) {
			const owner = result && !result.ok ? result.owner : "?";
			if (rest.includes("--json")) log(JSON.stringify({ error: `${source} 已由节点 ${owner} 持有` }));
			else error(`${source} 已由节点 ${owner} 持有`);
			return 1;
		}
		if (rest.includes("--json")) log(JSON.stringify({ source, ok: true, lease: result.lease }));
		else log(`${source}: 本机已持有`);
		return 0;
	}
	if (cmd === "take") {
		const source = rest[0];
		if (!source) {
			error("用法: ton fleet take <source>");
			return 2;
		}
		const lease = await takeSource(options.agentDir, source, Date.now());
		if (rest.includes("--json")) log(JSON.stringify({ source, ok: true, lease }));
		else log(`${source}: 已接管（epoch ${lease.epoch}）`);
		return 0;
	}
	if (cmd === "release") {
		const source = rest[0];
		if (!source) {
			error("用法: ton fleet release <source>");
			return 2;
		}
		await releaseSource(options.agentDir, source, Date.now());
		if (rest.includes("--json")) log(JSON.stringify({ source, ok: true }));
		else log(`${source}: 已释放`);
		return 0;
	}
	if (cmd === "sync") {
		const result = await pullFleet(options.agentDir, { minIntervalMs: 0 });
		if (result.status === "error") {
			error(result.error ?? "同步失败");
			return 1;
		}
		if (rest.includes("--json")) log(JSON.stringify({ status: result.status, revision: result.revision }));
		else log(`fleet config: ${result.status}${result.revision ? ` revision=${result.revision}` : ""}`);
		return 0;
	}
	if (cmd === "push") {
		const result = await pushFleet(options.agentDir);
		if (result.status === "error") {
			error(result.error ?? "发布失败");
			return 1;
		}
		if (rest.includes("--json")) log(JSON.stringify({ status: result.status, revision: result.revision }));
		else log(`fleet config: ${result.status}${result.revision ? ` revision=${result.revision}` : ""}`);
		return 0;
	}
	error(`Unknown fleet command: ${cmd}`);
	return 1;
}

/** 供 MCP/状态展示复用。 */
export function currentLeases(agentDir: string) {
	return readLeases(agentDir);
}
