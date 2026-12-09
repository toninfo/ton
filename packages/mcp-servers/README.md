# MCP servers

Each directory is a standalone MCP server (plain Node, JSON-RPC over stdio) that ton can register
under `~/.ton/agent/mcp.json`.

```
packages/mcp-servers/<name>/
  server.mjs   # entry point
  README.md    # config, tools, registration
```

Servers are intentionally dependency-free so they can run without a build step. A server may serve
two roles at once:

- **Assistant contract source** — implement `ton_assistant_items` (and optionally
  `ton_assistant_resolve`, or `stream/complete` tools) so ton's proactive assistant discovers it
  without hard-coding. See `docs/assistant/CONTRACT.md`.
- **Operational tools** — read/write tools that any MCP client (ton assistant, Claude Code, etc.)
  can call directly.

Conventions:

- Personal config lives under `~/.ton/agent/<name>.json` (mode 0600 if it holds secrets); credentials
  come from environment variables or `~/.dsh/.credentials.yaml`.
- Write tools must be opt-in (`allowWrites`), require `confirm: true`, and should support an optional
  path/scope allowlist.
- List every tool in the server's README with whether it writes.

Register a server in `~/.ton/agent/mcp.json`:

```json
{
	"mcpServers": {
		"<name>": {
			"command": "node",
			"args": ["<ton-repo>/packages/mcp-servers/<name>/server.mjs"]
		}
	}
}
```

Then verify discovery with `ton assistant contract check <name>`.
