// Jenkins data source for the ton assistant contract (v1).
// Plain Node (>=22), no dependencies: newline-delimited JSON-RPC over stdio.
//
// Reports the last completed build of each configured job when it failed or is unstable.
// Credentials come from the environment or ~/.dsh/.credentials.yaml; jobs come from
// ~/.ton/agent/jenkins.json (or TON_JENKINS_CONFIG).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CONFIG_PATH = process.env.TON_JENKINS_CONFIG || join(homedir(), ".ton", "agent", "jenkins.json");
const CREDENTIALS_PATH = join(homedir(), ".dsh", ".credentials.yaml");
const TIMEOUT_MS = 10_000;
const FAILED_RESULTS = new Set(["FAILURE", "UNSTABLE"]);

const TOOLS = [
	{
		name: "ton_assistant_items",
		description: "Return the last completed build of each configured Jenkins job when it failed.",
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
];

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
	return {
		maxAgeDays: Number.isFinite(maxAgeDays) && maxAgeDays > 0 ? maxAgeDays : 30,
		jobs: jobs.flatMap((entry) => {
			if (typeof entry === "string" && entry.trim()) {
				return [{ path: entry.trim(), priority: "P2" }];
			}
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

function loadCredentials() {
	const fromEnv = {
		url: process.env.JENKINS_URL,
		username: process.env.JENKINS_USERNAME,
		password: process.env.JENKINS_PASSWORD,
	};
	if (fromEnv.url && fromEnv.username && fromEnv.password) return fromEnv;
	let text = "";
	try {
		text = readFileSync(CREDENTIALS_PATH, "utf8");
	} catch {
		return {};
	}
	const values = parseYamlCredentials(text);
	return {
		url: values.JENKINS_URL,
		username: values.JENKINS_USERNAME,
		password: values.JENKINS_PASSWORD,
	};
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

function buildContext(build, params) {
	const parts = [];
	for (const key of ["branch", "BRANCH", "gitBranch", "GIT_BRANCH", "ref"]) {
		const value = params[key];
		if (typeof value === "string" && value.trim()) {
			parts.push(`分支 ${value.trim()}`);
			break;
		}
	}
	for (const key of ["commit", "COMMIT", "GIT_COMMIT", "sha", "SHA"]) {
		const value = params[key];
		if (typeof value === "string" && value.trim()) {
			parts.push(`提交 ${value.trim().slice(0, 12)}`);
			break;
		}
	}
	if (Number.isFinite(build.duration) && build.duration > 0) {
		parts.push(`耗时 ${Math.round(build.duration / 1000)}s`);
	}
	return parts.join(" · ");
}

function resultLabel(result) {
	return result === "UNSTABLE" ? "构建不稳定" : "构建失败";
}

async function fetchJob(job, credentials) {
	const auth = Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64");
	const path =
		job.path
			.split("/")
			.filter(Boolean)
			.map((segment) => `/job/${encodeURIComponent(segment)}`)
			.join("") +
		"/api/json?tree=lastCompletedBuild[number,result,timestamp,duration,url,actions[parameters[name,value]]]";
	const response = await fetch(`${credentials.url.replace(/\/+$/, "")}${path}`, {
		headers: { authorization: `Basic ${auth}` },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`Jenkins ${response.status}`);
	return response.json();
}

async function snapshot({ limit = 200 } = {}) {
	const credentials = loadCredentials();
	if (!credentials.url || !credentials.username || !credentials.password) {
		return { error: "missing_credentials", detail: `set JENKINS_* or ${CREDENTIALS_PATH}` };
	}
	const { jobs, maxAgeDays } = loadConfig();
	if (jobs.length === 0) {
		return {
			schema: 1,
			as_of: new Date().toISOString(),
			scope: [{ stream: "builds", complete: true, fresh: false, reason: "no_jobs" }],
			items: [],
		};
	}

	const results = await Promise.allSettled(jobs.map((job) => fetchJob(job, credentials)));
	const items = [];
	let failed = 0;
	results.forEach((result, index) => {
		if (result.status === "rejected") {
			failed += 1;
			process.stderr.write(`jenkins-contract: ${jobs[index].path}: ${result.reason}\n`);
			return;
		}
		const build = result.value?.lastCompletedBuild;
		if (!build || build.building === true || !FAILED_RESULTS.has(build.result)) return;
		if (Date.now() - build.timestamp > maxAgeDays * 86400_000) return;
		const params = parameterValues(build.actions);
		const shortName = jobs[index].path.split("/").filter(Boolean).at(-1) || jobs[index].path;
		items.push({
			id: `jenkins:${jobs[index].path}:${build.number}`,
			stream: "builds",
			title: `${shortName} #${build.number} ${resultLabel(build.result)}`,
			observed_at: new Date(build.timestamp).toISOString(),
			context: buildContext(build, params) || undefined,
			priority: jobs[index].priority,
			url: build.url,
			repeat_key: `jenkins:${jobs[index].path}`,
			refs: { job: jobs[index].path, build: build.number, result: build.result },
		});
	});

	const max = Math.max(1, Math.min(1000, Number(limit) || 200));
	const limited = items.slice(0, max);
	const truncated = items.length > limited.length;
	const complete = failed === 0 && !truncated;
	const reason = truncated ? "truncated" : failed > 0 ? "upstream_error" : null;
	return {
		schema: 1,
		as_of: new Date().toISOString(),
		scope: [{ stream: "builds", complete, fresh: failed === 0, reason }],
		items: limited,
	};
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
		process.stderr.write("jenkins-contract: dropping non-JSON line\n");
		return;
	}
	if (message.method === "initialize") {
		const requested = message.params?.protocolVersion;
		reply(message.id, {
			protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
			capabilities: { tools: {} },
			serverInfo: { name: "ton-jenkins", version: "1.0.0" },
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
		if (name !== "ton_assistant_items") {
			reply(message.id, { content: [{ type: "text", text: JSON.stringify({ error: "unknown_tool", detail: name }) }] });
			return;
		}
		if (typeof args.since !== "string" || Number.isNaN(Date.parse(args.since))) {
			reply(message.id, {
				content: [
					{ type: "text", text: JSON.stringify({ error: "invalid_since", detail: "since must be ISO 8601" }) },
				],
			});
			return;
		}
		void snapshot(args).then((payload) => {
			reply(message.id, { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload });
		});
		return;
	}
	if (message.id !== undefined) reply(message.id, {});
});
