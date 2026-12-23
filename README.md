# Easy MCP

**Your web AI, working on your files. Nothing else.**

Connect a local project folder to **Claude Web**, **ChatGPT**, or **Gemini** over the Model Context Protocol (MCP). Zero external dependencies, modular Node.js server (`server/` + `dashboard/`), and a local-only web dashboard.

- **Official custom MCP only** — native Streamable HTTP (`/mcp`) + legacy SSE (`/sse`). No wrapper, browser automation, or account login.
- **Safe by default** — Folder Jail is **ON**, Secret Guard (`.env`, private keys, credentials) is **ON**, and arbitrary Shell is **OFF**.
- **Local-only dashboard** — runs on `127.0.0.1:9494`; the tunnel carries MCP calls only.

> **Warning:** Easy MCP does not ship with a Linux sandbox. When arbitrary Shell is enabled, commands run directly in your local shell. Prefer **Tool Call Profiles** or **Allowlisted Presets** whenever possible.

---

## Quickstart

Requires **Node.js 18+**.

### 1. Start Easy MCP on your project folder

**For v2.7.1 Release:**

```bash
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.7.1.tar.gz
# or pass a target folder:
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.7.1.tar.gz /path/to/your/project
```

**For v3.0.0-beta.1 Pre-Release:**

```bash
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v3.0.0-beta.1.tar.gz
# or pass a target folder:
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v3.0.0-beta.1.tar.gz /path/to/your/project
```

Or run from a local clone (on Windows you can also double-click `easy-mcp.bat`, or `easy-mcp-headless.bat` to run in the background):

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

Managed globally from the Landing Page under **MCP Link Management** (saved in `~/.easy-mcp/config.json`), with per-workspace exposure selected in each workspace's **MCP** tab (`~/.easy-mcp/workspaces.json`). **Cloudflare Quick Tunnel** and **Tailscale Funnel** can run **concurrently** on the same server, with host-matched workspace isolation and request-aware OAuth 2.1 discovery:

