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

**Latest stable (`v2.7.1`, recommended):**

```bash
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.7.1.tar.gz
# or pass a target folder:
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.7.1.tar.gz /path/to/your/project
```

**Unstable pre-release (`v3.0.0-alpha.2`, testing & feedback only):**

```bash
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v3.0.0-alpha.2.tar.gz
# or pass a target folder:
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v3.0.0-alpha.2.tar.gz /path/to/your/project
```

Or run from a local clone (on Windows you can also double-click `easy-mcp.bat`):

```bash
git clone https://github.com/doc-shashank/easy-mcp.git
cd easy-mcp
node easy-mcp.js /path/to/your/project
```

### 2. Copy the MCP URL from the Dashboard

Easy MCP opens `http://127.0.0.1:9494/` automatically. Pick a workspace on the Landing Page (or click **New Workspace** to open the **MCP** tab in draft mode), then copy the **MCP Link** (default **URL Only · OAuth 2.1**, or **URL + Token · Instant**).

### 3. Connect Your AI Client

Paste the MCP URL into the custom MCP connector in **Claude Web**, **ChatGPT**, **Gemini Web**, **Gemini CLI**, or **Antigravity**, and click **Yes** on the local dashboard OAuth consent popup.

---

## Tunnel Modes

Switchable live per workspace from the **MCP** tab (saved in `~/.easy-mcp/workspaces.json` and `~/.easy-mcp/config.json`). **Cloudflare Quick Tunnel** and **Tailscale Funnel** can run **concurrently** on the same server, with host-matched workspace isolation and request-aware OAuth 2.1 discovery:

