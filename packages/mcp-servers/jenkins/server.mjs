// Jenkins MCP server: the assistant contract source plus operational tools for agents.
// Plain Node (>=22), no dependencies: newline-delimited JSON-RPC over stdio.
//
// Data source tools:
//   ton_assistant_items  (contract v1; last completed build failed/unstable)
// Operational tools:
//   jenkins_ping, jenkins_list_jobs, jenkins_job, jenkins_builds, jenkins_build_status,
//   jenkins_console, jenkins_queue, jenkins_nodes,
//   jenkins_build, jenkins_stop_build, jenkins_cancel_queue, jenkins_rebuild
//
// Credentials: JENKINS_URL / JENKINS_USERNAME / JENKINS_PASSWORD, else ~/.dsh/.credentials.yaml.
// Jobs and write permissions: ~/.ton/agent/jenkins.json (or TON_JENKINS_CONFIG).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CONFIG_PATH = process.env.TON_JENKINS_CONFIG || join(homedir(), ".ton", "agent", "jenkins.json");
const CREDENTIALS_PATH = join(homedir(), ".dsh", ".credentials.yaml");
const READ_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 30_000;
const CONSOLE_TIMEOUT_MS = 60_000;
const FAILED_RESULTS = new Set(["FAILURE", "UNSTABLE"]);
const MAX_LIST_JOBS = 200;

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function loadConfig() {
	const raw = readJson(CONFIG_PATH);
	const jobs = Array.isArray(raw?.jobs) ? raw.jobs : [];
	const maxAgeDays = Number(raw?.maxAgeDays);
	const writeJobs = Array.isArray(raw?.writeJobs)
		? raw.writeJobs.filter((entry) => typeof entry === "string" && entry.trim()).map((entry) => entry.trim())
		: [];
	return {
		maxAgeDays: Number.isFinite(maxAgeDays) && maxAgeDays > 0 ? maxAgeDays : 30,
		allowWrites: raw?.allowWrites === true,
		writeJobs,
		jobs: jobs.flatMap((entry) => {
			if (typeof entry === "string" && entry.trim()) return [{ path: entry.trim(), priority: "P2" }];
			if (entry && typeof entry === "object" && typeof entry.path === "string" && entry.path.trim()) {
				const priority = ["P0", "P1", "P2", "P3"].includes(entry.priority) ? entry.priority : "P2";
				return [{ path: entry.path.trim(), priority }];
			}
			return [];
		}),
	};
}