- **Cloudflare Quick Tunnel (default)** — free, no account needed; generates a new URL on each restart.
- **Tailscale Funnel (recommended for persistent "Always allow")** — keeps a stable `https://<machine>.<tailnet>.ts.net` URL across restarts so web AI clients remember your tool approvals (requires [Tailscale](https://tailscale.com/download); Easy MCP checks for the Tailscale CLI before switching and keeps the active tunnel intact if missing).
- **Local-only (`--no-tunnel`)** — loopback only, no public URL. Tunneled requests to workspaces not exposed on that tunnel fail closed with `403`.

---

## Highlights (`v2.7.1` — Latest Stable)

- **Strict output budgeting (`v2.7.1`)** — strict output ceilings across tools, fair `read_files` budgeting for mixed-size results, preserved git Secret Guard notices, and `en-US` dashboard formatting.
- **39 profile-aware MCP tools** across 11 categories, including dedicated read-only **`read_batch`** and mixed **`batch`** meta-tools with unified 1-click Undo and accurate per-tool MCP annotations.
- **Hot-switchable Tool Call Profiles** — structured `shell: false` workflows for **C# / .NET**, **Rust / Cargo**, **Node.js / TS**, **Python**, and **CLI Sandbox** (oneshot + persistent REPL).
- **Mandatory auto-detach & duplicate coalescing** — slow commands auto-detach into `background_job` (default 20s, max 25s) to prevent HTTP timeouts, and rapid duplicate commands coalesce cleanly instead of spawning duplicates.
- **Smart file editing** — `edit_files` with 3-pass matching (exact, CRLF, trailing whitespace), UTF-8 BOM preservation, `symbol` scoping, multi-hunk `dry_run` previews, and granular per-file revert.
- **Real-time dashboard** — SSE live tool feed, inline diffs, 1-click Undo/Revert, preset manager, live console, and background job viewer.

## Upcoming Features (`v3.0.0`)

> **Note:** Previewed in **`v3.0.0-beta.1` (beta pre-release)**. Expect minor adjustments before `v3.0.0` reaches general availability. Stay on **[v2.7.1](https://github.com/doc-shashank/easy-mcp/releases/tag/v2.7.1)** for production or daily use.

- **Multi-Workspace & Multi-Root Support** — Run multiple isolated workspaces (`/w/ws_default/mcp` for `Default Workspace` — with `/mcp` preserved as a backwards-compatible alias — and `/w/ws_<6-hex>/mcp` for additional workspaces, plus matching `/sse`, `/messages`, and `/call` routes) from one server with immutable IDs, isolated context state, workspace-scoped OAuth 2.1 issuers (RFC 8414 / 9728 / 9207), rotatable per-workspace instant tokens for every workspace (including Default Workspace), and cross-workspace auth isolation. Manage folders via a unified **Workspace Folders** list (**Add Folder** picker, hover delete, primary promotion preserving `readOnly` locks), persist saved `Default Workspace` folders across restarts, mount extra roots as `@alias/path` with optional per-root Read-Only locks and `all_roots` search/find fan-out, or run folder-less workspaces that prompt the AI to ask you to add a folder. Existing pre-v3.0.0 active folders and `recent-projects.json` entries migrate automatically on first run (with local-only defaults for migrated recents).
- **Global Landing Control Plane & Concurrent Dual Tunnels** — Manage **Cloudflare Quick Tunnel** and **Tailscale Funnel** side by side from the Landing Page's **MCP Link Management** panel (bare base URLs, inline tunnel error reporting, refresh with warning modals, silent Tailscale installation probe & download shortcut, right-side settings dropdowns), **Global Security** (Master Token + cross-workspace OAuth revocation), **Server** (compact **Server Actions** row with Quick Restart, Full Restart, and Shut Down), and **Console** via a hover-expanding left rail, while each workspace independently chooses its tunnel exposure (`Cloudflare`, `Tailscale`, or `Local Only`) and link mode.
- **IPC Supervisor, Headless Mode, Standby Recovery & CLI Lifecycle** — `easy-mcp.js` supervises `server/index.js` in-place over Node IPC for clean Full Restarts (no blank Windows CMD windows) and graceful shutdown on Ctrl+C/SIGINT/SIGTERM. Supports `--headless` mode (`easy-mcp-headless.bat` on Windows) with auto-shutdown when the last local dashboard tab closes, `node easy-mcp.js status` / `stop` subcommands, and a local-only **Standby Mode** port handoff (`server/lifecycle/standby.js`) on dashboard shutdown so you can bring the server back online with one click (**Start Server**) or close the tab to exit completely.
- **Redesigned MCP-First Dashboard** — Split Landing Page with workspace switcher, version badge, GitHub link, bundled **Release Notes** modal (`GET /api/release-notes`), Landing-only workspace deletion modal, and themed `#confirmModalOverlay` dialogs replacing all native `confirm()` prompts. Inside a workspace, a sticky top strip houses the far-left hover-expanding **Console** button (keyed on `serverStartedAt`, marking errors seen when opened, with benign `cloudflared` error code 0 disconnects downgraded to `info`), Quick Workspace Switcher dropdown + inline rename, 5-column telemetry bar (with clickable **Errors Encountered** and **Active Profile** cells), per-folder hover actions (**Copy**, **Read-Only**, inline `@alias` rename), and dedicated **MCP**, **Tool Calls**, **Security**, and **Profiles** tabs. Includes an overhauled Diff Viewer (line gutters, intraline highlights, expandable context, Split sync + Wide drawer toggle, `git diff`/`show` patch parsing), slimmed Call Detail Drawer with live Batch Trace Viewer (`liveSteps`, `offsetMs` waterfall, step filters, per-step revert badges), green/red/stopped row shimmers, smooth **SHELL EXECUTION IS ON** banner animations, chronologically ordered Markdown audit log exports, browser Back/Forward history (`?draft=new`), topmost-only Escape handling, light-mode contrast polish, and keyboard-accessible Tool Hover Cards.
- **Overhauled Profiles Studio & Ecosystem `@alias` Support** — Built-in profiles are immutable (`BUILTIN_PROFILE_IMMUTABLE`) with a **Modify** fork flow (stock CLI Sandbox is read-only and cannot be activated directly), legacy modification migration, unique `ctm<hh><mm><ss><ms>` custom IDs with no 50-profile cap, and a stationary desktop split-pane layout (**Built In / Custom** switch + scrollable selector and config cards with scroll-edge blur overlays). Includes a flat grouped tool grid with **All Eligible** checkbox, category chips, search filter, **Clear**, auto-save on **Activate**, unsaved-edit navigation guards, a slide-out **Add/Edit CLI Tool** panel, `@alias` extra-root path resolution across `dotnet_*`/`cargo_*`/`node_*`/`python_*` tools, and serialized CLI Sandbox REPL/auto-mode spawns.
- **Upgraded Allowlisted Presets (`run_preset`)** — Workspace-scoped storage (one-time migration from legacy `projectPresets`), optional `@alias/subdir` `cwd`, descriptions, human-flagged `readOnly` execution under Read-Only Mode (still requiring the `mcp:shell` OAuth scope), shell-binary confirmation guardrails, extra-root manifest suggestions, and non-detaching `/api/presets/test` execution.
- **Long-Lived Sessions & Smarter Command Runner** — Extended active MCP session idle timeout to **8 hours** (keeping 0-call probes at 15 minutes) with open SSE stream protection and keepalive activity sync. Command execution settles duplicate coalesced calls immediately on `promoteNow()`, caches completed detached job outputs for 8s, invalidates in-flight coalescing after workspace writes (`STALE_COMMAND_RUNNING`), warns/promotes overlapping foreground commands, and provides Windows PowerShell 5.1 `&&` fallback hints.
- **5-Pass Edit Engine & Rich Multi-Edit Diagnostics** — Added Pass 5 tab-vs-space indentation normalization (2- and 4-space widths), 3-line disambiguation snippets on multi-match errors, majority-EOL preservation, aggregated `EDIT_NOT_FOUND` diagnostics across multi-edit `edit_file` and `edit_files` batches, upfront idempotency pre-checks preventing duplicate `insert_after_line` retries, bounded post-edit hunk snippets, and automatic UTF-8 BOM stripping on reads, outlines, and edits.
- **Batch Tools (`batch_read` & `batch_search`) & Faster Local Reads** — Renamed `read_batch` to **`batch_read`** and added a dedicated read-only **`batch_search`** tool (`search_files` / `find_files`, up to 15 parallel calls) for consistent `batch` / `batch_read` / `batch_search` naming, skipped the 100ms sub-call pacing delay on parallel local read-only waves, unified water-filling output budgeting across `read_files` and `batch`, and aligned `read_files` line-range validation with `read_file`.
- **Security & Reliability Hardening** — Extended Secret Guard coverage to discovery tools (`get_file_info`, `list_directory`, `find_files`, `project_summary`), added live OAuth SSE sync across open dashboards, fail-closed missing-root jail checks, `GIT_CEILING_DIRECTORIES` clamped to the owning mounted root, extra-root path redaction in errors, `EXDEV` cross-drive fallback for moves/reverts, `assertWritable` checks on mutating profile tool paths, masked token display (`type="text"`) with inline `eye | rotate | copy` controls, and a `Token Lifetimes` 4-icon tile grid. Non-default workspaces always boot with `disableShell: true` and `skipJail: false`.
- **Modular Server & Dashboard Architecture + Tiered Test Suite** — Separated backend logic into isolated domain modules (`server/storage/`, `server/security/`, `server/auth/`, `server/routes/admin/`, `server/routes/mcp.js`, `server/workspaces/`, `server/mcp/`, `server/telemetry/`, `server/observability/`, `server/lifecycle/`, `server/presets.js`, and `shared/summary-tokens.js`), split `dashboard/app.js` into manifest-ordered modules under `dashboard/js/`, extracted in-process `createServer(options)` with injectable clock/I/O/process seams and stable machine-readable `err.code` values, and built a 3-tier zero-dependency `node:test` suite (`test/unit/`, `test/integration/`, `test/e2e/`) with a `node:vm` fake-DOM dashboard harness and `AGENTS.md`.

---

## Reference Documentation

- [Release Notes (`RELEASE_NOTES.md`)](RELEASE_NOTES.md) — `v3.0.0-beta.1` beta pre-release notice, upcoming `v3.0.0` features, and latest stable `v2.7.1` highlights.
- [Tools Reference (`docs/TOOLS.md`)](docs/TOOLS.md) — full 38-tool catalog, MCP annotations, batching, and editing capabilities.
- [Profiles, CLI Sandbox & Dashboard (`docs/PROFILES.md`)](docs/PROFILES.md) — ecosystem profiles, 3-mode CLI runner, and dashboard controls.
- [Security Model (`docs/SECURITY.md`)](docs/SECURITY.md) — OAuth 2.1 scopes, Folder Jail, Secret Guard, and SSRF protection.
- [CLI Options (`docs/CLI_OPTIONS.md`)](docs/CLI_OPTIONS.md) — command-line flags and configuration files.

---

## License

MIT License — Copyright (c) 2026 Anh Phong. Maintained fork (`doc-shashank/easy-mcp`). See [LICENSE](LICENSE).