- **Cloudflare Quick Tunnel (default)** — free, no account needed; generates a new URL on each restart.
- **Tailscale Funnel (recommended for persistent "Always allow")** — keeps a stable `https://<machine>.<tailnet>.ts.net` URL across restarts so web AI clients remember your tool approvals (requires [Tailscale](https://tailscale.com/download); Easy MCP checks for the Tailscale CLI before switching and keeps the active tunnel intact if missing).
- **Local-only (`--no-tunnel`)** — loopback only, no public URL. Tunneled requests to workspaces not exposed on that tunnel fail closed with `403`.

---

## Highlights (`v2.7.1` — Latest Stable)

- **Strict output budgeting (`v2.7.1`)** — strict output ceilings across tools, fair `read_files` budgeting for mixed-size results, preserved git Secret Guard notices, and `en-US` dashboard formatting.
- **39 profile-aware MCP tools** across 11 categories, including dedicated read-only **`read_batch`** and mixed **`batch`** meta-tools with unified 1-click Undo and accurate per-tool MCP annotations.
- **Hot-switchable Tool Call Profiles** — structured `shell: false` workflows for **C# / .NET**, **Rust / Cargo**, **Node.js / TS**, **Python**, and **CLI Sandbox** (oneshot + persistent REPL).
- **Mandatory auto-detach & duplicate coalescing** — slow commands auto-detach into `background_job` (default 10s, max 25s) to prevent HTTP timeouts, and rapid duplicate commands coalesce cleanly instead of spawning duplicates.
- **Smart file editing** — `edit_file` and `edit_files` with 4-pass matching (exact, CRLF, trailing whitespace, uniform indentation delta), line-offset auto-shifting, and granular per-file revert.
- **Real-time dashboard** — SSE live tool feed, inline diffs, 1-click Undo/Revert, preset manager, live console, and background job viewer.

## Upcoming Features (`v3.0.0`)

> **Note:** Previewed in **`v3.0.0-alpha.2` (unstable pre-release)**. Expect rough edges and breaking changes before `v3.0.0` reaches general availability. Stay on **[v2.7.1](https://github.com/doc-shashank/easy-mcp/releases/tag/v2.7.1)** for production or daily use.

- **Multi-Workspace & Multi-Root Support** — Run multiple isolated workspaces (`/mcp` for `Default Workspace` and `/w/ws_<6-hex>/mcp` for additional workspaces, plus matching `/sse`, `/messages`, and `/call` routes) from one server with immutable IDs, isolated context state, workspace-scoped OAuth 2.1 issuers (RFC 8414 / 9728 / 9207), rotatable instant tokens, and cross-workspace auth isolation. Manage folders via a unified **Workspace Folders** list (**Add Folder** picker, hover delete, primary promotion), mount extra roots as `@alias/path` with optional per-root Read-Only locks and `all_roots` search/find fan-out, or run folder-less workspaces that prompt the AI to ask you to add a folder. Existing pre-v3.0.0 active folders and `recent-projects.json` entries migrate automatically on first run (with local-only defaults for migrated recents).
- **Concurrent Dual Tunnels** — Run **Cloudflare Quick Tunnel** and **Tailscale Funnel** side by side with multi-host validation, per-workspace `tunnelMode` and `includeTokenInLink` persistence, Tailscale CLI availability detection, and clean error states instead of stuck `(tunnel starting...)` placeholders.
- **Redesigned MCP-First Dashboard** — Split Landing Page with workspace switcher, version badge, GitHub link, in-app **Release Notes** modal (`GET /api/release-notes`), and Landing-only workspace deletion modal. Inside a workspace, a sticky top strip houses the far-left hover-expanding **Console** button (left-side drawer), centered inline-rename workspace title, and dedicated **MCP**, **Tool Calls**, **Security**, and **Profiles** tabs with browser Back/Forward history, topmost-only Escape handling, light-mode contrast polish, and keyboard-accessible Tool Hover Cards.
- **Overhauled Profiles Studio** — Built-in profiles are now immutable (`BUILTIN_PROFILE_IMMUTABLE`) with a **Modify** fork flow (stock CLI Sandbox cannot be activated directly), legacy modification migration, unique `ctm<hh><mm><ss><ms>` custom IDs with no 50-profile cap, and a stationary desktop split-pane layout (**Built In / Custom** switch + scrollable selector card alongside a scrolling config card). Includes a flat grouped tool grid with **All Eligible** checkbox, category chips, search filter, **Clear**, auto-save on **Activate**, unsaved-edit navigation guards, and a right-hand slide-out **Add/Edit CLI Tool** panel.
- **Upgraded Allowlisted Presets (`run_preset`)** — Workspace-scoped storage (one-time migration from legacy `projectPresets`), optional `@alias/subdir` `cwd`, descriptions, human-flagged `readOnly` execution under Read-Only Mode (still requiring the `mcp:shell` OAuth scope), shell-binary confirmation guardrails, extra-root manifest suggestions, and non-detaching `/api/presets/test` execution.
- **Security & Reliability Hardening** — Fail-closed missing-root jail checks, `GIT_CEILING_DIRECTORIES` clamped to the owning mounted root, extra-root path redaction in errors, `EXDEV` cross-drive fallback for moves/reverts, `assertWritable` checks on mutating profile tool paths, `Disable Workspace Jail` moved above Allowlisted Presets, masked token display (`type="text"`) with inline `eye | rotate | copy` controls, `Token Lifetimes` 4-icon tile grid, and removal of custom master-token CRUD APIs (`/api/keys/add|select|delete`, keeping `/api/keys/rotate`) and Workspace Reset (`/api/workspaces/reset`). Non-default workspaces always boot with `disableShell: true` and `skipJail: false`.
- **Batch Tools (`batch_read` & `batch_search`)** — Renamed `read_batch` to `batch_read` for consistent `batch` / `batch_read` / `batch_search` naming, and added a dedicated read-only `batch_search` workflow tool (`search_files` / `find_files`, up to 15 parallel calls) recommended for multi-search turns.
- **Tiered Zero-Dependency Test Suite, Modular Dashboard & Agent Guide** — Decomposed `dashboard/app.js` into manifest-ordered modules under `dashboard/js/` (`core/` and `views/`), extracted in-process `createServer(options)` with injectable clock/I/O/process seams, stable machine-readable `err.code` values across core modules, a 3-tier `node:test` suite (`test/unit/`, `test/integration/`, `test/e2e/`) with a `node:vm` fake-DOM dashboard harness, expanded security/OAuth/tool/control-plane coverage, and `AGENTS.md`.
- **Refined Batch Tools & Modular Dashboard (`alpha.2`)** — Added a dedicated read-only **`batch_search`** tool (`search_files` / `find_files`, up to 15 parallel calls), renamed `read_batch` to **`batch_read`** across the server, dashboard, docs, and tests, added green/red Jobs table completion shimmer with `Dispatched to Job#<number>` detached-call indicators and a smooth **SHELL EXECUTION IS ON** banner, downgraded benign `cloudflared` error code 0 disconnects from `error` to `info`, and decomposed `dashboard/app.js` into manifest-ordered modules under `dashboard/js/`.

---

## Reference Documentation

- [Release Notes (`RELEASE_NOTES.md`)](RELEASE_NOTES.md) — `v3.0.0-alpha.2` pre-release notice, upcoming `v3.0.0` features, and latest stable `v2.7.1` highlights.
- [Tools Reference (`docs/TOOLS.md`)](docs/TOOLS.md) — full 40-tool catalog, MCP annotations, batching, and editing capabilities.
- [Profiles, CLI Sandbox & Dashboard (`docs/PROFILES.md`)](docs/PROFILES.md) — ecosystem profiles, 3-mode CLI runner, and dashboard controls.
- [Security Model (`docs/SECURITY.md`)](docs/SECURITY.md) — OAuth 2.1 scopes, Folder Jail, Secret Guard, and SSRF protection.
- [CLI Options (`docs/CLI_OPTIONS.md`)](docs/CLI_OPTIONS.md) — command-line flags and configuration files.

---

## License

MIT License — Copyright (c) 2026 Anh Phong. Maintained fork (`doc-shashank/easy-mcp`). See [LICENSE](LICENSE).