function parseYamlCredentials(text) {
	const values = {};
	for (const line of text.split("\n")) {
		const match = /^\s*([A-Z0-9_]+):\s*(.+?)\s*$/.exec(line);
		if (match) values[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
	}
	return values;
}

let cachedCredentials;

function credentials() {
	if (cachedCredentials) return cachedCredentials;
	const fromEnv = {
		url: process.env.JENKINS_URL,
		username: process.env.JENKINS_USERNAME,
		password: process.env.JENKINS_PASSWORD,
	};
	if (fromEnv.url && fromEnv.username && fromEnv.password) {
		cachedCredentials = fromEnv;
		return cachedCredentials;
	}
	let text = "";
	try {
		text = readFileSync(CREDENTIALS_PATH, "utf8");
	} catch {
		cachedCredentials = {};
		return cachedCredentials;
	}
	const values = parseYamlCredentials(text);
	cachedCredentials = {
		url: values.JENKINS_URL,
		username: values.JENKINS_USERNAME,
		password: values.JENKINS_PASSWORD,
	};
	return cachedCredentials;
}

function baseUrl() {
	const cred = credentials();
	if (!cred.url || !cred.username || !cred.password) {
		throw new Error(`Jenkins credentials missing (env JENKINS_* or ${CREDENTIALS_PATH})`);
	}
	return cred.url.replace(/\/+$/, "");
}

function authHeader() {
	const cred = credentials();
	return `Basic ${Buffer.from(`${cred.username}:${cred.password}`).toString("base64")}`;
}

async function jenkinsFetch(path, options = {}) {
	const { method = "GET", timeoutMs = READ_TIMEOUT_MS, headers = {}, body } = options;
	const response = await fetch(`${baseUrl()}${path}`, {
		method,
		headers: { authorization: authHeader(), ...headers },
		body,
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) throw new Error(`Jenkins ${response.status} ${method} ${path}`);
	return response;
}

async function getJson(path, timeoutMs = READ_TIMEOUT_MS) {
	const response = await jenkinsFetch(path, { timeoutMs });
	const text = await response.text();
	try {
		return JSON.parse(text);
	} catch (error) {
		process.stderr.write(
			`jenkins-mcp: non-JSON ${response.status} ${response.headers.get("content-type")} ${path} :: ${text.slice(0, 120).replace(/\s+/g, " ")}\n`,
		);
		throw error;
	}
}

function normalizeJobPath(path) {
	const value = String(path ?? "")
		.trim()
		.replace(/^\/+|\/+$/g, "")
		.replace(/^job\//, "");
	if (!value) throw new Error("job path is required");
	return value;
}

function jobApiPath(path, suffix = "") {
	const segments = normalizeJobPath(path).split("/").filter(Boolean);
	return segments.map((segment) => `/job/${encodeURIComponent(segment)}`).join("") + suffix;
}

function parameterValues(actions) {
	const values = {};
	for (const action of Array.isArray(actions) ? actions : []) {
		for (const parameter of Array.isArray(action?.parameters) ? action.parameters : []) {
			if (parameter && typeof parameter.name === "string") values[parameter.name] = parameter.value;
		}
	}
	return values;
}

function withQuery(path, tree) {
	return `${path}?tree=${tree}`;
}

/** Job or build API URL with a `tree` query; `build` selects one build instead of the job root. */
function jobJson(path, tree, build) {
	const suffix =
		build === undefined || build === null || build === ""
			? "/api/json"
			: `/${encodeURIComponent(String(build))}/api/json`;
	return withQuery(jobApiPath(path, suffix), tree);
}

function buildSummary(build) {
	if (!build) return null;
	return {
		number: build.number,
		result: build.result ?? null,
		building: build.building === true,
		timestamp: Number.isFinite(build.timestamp) ? new Date(build.timestamp).toISOString() : null,
		duration: build.duration ?? null,
		url: build.url,
		parameters: parameterValues(build.actions),
	};
}

function colorState(color) {
	if (!color) return "unknown";
	if (color.endsWith("_anime")) return "building";
	const states = {
		blue: "success",
		red: "failure",
		yellow: "unstable",
		grey: "disabled",
		disabled: "disabled",
		aborted: "aborted",
		notbuilt: "not_built",
	};
	return states[color] ?? color;
}

async function crumbSession() {
	const response = await fetch(`${baseUrl()}/crumbIssuer/api/json`, {
		headers: { authorization: authHeader() },
		signal: AbortSignal.timeout(READ_TIMEOUT_MS),
	});
	if (response.status === 404) return {};
	if (!response.ok) throw new Error(`Jenkins crumb ${response.status}`);
	const data = await response.json();
	const cookies = response.headers.getSetCookie?.() ?? [];
	const cookie = cookies.map((entry) => entry.split(";")[0]).join("; ");
	return { cookie, crumb: data.crumb, field: data.crumbRequestField || "Jenkins-Crumb" };
}

function writeHeaders(session, contentType) {
	const headers = { authorization: authHeader() };
	if (session.cookie) headers.cookie = session.cookie;
	if (session.crumb) headers[session.field] = session.crumb;
	if (contentType) headers["content-type"] = contentType;
	return headers;
}

function requireWrites() {
	if (!loadConfig().allowWrites) {
		throw new Error("writes are disabled (set allowWrites=true in jenkins.json)");
	}
}

function requireConfirm(args) {
	if (args.confirm !== true) throw new Error("confirm: true is required");
}

function requireWriteJob(path) {
	const allowed = loadConfig().writeJobs;
	if (allowed.length === 0) return;
	const normalized = normalizeJobPath(path);
	if (!allowed.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) {
		throw new Error(`job ${normalized} is not in writeJobs`);
	}
}

function clamp(value, min, max, fallback) {
	const number = Number(value);
	return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

async function listJobs(args) {
	const limit = clamp(args.limit, 1, MAX_LIST_JOBS, MAX_LIST_JOBS);
	const query = typeof args.query === "string" ? args.query.trim() : "";
	if (query) {
		const data = await getJson(`/search/suggest?query=${encodeURIComponent(query)}`);
		const jobs = (Array.isArray(data.suggestions) ? data.suggestions : [])
			.slice(0, limit)
			.map((item) => ({ name: item.name, url: item.url, type: item.type }));
		return { jobs, total: jobs.length, query };
	}
	const tree = "jobs[name,fullName,color,url,jobs[name,fullName,color,url,jobs[name,fullName,color,url]]]";
	const root = await getJson(`/api/json?tree=${tree}`);
	const jobs = [];
	let truncated = false;
	const walk = (node) => {
		for (const job of Array.isArray(node.jobs) ? node.jobs : []) {
			if (jobs.length >= limit) {
				truncated = true;
				return;
			}
			const fullName = job.fullName || job.name;
			jobs.push({
				name: job.name,
				fullName,
				color: job.color,
				state: colorState(job.color),
				url: job.url,
			});
			if (job.jobs) walk(job);
		}
	};
	walk(root);
	return { jobs, total: jobs.length, truncated };
}

async function jobDetails(args) {
	const path = normalizeJobPath(args.path);
	const tree =
		"name,fullName,description,color,url,inQueue,nextBuildNumber," +
		"lastBuild[number,result,building,timestamp,duration,url,actions[parameters[name,value]]]," +
		"lastCompletedBuild[number,result,timestamp,duration,url]," +
		"property[parameterDefinitions[name,type,description,defaultParameterValue[value],choices]]";
	const data = await getJson(jobJson(path, tree));
	const definitions = [];
	for (const property of Array.isArray(data.property) ? data.property : []) {
		for (const definition of Array.isArray(property?.parameterDefinitions) ? property.parameterDefinitions : []) {
			definitions.push({
				name: definition.name,
				type: definition.type,
				description: definition.description,
				default: definition.defaultParameterValue?.value,
				choices: definition.choices,
			});
		}
	}
	return {
		job: {
			name: data.name,
			fullName: data.fullName ?? path,
			description: data.description ?? "",
			color: data.color,
			state: colorState(data.color),
			url: data.url,
			inQueue: data.inQueue === true,
			nextBuildNumber: data.nextBuildNumber,
			lastBuild: buildSummary(data.lastBuild),
			lastCompletedBuild: buildSummary(data.lastCompletedBuild),
			parameters: definitions,
		},
	};
}

async function recentBuilds(args) {
	const path = normalizeJobPath(args.path);
	const limit = clamp(args.limit, 1, 50, 10);
	const tree = `builds[number,result,building,timestamp,duration,url,actions[parameters[name,value]]]{0,${limit}}`;
	const data = await getJson(jobJson(path, tree));
	return {
		job: data.fullName ?? path,
		builds: (Array.isArray(data.builds) ? data.builds : []).map(buildSummary),
	};
}

async function buildStatus(args) {
	const path = normalizeJobPath(args.path);
	if (args.number !== undefined && args.number !== null && args.number !== "") {
		const number = String(args.number);
		const tree = "number,result,building,timestamp,duration,url,actions[parameters[name,value]]";
		const data = await getJson(jobJson(path, tree, number));
		return { job: path, build: buildSummary(data) };
	}
	const tree =
		"fullName,inQueue,nextBuildNumber,lastBuild[number,result,building,timestamp,duration,url,actions[parameters[name,value]]]," +
		"lastCompletedBuild[number,result,timestamp,duration,url]";
	const data = await getJson(jobJson(path, tree));
	return {
		job: data.fullName ?? path,
		inQueue: data.inQueue === true,
		nextBuildNumber: data.nextBuildNumber,
		lastBuild: buildSummary(data.lastBuild),
		lastCompletedBuild: buildSummary(data.lastCompletedBuild),
	};
}

async function consoleTail(args) {
	const path = normalizeJobPath(args.path);
	const ref = args.number === undefined || args.number === null || args.number === "" ? "lastBuild" : String(args.number);
	const lines = clamp(args.lines, 1, 500, 120);
	const text = await (await jenkinsFetch(jobApiPath(path, `/${encodeURIComponent(ref)}/consoleText`), { timeoutMs: CONSOLE_TIMEOUT_MS })).text();
	const all = text.split(/\r?\n/);
	return {
		job: path,
		build: ref,
		lines: all.slice(-lines),
		totalLines: all.length,
		truncated: all.length > lines,
	};
}

async function queueItems() {
	const tree = "items[id,task[name,url],why,stuck,buildableStartMilliseconds,inQueueSince]";
	const data = await getJson(`/queue/api/json?tree=${tree}`);
	return {
		items: (Array.isArray(data.items) ? data.items : []).map((item) => ({
			id: item.id,
			task: item.task?.name,
			url: item.task?.url,
			why: item.why,
			stuck: item.stuck === true,
			since: Number.isFinite(item.inQueueSince) ? new Date(item.inQueueSince).toISOString() : null,
		})),
	};
}

async function nodeStatus() {
	const tree = "computer[displayName,offline,idle,numExecutors,busyExecutors]";
	const data = await getJson(`/computer/api/json?tree=${tree}`);
	return {
		nodes: (Array.isArray(data.computer) ? data.computer : []).map((node) => ({
			name: node.displayName,
			offline: node.offline === true,
			idle: node.idle === true,
			executors: node.numExecutors,
			busy: node.busyExecutors,
		})),
	};
}

async function waitForCompletion(path, queueId, waitSeconds) {
	const deadline = Date.now() + waitSeconds * 1000;
	let number;
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 2000));
		const item = await getJson(`/queue/item/${encodeURIComponent(queueId)}/api/json?tree=executable[number,url],why,cancelled`);
		if (item.cancelled === true) return { cancelled: true, queueId };
		number = item.executable?.number;
		if (number) break;
	}
	if (!number) return { queueId, pending: true };
	for (;;) {
		const build = await getJson(jobJson(path, "number,result,building,url", number));
		if (build.building !== true || Date.now() >= deadline) return { queueId, build: buildSummary(build) };
		await new Promise((resolve) => setTimeout(resolve, 2000));
	}
}

async function triggerBuild(path, parameters, waitSeconds) {
	requireWrites();
	requireWriteJob(path);
	const normalized = normalizeJobPath(path);
	const before = await getJson(jobJson(normalized, "nextBuildNumber"));
	const session = await crumbSession();
	const entries = Object.entries(parameters ?? {}).filter(([, value]) => value !== undefined && value !== null);
	const payload = new URLSearchParams(entries.map(([key, value]) => [key, String(value)])).toString();
	const target = jobApiPath(normalized, entries.length > 0 ? "/buildWithParameters" : "/build");
	const response = await jenkinsFetch(target, {
		method: "POST",
		timeoutMs: WRITE_TIMEOUT_MS,
		headers: writeHeaders(session, entries.length > 0 ? "application/x-www-form-urlencoded" : undefined),
		body: entries.length > 0 ? payload : undefined,
	});
	const location = response.headers.get("location") ?? "";
	const queueId = /\/queue\/item\/(\d+)/.exec(location)?.[1];
	const result = {
		ok: true,
		job: normalized,
		nextBuildNumber: before.nextBuildNumber,
		queueId: queueId ?? null,
		queueUrl: location || null,
	};
	if (waitSeconds > 0 && queueId) {
		Object.assign(result, await waitForCompletion(normalized, queueId, waitSeconds));
	}
	return result;
}

async function stopBuild(args) {
	requireWrites();
	requireConfirm(args);
	const path = normalizeJobPath(args.path);
	requireWriteJob(path);
	let number = args.number;
	if (number === undefined || number === null || number === "") {
		const job = await getJson(jobJson(path, "lastBuild[number]"));
		number = job.lastBuild?.number;
	}
	if (!number) throw new Error("no build to stop");
	const session = await crumbSession();
	await jenkinsFetch(jobApiPath(path, `/${encodeURIComponent(String(number))}/stop`), {
		method: "POST",
		timeoutMs: WRITE_TIMEOUT_MS,
		headers: writeHeaders(session),
	});
	return { ok: true, job: path, number: Number(number) };
}

async function cancelQueue(args) {
	requireWrites();
	requireConfirm(args);
	const id = String(args.id ?? "").trim();
	if (!id) throw new Error("queue id is required");
	const session = await crumbSession();
	await jenkinsFetch(`/queue/cancelItem?id=${encodeURIComponent(id)}`, {
		method: "POST",
		timeoutMs: WRITE_TIMEOUT_MS,
		headers: writeHeaders(session),
	});
	return { ok: true, id };
}

async function rebuild(args) {
	requireWrites();
	requireConfirm(args);
	const path = normalizeJobPath(args.path);
	requireWriteJob(path);
	let number = args.number;
	if (number === undefined || number === null || number === "") {
		const job = await getJson(jobJson(path, "lastBuild[number]"));
		number = job.lastBuild?.number;
	}
	if (!number) throw new Error("no build to rebuild");
	const data = await getJson(jobJson(path, "actions[parameters[name,value]]", number));
	const parameters = parameterValues(data.actions);
	return triggerBuild(path, parameters, clamp(args.waitSeconds, 0, 120, 0));
}

async function assistantSnapshot(args) {
	const limit = clamp(args.limit, 1, 1000, 200);
	const config = loadConfig();
	if (config.jobs.length === 0) {
		return {
			schema: 1,
			as_of: new Date().toISOString(),
			scope: [{ stream: "builds", complete: true, fresh: false, reason: "no_jobs" }],
			items: [],
		};
	}
	const results = await Promise.allSettled(
		config.jobs.map(async (job) => {
			const data = await getJson(
				jobJson(job.path, "lastCompletedBuild[number,result,timestamp,duration,url,actions[parameters[name,value]]]"),
			);
			return { job, build: data.lastCompletedBuild };
		}),
	);
	const items = [];
	let failed = 0;
	results.forEach((result) => {
		if (result.status === "rejected") {
			failed += 1;
			process.stderr.write(`jenkins-mcp: ${result.reason}\n`);
			return;
		}
		const { job, build } = result.value;
		if (!build || build.building === true || !FAILED_RESULTS.has(build.result)) return;
		if (Date.now() - build.timestamp > config.maxAgeDays * 86400_000) return;
		const shortName = job.path.split("/").filter(Boolean).at(-1) || job.path;
		items.push({
			id: `jenkins:${job.path}:${build.number}`,
			stream: "builds",
			title: `${shortName} #${build.number} ${build.result === "UNSTABLE" ? "构建不稳定" : "构建失败"}`,
			observed_at: new Date(build.timestamp).toISOString(),
			context: `耗时 ${Math.round((build.duration ?? 0) / 1000)}s`,
			priority: job.priority,
			url: build.url,
			repeat_key: `jenkins:${job.path}`,
			refs: { job: job.path, build: build.number, result: build.result },
		});
	});
	const limited = items.slice(0, limit);
	const truncated = items.length > limited.length;
	return {
		schema: 1,
		as_of: new Date().toISOString(),
		scope: [
			{
				stream: "builds",
				complete: failed === 0 && !truncated,
				fresh: failed === 0,
				reason: truncated ? "truncated" : failed > 0 ? "upstream_error" : null,
			},
		],
		items: limited,
	};
}

const TOOLS = [
	{
		name: "ton_assistant_items",
		description: "Contract source: last completed build of each configured job when failed/unstable.",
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
		name: "jenkins_ping",
		description: "Check Jenkins connectivity and credentials.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "jenkins_list_jobs",
		description: "List or search Jenkins jobs (folders included).",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "Substring search; omit to list jobs." },
				limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
			},
			additionalProperties: false,
		},
	},
	{
		name: "jenkins_job",
		description: "Read one job: description, state, last builds and declared parameters.",
		inputSchema: {
			type: "object",
			properties: { path: { type: "string", description: "e.g. folder-d/job-d" } },
			required: ["path"],
			additionalProperties: false,
		},
	},
	{
		name: "jenkins_builds",
		description: "List recent builds of a job.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string" },
				limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
			},
			required: ["path"],
			additionalProperties: false,
		},
	},
	{
		name: "jenkins_build_status",
		description: "Read a build's status (or a job's latest build and queue state).",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string" },
				number: { type: ["integer", "string"], description: "Build number; omit for the latest." },
			},
			required: ["path"],
			additionalProperties: false,
		},
	},
	{
		name: "jenkins_console",
		description: "Read the tail of a build's console log.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string" },
				number: { type: ["integer", "string"], description: "Build number; omit for lastBuild." },
				lines: { type: "integer", minimum: 1, maximum: 500, default: 120 },
			},
			required: ["path"],
			additionalProperties: false,
		},
	},
	{
		name: "jenkins_queue",
		description: "List queued builds.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "jenkins_nodes",
		description: "List Jenkins agents and their busy/idle state.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "jenkins_build",
		description: "Trigger a job (with optional parameters). Requires confirm:true and allowWrites.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string" },
				parameters: { type: "object", additionalProperties: true },
				waitSeconds: { type: "integer", minimum: 0, maximum: 120, default: 0 },
				confirm: { type: "boolean", description: "Must be true." },
			},
			required: ["path", "confirm"],
			additionalProperties: false,
		},
	},
	{
		name: "jenkins_stop_build",
		description: "Stop a running build. Requires confirm:true and allowWrites.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string" },
				number: { type: ["integer", "string"] },
				confirm: { type: "boolean" },
			},
			required: ["path", "confirm"],
			additionalProperties: false,
		},
	},
	{
		name: "jenkins_cancel_queue",
		description: "Cancel a queued item. Requires confirm:true and allowWrites.",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string" }, confirm: { type: "boolean" } },
			required: ["id", "confirm"],
			additionalProperties: false,
		},
	},
	{
		name: "jenkins_rebuild",
		description: "Rebuild a previous build with its parameters. Requires confirm:true and allowWrites.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string" },
				number: { type: ["integer", "string"], description: "Source build; omit for lastBuild." },
				waitSeconds: { type: "integer", minimum: 0, maximum: 120, default: 0 },
				confirm: { type: "boolean" },
			},
			required: ["path", "confirm"],
			additionalProperties: false,
		},
	},
];

