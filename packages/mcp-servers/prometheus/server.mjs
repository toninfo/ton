// Prometheus + Alertmanager MCP server: an assistant contract source plus read-only monitoring tools.
// Plain Node (>=22), no dependencies: newline-delimited JSON-RPC over stdio.
//
// Data source:
//   ton_assistant_items  (contract v1; active, non-silenced, non-inhibited alerts, grouped by alertname)
// Read-only tools:
//   prometheus_ping, prometheus_query, prometheus_query_range, prometheus_top,
//   prometheus_alerts, prometheus_targets
//
// Config: PROMETHEUS_URL / PROMETHEUS_USERNAME / PROMETHEUS_PASSWORD and ALERTMANAGER_URL,
// or ~/.ton/agent/prometheus.json (TON_PROMETHEUS_CONFIG overrides the path):
//   {
//     "prometheus": { "url": "...", "username": "...", "password": "..." },
//     "alertmanager": { "url": "...", "username": "...", "password": "..." }
//   }
// This server never writes to either system.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CONFIG_PATH = process.env.TON_PROMETHEUS_CONFIG || join(homedir(), ".ton", "agent", "prometheus.json");
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_LIMIT = 1000;
const DEFAULT_LIMIT = 200;

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function loadConfig() {
	const raw = readJson(CONFIG_PATH) ?? {};
	const prometheus = raw.prometheus && typeof raw.prometheus === "object" ? raw.prometheus : {};
	const alertmanager = raw.alertmanager && typeof raw.alertmanager === "object" ? raw.alertmanager : {};
	const cleanUrl = (value) => (typeof value === "string" ? value.trim().replace(/\/+$/, "") : "");
	return {
		prometheusUrl: cleanUrl(process.env.PROMETHEUS_URL || raw.prometheusUrl || prometheus.url),
		prometheusUsername: String(process.env.PROMETHEUS_USERNAME || raw.prometheusUsername || prometheus.username || ""),
		prometheusPassword: String(process.env.PROMETHEUS_PASSWORD || raw.prometheusPassword || prometheus.password || ""),
		alertmanagerUrl: cleanUrl(process.env.ALERTMANAGER_URL || raw.alertmanagerUrl || alertmanager.url),
		alertmanagerUsername: String(
			process.env.ALERTMANAGER_USERNAME || raw.alertmanagerUsername || alertmanager.username || "",
		),
		alertmanagerPassword: String(
			process.env.ALERTMANAGER_PASSWORD || raw.alertmanagerPassword || alertmanager.password || "",
		),
	};
}

function clamp(value, min, max, fallback) {
	const number = Number(value);
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(number)));
}

