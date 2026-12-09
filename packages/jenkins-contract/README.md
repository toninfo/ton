# Jenkins contract source

A zero-dependency MCP server that exposes Jenkins build failures through the ton assistant
contract (`ton_assistant_items` v1).

It reports the **last completed build** of each configured job only when the result is
`FAILURE` or `UNSTABLE`. A newer successful build makes the item disappear from the snapshot,
which is how ton closes it.

## Config

`~/.ton/agent/jenkins.json` (or `TON_JENKINS_CONFIG`):

```json
{
	"maxAgeDays": 30,
	"jobs": [
		{ "path": "folder-a/job-a", "priority": "P1" },
		{ "path": "folder-b/job-b", "priority": "P1" },
		{ "path": "folder-c/job-c", "priority": "P2" },
		{ "path": "folder-d/job-d", "priority": "P2" }
	]
}
```

Strings are accepted too (`"path"` defaults to P2). `priority` is one of P0–P3. `maxAgeDays`
(default 30) skips failures older than that; set it lower if stale jobs are noisy.

Credentials, in order:

1. `JENKINS_URL` / `JENKINS_USERNAME` / `JENKINS_PASSWORD` environment variables.
2. `~/.dsh/.credentials.yaml` with the same keys (the shared file used by the Jenkins skill).

The URL must be HTTP for the company Jenkins; the server strips trailing slashes.

## Register

Add to `~/.ton/agent/mcp.json`:

```json
{
	"mcpServers": {
		"jenkins": {
			"command": "node",
			"args": ["/path/to/github/ton/packages/jenkins-contract/server.mjs"]
		}
	}
}
```

The assistant discovers it on the next tick. Verify now with:

```bash
ton assistant contract check jenkins
```

The source reports one stream, `builds`, and does not implement `ton_assistant_resolve`; marking
an item done in ton only closes it locally.
