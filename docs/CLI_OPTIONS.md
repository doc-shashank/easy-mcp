# Easy MCP — CLI Options & Configuration

```bash
node easy-mcp.js [folder] [--port 9494] [--funnel] [--cloudflare] [--no-tunnel]
                          [--no-open] [--read-only] [--enable-shell]
                          [--allow-secrets] [--token <token>] [--rotate-token]
                          [--dangerously-skip-jail]
```

| Flag | Effect |
|---|---|
| `--port <n>` | Local bind port (default `9494`). |
| `--funnel` / `--cloudflare` / `--no-tunnel` | Select Tailscale Funnel, Cloudflare Quick Tunnel, or local-only mode. |
| `--read-only` | Block file writes, deletions, and command/preset execution. |
| `--enable-shell` | Start with Shell enabled (OFF by default; `--disable-shell` kept for compatibility). |
| `--allow-secrets` | Start with Secret Guard disabled (ON by default). |
| `--token <token>` / `--rotate-token` | Supply an explicit master token or mint a new one (revoking existing OAuth sessions). |
| `--dangerously-skip-jail` | Disable folder jail (allows machine-wide access and enables `set_project`). |
| `--no-open` | Skip auto-opening the dashboard in the browser. |

## Local Configuration Files

- `~/.easy-mcp/workspaces.json` — Persisted workspaces (`default` + `ws_*`), mounted extra roots (`@alias`), per-workspace profiles, safe settings, and workspace instant tokens (`disableShell` and `skipJail` are never persisted unsafe).
- `~/.easy-mcp/config.json` — Tunnel mode, recent workspaces, and allowlisted presets.
- `~/.easy-mcp/profiles.json` — Built-in and custom Tool Call Profiles and project pins.
- `~/.easy-mcp/keys.json` — Named master tokens.