function basicAuth(username, password) {
	if (!username) return {};
	return { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` };
}

function queryString(params) {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
	}
	return search.toString();
}

async function getJson(base, path, auth) {
	if (!base) throw new Error("Prometheus/Alertmanager URL 未配置");
	let response;
	try {
		response = await fetch(`${base}${path}`, {
			headers: { Accept: "application/json", ...auth },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		throw new Error(`请求 ${base} 失败：${error instanceof Error ? error.message : String(error)}`);
	}
	const text = await response.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
	}
	if (!response.ok || body?.status === "error") {
		throw new Error(`HTTP ${response.status}: ${body?.error || text.slice(0, 300)}`);
	}
	return body;
}

async function promGet(path) {
	const config = loadConfig();
	return getJson(
		config.prometheusUrl,
		path,
		basicAuth(config.prometheusUsername, config.prometheusPassword),
	);
}

async function alertmanagerGet(path) {
	const config = loadConfig();
	return getJson(
		config.alertmanagerUrl,
		path,
		basicAuth(config.alertmanagerUsername, config.alertmanagerPassword),
	);
}

async function instantQuery(query, time, limit = DEFAULT_LIMIT) {
	if (typeof query !== "string" || !query.trim()) throw new Error("query 不能为空");
	const data = await promGet(`/api/v1/query?${queryString({ query: query.trim(), time })}`);
	const result = data.data?.result;
	const clipped = Array.isArray(result) ? result.slice(0, clamp(limit, 1, MAX_LIMIT, DEFAULT_LIMIT)) : result;
	return {
		query: query.trim(),
		resultType: data.data?.resultType,
		result: clipped,
		truncated: Array.isArray(result) && clipped.length < result.length,
	};
}

async function rangeQuery(query, start, end, step, limit = DEFAULT_LIMIT) {
	if (typeof query !== "string" || !query.trim()) throw new Error("query 不能为空");
	const now = new Date();
	const from = start || new Date(now.getTime() - 60 * 60 * 1000).toISOString();
	const to = end || now.toISOString();
	const resolution = step || "60s";
	const data = await promGet(
		`/api/v1/query_range?${queryString({ query: query.trim(), start: from, end: to, step: resolution })}`,
	);
	const result = data.data?.result;
	const clipped = Array.isArray(result) ? result.slice(0, clamp(limit, 1, MAX_LIMIT, DEFAULT_LIMIT)) : result;
	return {
		query: query.trim(),
		start: from,
		end: to,
		step: resolution,
		resultType: data.data?.resultType,
		result: clipped,
		truncated: Array.isArray(result) && clipped.length < result.length,
	};
}

const TOP_QUERIES = {
	cpu: '100 - (avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)',
	memory: "100 * (1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes))",
	disk: '100 * (1 - (node_filesystem_avail_bytes{fstype!~"tmpfs|overlay|squashfs",mountpoint!~"/run.*|/var/lib/docker/.*"} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay|squashfs",mountpoint!~"/run.*|/var/lib/docker/.*"}))',
	load: "node_load1",
	iowait: 'avg by (instance) (rate(node_cpu_seconds_total{mode="iowait"}[5m])) * 100',
};

const TOP_UNITS = {
	cpu: "percent",
	memory: "percent",
	disk: "percent",
	iowait: "percent",
	load: "load",
};

async function hostNames() {
	try {
		const data = await promGet(`/api/v1/query?${queryString({ query: "node_uname_info" })}`);
		const hosts = new Map();
		for (const series of data.data?.result ?? []) {
			if (series.metric?.instance && series.metric?.nodename) {
				hosts.set(series.metric.instance, series.metric.nodename);
			}
		}
		return hosts;
	} catch {
		return new Map();
	}
}

async function topResource(args) {
	const metric = typeof args.metric === "string" && args.metric in TOP_QUERIES ? args.metric : "cpu";
	const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : TOP_QUERIES[metric];
	const limit = clamp(args.limit, 1, 100, 10);
	const data = await promGet(`/api/v1/query?${queryString({ query })}`);
	const series = Array.isArray(data.data?.result) ? data.data.result : [];
	const hosts = await hostNames();
	const items = series
		.map((entry) => {
			const value = Number(entry.value?.[1]);
			if (!Number.isFinite(value)) return null;
			const item = {
				host: hosts.get(entry.metric?.instance) || entry.metric?.instance || "",
				instance: entry.metric?.instance || "",
				value: Math.round(value * 100) / 100,
			};
			if (entry.metric?.mountpoint) item.mountpoint = entry.metric.mountpoint;
			if (entry.metric?.device) item.device = entry.metric.device;
			if (entry.metric?.job) item.job = entry.metric.job;
			return item;
		})
		.filter((entry) => entry !== null)
		.sort((left, right) => right.value - left.value)
		.slice(0, limit);
	return {
		metric,
		unit: TOP_UNITS[metric] ?? "value",
		query,
		count: series.length,
		items,
	};
}

function severityRank(severity) {
	const value = String(severity || "").toLowerCase();
	if (value === "critical" || value === "fatal" || value === "page") return 3;
	if (value === "warning" || value === "warn") return 2;
	if (value === "info" || value === "general") return 1;
	return 1;
}

function priorityFor(severity) {
	const value = String(severity || "").toLowerCase();
	if (value === "critical" || value === "fatal" || value === "page") return "P1";
	if (value === "info") return "P3";
	return "P2";
}

function cleanText(value) {
	return String(value || "")
		.replace(/\*\*/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function hashAlertKey(name, hosts, startsAt) {
	return createHash("sha1")
		.update(`${name}\u0000${hosts.join(",")}\u0000${startsAt}`)
		.digest("hex")
		.slice(0, 16);
}

async function activeAlerts() {
	const data = await alertmanagerGet(
		`/api/v2/alerts?${queryString({ active: true, silenced: false, inhibited: false })}`,
	);
	if (!Array.isArray(data)) throw new Error("Alertmanager 返回格式不正确");
	return data.filter(
		(alert) =>
			alert?.status?.state === "active" &&
			(alert.status.silencedBy?.length ?? 0) === 0 &&
			(alert.status.inhibitedBy?.length ?? 0) === 0,
	);
}

function alertView(alert) {
	const labels = alert.labels ?? {};
	const annotations = alert.annotations ?? {};
	return {
		fingerprint: alert.fingerprint,
		alertname: cleanText(labels.alertname),
		severity: labels.severity ?? "general",
		state: alert.status?.state ?? "active",
		startsAt: alert.startsAt,
		updatedAt: alert.updatedAt,
		instance: cleanText(labels.instance),
		labels,
		annotations,
	};
}

async function assistantSnapshot(args) {
	if (typeof args.since !== "string" || Number.isNaN(Date.parse(args.since))) {
		return { error: "invalid_since", detail: "since must be ISO 8601" };
	}
	const limit = clamp(args.limit, 1, MAX_LIMIT, DEFAULT_LIMIT);
	let alerts;
	try {
		alerts = await activeAlerts();
	} catch (error) {
		return {
			error: "alertmanager_error",
			detail: (error instanceof Error ? error.message : String(error)).slice(0, 500),
		};
	}
	const groups = new Map();
	for (const alert of alerts) {
		const labels = alert.labels ?? {};
		const annotations = alert.annotations ?? {};
		const name = cleanText(labels.alertname) || "未命名告警";
		const severity = String(labels.severity ?? "general").toLowerCase();
		const host = cleanText(labels.instance || annotations.servername);
		const startsAt = Date.parse(alert.startsAt) ? new Date(alert.startsAt).toISOString() : new Date().toISOString();
		const description = cleanText(annotations.description || annotations.summary);
		const group = groups.get(name) ?? {
			name,
			severity,
			hosts: new Set(),
			descriptions: new Set(),
			startsAt,
			count: 0,
		};
		group.count += 1;
		if (host) group.hosts.add(host);
		if (description) group.descriptions.add(description);
		if (severityRank(severity) > severityRank(group.severity)) group.severity = severity;
		if (Date.parse(startsAt) > Date.parse(group.startsAt)) group.startsAt = startsAt;
		groups.set(name, group);
	}
	const items = [...groups.values()]
		.sort(
			(left, right) =>
				severityRank(right.severity) - severityRank(left.severity) ||
				Date.parse(right.startsAt) - Date.parse(left.startsAt),
		)
		.map((group) => {
			const hosts = [...group.hosts].sort();
			const hostText =
				hosts.length > 5 ? `${hosts.slice(0, 5).join("、")} 等 ${hosts.length} 台` : hosts.join("、");
			const context = [
				group.count > 1 ? `${group.count} 个实例` : "",
				hostText,
				[...group.descriptions].join("；"),
			]
				.filter(Boolean)
				.join(" · ")
				.slice(0, 500);
			return {
				id: `am:${hashAlertKey(group.name, hosts, group.startsAt)}`,
				stream: "alerts",
				title: group.name.slice(0, 80),
				observed_at: group.startsAt,
				context,
				priority: priorityFor(group.severity),
				attrs: { severity: group.severity, count: group.count, hosts: hosts.slice(0, 20) },
			};
		});
	const limited = items.slice(0, limit);
	return {
		schema: 1,
		as_of: new Date().toISOString(),
		scope: [
			{
				stream: "alerts",
				complete: items.length === limited.length,
				fresh: true,
				reason: items.length > limited.length ? "truncated" : null,
			},
		],
		items: limited,
	};
}

async function queryTool(args) {
	return instantQuery(args.query, args.time, args.limit);
}

async function rangeTool(args) {
	return rangeQuery(args.query, args.start, args.end, args.step, args.limit);
}

async function alertsTool(args) {
	const limit = clamp(args.limit, 1, 500, 100);
	const includeSilenced = args.includeSilenced === true;
	const data = await alertmanagerGet(
		`/api/v2/alerts?${queryString({
			active: true,
			silenced: includeSilenced ? true : false,
			inhibited: args.includeInhibited === true ? true : false,
		})}`,
	);
	if (!Array.isArray(data)) throw new Error("Alertmanager 返回格式不正确");
	const filtered = data.filter((alert) => {
		if (alert?.status?.state !== "active") return false;
		if (!includeSilenced && (alert.status.silencedBy?.length ?? 0) > 0) return false;
		if (args.includeInhibited !== true && (alert.status.inhibitedBy?.length ?? 0) > 0) return false;
		return true;
	});
	return {
		count: filtered.length,
		truncated: filtered.length > limit,
		alerts: filtered.slice(0, limit).map(alertView),
	};
}

async function targetsTool(args) {
	const limit = clamp(args.limit, 1, 500, 50);
	const state = args.state === "any" || args.state === "dropped" ? args.state : "active";
	const data = await promGet(`/api/v1/targets?${queryString({ state })}`);
	const targets = Array.isArray(data.data?.activeTargets) ? data.data.activeTargets : [];
	const counts = { total: targets.length, up: 0, down: 0, unknown: 0 };
	const byJob = {};
	const down = [];
	for (const target of targets) {
		const health = target.health === "up" ? "up" : target.health === "down" ? "down" : "unknown";
		counts[health] += 1;
		const job = target.labels?.job ?? "";
		byJob[job] = (byJob[job] ?? 0) + 1;
		if (health !== "up" && down.length < limit) {
			down.push({
				job,
				instance: target.labels?.instance ?? "",
				health,
				scrapeUrl: target.scrapeUrl,
				lastError: target.lastError || "",
				lastScrape: target.lastScrape,
			});
		}
	}
	return { counts, byJob, down, truncated: counts.down + counts.unknown > down.length };
}

async function pingTool() {
	const result = { prometheus: { ok: false }, alertmanager: { ok: false } };
	try {
		const data = await promGet(`/api/v1/query?${queryString({ query: "1" })}`);
		result.prometheus = {
			ok: data.status === "success",
			url: loadConfig().prometheusUrl,
			value: data.data?.result?.[0]?.value?.[1],
		};
	} catch (error) {
		result.prometheus.error = error instanceof Error ? error.message : String(error);
	}
	try {
		const status = await alertmanagerGet("/api/v2/status");
		result.alertmanager = {
			ok: true,
			url: loadConfig().alertmanagerUrl,
			cluster: status.cluster?.status,
			name: status.cluster?.name,
		};
	} catch (error) {
		result.alertmanager.error = error instanceof Error ? error.message : String(error);
	}
	return result;
}

const TOOLS = [
	{
		name: "ton_assistant_items",
		description:
			"Contract source: active, non-silenced, non-inhibited alerts from Alertmanager, grouped by alertname.",
		inputSchema: {
			type: "object",
			properties: {
				since: { type: "string", description: "ISO 8601 lower bound hint for event items." },
				limit: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
			},
			required: ["since"],
			additionalProperties: false,
		},
	},
	{
		name: "prometheus_query",
		description: "Run an instant PromQL query. Returns the raw Prometheus vector/matrix result.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "PromQL expression." },
				time: { type: "string", description: "Evaluation time (RFC3339 or Unix seconds); defaults to now." },
				limit: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "prometheus_query_range",
		description: "Run a PromQL range query over time.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "PromQL expression." },
				start: { type: "string", description: "Start time (RFC3339 or Unix seconds); defaults to 1 hour ago." },
				end: { type: "string", description: "End time (RFC3339 or Unix seconds); defaults to now." },
				step: { type: "string", description: "Resolution step, e.g. 60s or 5m; defaults to 60s." },
				limit: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "prometheus_top",
		description:
			"Top N hosts by resource usage. Presets: cpu, memory, disk, load, iowait; or pass a custom PromQL query.",
		inputSchema: {
			type: "object",
			properties: {
				metric: { type: "string", enum: ["cpu", "memory", "disk", "load", "iowait"] },
				query: { type: "string", description: "Custom PromQL; overrides metric." },
				limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
			},
			additionalProperties: false,
		},
	},
	{
		name: "prometheus_alerts",
		description: "List current Alertmanager alerts (active by default; optionally include silenced/inhibited).",
		inputSchema: {
			type: "object",
			properties: {
				includeSilenced: { type: "boolean" },
				includeInhibited: { type: "boolean" },
				limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
			},
			additionalProperties: false,
		},
	},
	{
		name: "prometheus_targets",
		description: "Summarize Prometheus scrape targets and list down/unknown targets.",
		inputSchema: {
			type: "object",
			properties: {
				state: { type: "string", enum: ["active", "dropped", "any"] },
				limit: { type: "integer", minimum: 1, maximum: 500, default: 50 },
			},
			additionalProperties: false,
		},
	},
	{
		name: "prometheus_ping",
		description: "Check Prometheus and Alertmanager connectivity.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
];

async function callTool(name, args) {
	switch (name) {
		case "ton_assistant_items":
			return assistantSnapshot(args);
		case "prometheus_query":
			return queryTool(args);
		case "prometheus_query_range":
			return rangeTool(args);
		case "prometheus_top":
			return topResource(args);
		case "prometheus_alerts":
			return alertsTool(args);
		case "prometheus_targets":
			return targetsTool(args);
		case "prometheus_ping":
			return pingTool();
		default:
			return { error: "unknown_tool", detail: name };
	}
}

function reply(id, result) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

createInterface({ input: process.stdin }).on("line", (line) => {
	if (!line.trim()) return;
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		process.stderr.write("prometheus-mcp: dropping non-JSON line\n");
		return;
	}
	if (message.method === "initialize") {
		const requested = message.params?.protocolVersion;
		reply(message.id, {
			protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
			capabilities: { tools: {} },
			serverInfo: { name: "ton-prometheus", version: "1.0.0" },
		});
		return;
	}
	if (message.method === "ping") {
		reply(message.id, {});
		return;
	}
	if (message.method === "tools/list") {
		reply(message.id, { tools: TOOLS });
		return;
	}
	if (message.method === "tools/call") {
		const name = message.params?.name;
		const args = message.params?.arguments ?? {};
		void callTool(name, args)
			.then((payload) => {
				reply(message.id, {
					content: [{ type: "text", text: JSON.stringify(payload) }],
					structuredContent: payload,
				});
			})
			.catch((error) => {
				const payload = {
					error: "prometheus_error",
					detail: error instanceof Error ? error.message : String(error),
				};
				reply(message.id, { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload });
			});
		return;
	}
	if (message.id !== undefined) reply(message.id, {});
});
