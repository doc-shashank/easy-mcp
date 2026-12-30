# Easy MCP — CLI Options & Configuration

```bash
node easy-mcp.js [folder] [--port 9494] [--funnel] [--cloudflare] [--no-tunnel]
                          [--no-open] [--headless] [--read-only] [--enable-shell]
                          [--allow-secrets] [--token <token>] [--rotate-token]
                          [--dangerously-skip-jail] [--help] [--version]
node easy-mcp.js status
node easy-mcp.js stop
```

## Subcommands

| Subcommand | Effect |
|---|---|
| `status` | Check whether an Easy MCP server (or standby listener) is running, printing its dashboard URL, PID, and log path. Exits `0` if running, `1` otherwise. |
| `stop` | Stop any running Easy MCP server, supervisor, standby listener, and tunnel processes tracked in `~/.easy-mcp/server.pid`. |

## Flags

| Flag | Effect |
|---|---|
| `--port <n>` | Local bind port (default `9494`). |
| `--funnel` / `--cloudflare` / `--no-tunnel` | Select Tailscale Funnel, Cloudflare Quick Tunnel, or local-only mode. |
| `--headless` | Run detached in the background (aliases: `--background`, `--daemon`; logs to `~/.easy-mcp/server.log`) and auto-shut down after the last local dashboard tab closes. On Windows you can also launch via `easy-mcp-headless.bat`. |
| `--read-only` | Block file writes, deletions, and command/preset execution. |
| `--enable-shell` | Start with Shell enabled (OFF by default; `--disable-shell` kept for compatibility). |
| `--allow-secrets` | Start with Secret Guard disabled (ON by default). |
| `--token <token>` / `--rotate-token` | Supply an explicit master token or mint a new one (revoking existing OAuth sessions). |
| `--dangerously-skip-jail` | Disable folder jail (allows machine-wide access and enables `set_project`). |
| `--no-open` | Skip auto-opening the dashboard in the browser. |
| `--help` / `-h` | Print CLI usage and options, then exit `0`. |
| `--version` / `-v` | Print the installed Easy MCP version, then exit `0`. |

## Local Configuration Files

- `~/.easy-mcp/workspaces.json` — Persisted workspaces (`default` + `ws_*`), mounted extra roots (`@alias`), per-workspace profiles, safe settings, and workspace instant tokens (`disableShell` and `skipJail` are never persisted unsafe).
- `~/.easy-mcp/config.json` — Global tunnel settings (`enabledTunnels`, transport), recent workspaces, and allowlisted presets.
- `~/.easy-mcp/profiles.json` — Built-in and custom Tool Call Profiles and project pins.
- `~/.easy-mcp/keys.json` — Named master tokens.
- `~/.easy-mcp/server.pid` — Active server, supervisor, standby listener, and tunnel PID metadata used by `status` and `stop`.
- `~/.easy-mcp/server.log` — Background server output when running in `--headless` mode.
