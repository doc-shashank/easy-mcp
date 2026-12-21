# Easy MCP

**Your web AI, working on your files. Nothing else.**

Connect a local project folder to **Claude Web**, **ChatGPT**, or **Gemini** over the Model Context Protocol (MCP). Zero external dependencies, modular Node.js server (`server/` + `dashboard/`), and a local-only web dashboard.

- **Official custom MCP only** — native Streamable HTTP (`/mcp`) + legacy SSE (`/sse`). No wrapper, browser automation, or account login.
- **Safe by default** — Folder Jail is **ON**, Secret Guard (`.env`, private keys, credentials) is **ON**, and arbitrary Shell is **OFF**.
- **Local-only dashboard** — runs on `127.0.0.1:9494`; the tunnel carries MCP calls only.

> **Warning:** Easy MCP does not ship with a Linux sandbox. When arbitrary Shell is enabled, commands run directly in your local shell. Prefer **Tool Call Profiles** or **Allowlisted Presets** whenever possible.

---

## Quickstart (3 Steps)

Requires **Node.js 18+**.

### 1. Start Easy MCP on your project folder

```bash
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.7.1.tar.gz
# or pass a target folder:
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.7.1.tar.gz /path/to/your/project
```

Or run from a local clone (on Windows you can also double-click `easy-mcp.bat`):

```bash
git clone https://github.com/doc-shashank/easy-mcp.git
cd easy-mcp
node easy-mcp.js /path/to/your/project
```

### 2. Copy the MCP URL from the Dashboard

Easy MCP opens `http://127.0.0.1:9494/` automatically. Copy the **MCP Link** (default **URL Only · OAuth 2.1**, or **URL + Token · Instant**).

### 3. Connect Your AI Client

Paste the MCP URL into the custom MCP connector in **Claude Web**, **ChatGPT**, **Gemini Web**, **Gemini CLI**, or **Antigravity**, and click **Yes** on the local dashboard OAuth consent popup.

---

## Tunnel Modes

Switchable live from the dashboard (saved in `~/.easy-mcp/config.json`):

- **Cloudflare Quick Tunnel (default)** — free, no account needed; generates a new URL on each restart.
- **Tailscale Funnel (recommended for persistent "Always allow")** — keeps a stable `https://<machine>.<tailnet>.ts.net` URL across restarts so web AI clients remember your tool approvals (requires [Tailscale](https://tailscale.com/download)).
- **Local-only (`--no-tunnel`)** — loopback only, no public URL.

---

## Highlights (`v2.7.0`)

- **39 profile-aware MCP tools** across 11 categories, including dedicated read-only **`read_batch`** and mixed **`batch`** meta-tools with unified 1-click Undo.
- **Hot-switchable Tool Call Profiles** — structured `shell: false` workflows for **C# / .NET**, **Rust / Cargo**, **Node.js / TS**, **Python**, and **CLI Sandbox** (oneshot + persistent REPL).
- **Mandatory auto-detach & duplicate coalescing** — slow commands auto-detach into `background_job` (default 10s, max 25s) to prevent HTTP timeouts, and rapid duplicate commands coalesce cleanly instead of spawning duplicates.
- **Smart file editing** — `edit_file` and `edit_files` with 4-pass matching (exact, CRLF, trailing whitespace, uniform indentation delta), line-offset auto-shifting, and granular per-file revert.
- **Real-time dashboard** — SSE live tool feed, inline diffs, 1-click Undo/Revert, preset manager, live console, and background job viewer.

## Upcoming (`v3.0.0`)

- **Multi-Workspace & Multi-Root Support** — Run multiple isolated workspaces (`/mcp` + `/w/ws_<id>/mcp`) from one server, one tunnel (including a single Tailscale Funnel), and one tabbed dashboard — each with its own folder jail, profile, security toggles, workspace-scoped OAuth 2.1 issuer, and rotatable instant token. Mount additional unrelated folders inside any workspace via `@alias/path` with optional per-root Read-Only locks.

---

## Reference Documentation

- [Tools Reference (`docs/TOOLS.md`)](docs/TOOLS.md) — full 39-tool catalog, MCP annotations, batching, and editing capabilities.
- [Profiles, CLI Sandbox & Dashboard (`docs/PROFILES.md`)](docs/PROFILES.md) — ecosystem profiles, 3-mode CLI runner, and dashboard controls.
- [Security Model (`docs/SECURITY.md`)](docs/SECURITY.md) — OAuth 2.1 scopes, Folder Jail, Secret Guard, and SSRF protection.
- [CLI Options (`docs/CLI_OPTIONS.md`)](docs/CLI_OPTIONS.md) — command-line flags and configuration files.

---

## License

MIT License — Copyright (c) 2026 Anh Phong. Maintained fork (`doc-shashank/easy-mcp`). See [LICENSE](LICENSE).
