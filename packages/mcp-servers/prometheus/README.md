# Prometheus MCP

Read-only Prometheus and Alertmanager access for Ton Agent / Shui. Plain Node (>= 22), no
dependencies, newline-delimited JSON-RPC over stdio.

## Tools

| Tool | Reads | Writes |
|---|---|---|
| `ton_assistant_items` | Active, non-silenced, non-inhibited Alertmanager alerts, grouped by `alertname` | No |
| `prometheus_query` | Instant PromQL query | No |
| `prometheus_query_range` | PromQL range query | No |
| `prometheus_top` | Top hosts by CPU / memory / disk / load / iowait (or a custom PromQL query) | No |
| `prometheus_alerts` | Current Alertmanager alerts (optionally silenced/inhibited) | No |
| `prometheus_targets` | Scrape target health, with down/unknown targets | No |
| `prometheus_ping` | Prometheus + Alertmanager connectivity | No |

`ton_assistant_items` follows the assistant contract v1 in
`docs/assistant/CONTRACT.md`. Ton discovers it automatically; alert items disappear from the
snapshot when Alertmanager resolves them, and ton closes them.

## Config

Create `~/.ton/agent/prometheus.json` (mode `0600`):

```json
{
	"prometheus": {
		"url": "http://prometheus.example:9090",
		"username": "admin",
		"password": "..."
	},
	"alertmanager": {
		"url": "http://alertmanager.example:9093"
	}
}
```

Environment variables override the file: `PROMETHEUS_URL`, `PROMETHEUS_USERNAME`,
`PROMETHEUS_PASSWORD`, `ALERTMANAGER_URL`, `ALERTMANAGER_USERNAME`, `ALERTMANAGER_PASSWORD`.
`TON_PROMETHEUS_CONFIG` points at a different config file.

## Register

```json
{
	"mcpServers": {
		"prometheus": {
			"command": "node",
			"args": ["/path/to/ton/packages/mcp-servers/prometheus/server.mjs"]
		}
	}
}
```

Verify:

```bash
ton assistant contract check prometheus
```

## Examples

```text
prometheus_top {"metric": "cpu", "limit": 10}
prometheus_top {"metric": "memory", "limit": 10}
prometheus_top {"metric": "disk", "limit": 20}
prometheus_query {"query": "up == 0"}
prometheus_query_range {"query": "node_load1", "step": "5m"}
prometheus_alerts {}
prometheus_targets {}
```

`prometheus_top` returns `host`, `instance`, `value`, and (for disk) `mountpoint`, sorted
descending. Host names come from `node_uname_info` when available; otherwise `instance` is used.

## Alert grouping

`ton_assistant_items` returns one item per `alertname` + host set + start time, not per instance:

- `context` includes the instance count, up to five host names, and the alert description.
- `observed_at` is the newest `startsAt` in the group.
- `priority`: `critical` → `P1`, `warning`/`general` → `P2`, `info` → `P3`.
- Silenced and inhibited alerts are excluded.
