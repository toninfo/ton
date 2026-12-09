# Jenkins MCP server

One process for both jobs:

- **Assistant contract source** — `ton_assistant_items` reports the last completed build of each
  configured job when it failed or is unstable.
- **Operational tools** — list/search jobs, read a job, recent builds, build status, console tail,
  queue, agents, trigger, stop, cancel a queued item, and rebuild with the previous parameters.

Plain Node (>=22), zero dependencies. Runs as JSON-RPC over stdio.

## Config

`~/.ton/agent/jenkins.json` (or `TON_JENKINS_CONFIG`):

```json
{
	"maxAgeDays": 30,
	"allowWrites": true,
	"writeJobs": [],
	"jobs": [
		{ "path": "folder-a/job-a", "priority": "P1" },
		{ "path": "folder-b/job-b", "priority": "P1" },
		{ "path": "folder-c/job-c", "priority": "P2" },
		{ "path": "folder-d/job-d", "priority": "P2" }
	]
}
```

- `jobs`: contract items. Strings are accepted (`"path"` defaults to P2). `maxAgeDays` skips older
  failures (default 30).
- `allowWrites`: enables trigger/stop/cancel/rebuild (default false).
- `writeJobs`: optional path prefixes allowed for writes; empty means all jobs. A path is allowed
  when it equals a prefix or starts with `prefix/`.

Credentials, in order: `JENKINS_URL` / `JENKINS_USERNAME` / `JENKINS_PASSWORD`, else
`~/.dsh/.credentials.yaml` with the same keys. Use HTTP for the company Jenkins.

## Tools

| Tool | Writes | Notes |
|---|---:|---|
| `ton_assistant_items` | no | contract v1; stream `builds` |
| `jenkins_ping` | no | connectivity + credentials |
| `jenkins_list_jobs` | no | substring search or the job tree |
| `jenkins_job` | no | description, last builds, declared parameters |
| `jenkins_builds` | no | recent builds |
| `jenkins_build_status` | no | one build, or the job's latest + queue state |
| `jenkins_console` | no | console tail |
| `jenkins_queue` | no | queued items |
| `jenkins_nodes` | no | agents and busy/idle state |
| `jenkins_build` | yes | `confirm:true`; optional parameters and `waitSeconds` |
| `jenkins_stop_build` | yes | `confirm:true` |
| `jenkins_cancel_queue` | yes | `confirm:true` |
| `jenkins_rebuild` | yes | `confirm:true`; reuses the source build's parameters |

Write calls require `allowWrites: true`, `confirm: true`, and respect `writeJobs`. The server obtains
a CSRF crumb and keeps the matching `JSESSIONID` cookie for POSTs, as Jenkins binds them together.

## Register

`~/.ton/agent/mcp.json`:

```json
{
	"mcpServers": {
		"jenkins": {
			"command": "node",
			"args": ["<ton-repo>/packages/mcp-servers/jenkins/server.mjs"]
		}
	}
}
```

The assistant discovers it on the next tick. Verify with:

```bash
ton assistant contract check jenkins
```

## Layout

Future MCP integrations live under `packages/mcp-servers/<name>/` next to this one.