async function callTool(name, args) {
	switch (name) {
		case "ton_assistant_items":
			if (typeof args.since !== "string" || Number.isNaN(Date.parse(args.since))) {
				return { error: "invalid_since", detail: "since must be ISO 8601" };
			}
			return assistantSnapshot(args);
		case "jenkins_ping": {
			const data = await getJson("/api/json?tree=mode,nodeName");
			return { ok: true, url: baseUrl(), mode: data.mode, nodeName: data.nodeName };
		}
		case "jenkins_list_jobs":
			return listJobs(args);
		case "jenkins_job":
			return jobDetails(args);
		case "jenkins_builds":
			return recentBuilds(args);
		case "jenkins_build_status":
			return buildStatus(args);
		case "jenkins_console":
			return consoleTail(args);
		case "jenkins_queue":
			return queueItems();
		case "jenkins_nodes":
			return nodeStatus();
		case "jenkins_build":
			requireConfirm(args);
			return triggerBuild(args.path, args.parameters, clamp(args.waitSeconds, 0, 120, 0));
		case "jenkins_stop_build":
			return stopBuild(args);
		case "jenkins_cancel_queue":
			return cancelQueue(args);
		case "jenkins_rebuild":
			return rebuild(args);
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
		process.stderr.write("jenkins-mcp: dropping non-JSON line\n");
		return;
	}
	if (message.method === "initialize") {
		const requested = message.params?.protocolVersion;
		reply(message.id, {
			protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
			capabilities: { tools: {} },
			serverInfo: { name: "ton-jenkins", version: "1.1.0" },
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
				const payload = { error: "jenkins_error", detail: error instanceof Error ? error.message : String(error) };
				reply(message.id, { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload });
			});
		return;
	}
	if (message.id !== undefined) reply(message.id, {});
});
