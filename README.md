# Easy MCP

**Your web AI, working on your files. Nothing else.**

Connect a local project folder to Claude Web, ChatGPT, or Gemini over the Model Context Protocol (MCP). Zero external dependencies, modular Node.js server (`server/` + `dashboard/`), and a local-only web dashboard.

> Maintained fork of `mrkaylabs/easy-mcp` (`doc-shashank/easy-mcp` — stable `v2.5.2`, with `v2.6.0-beta.2` available as an alternative pre-release) featuring 38 consolidated flat-schema tools across 11 categories, a first-class `batch` meta-tool, hot-switchable Tool Call Profiles (including structured **C# / .NET**, **Rust / Cargo**, **Node.js / TS**, and **Python** profiles), a CLI Sandbox with a 3-mode REPL/non-REPL execution engine, SSE real-time dashboard push, granular per-file batch revert, live REPL log viewer, automatic line-offset batch editing, `.env`/secret guard, ripgrep/`git grep` search, auto-detaching background jobs, MCP Prompts & Resources, session keep-alives, 1-click undo/revert, allowlisted presets, scoped OAuth 2.1, and a live console drawer.

▶️ **Original v2.3.1 Demo:** [Free Claude & ChatGPT vs Gemini Pro — who controls my PC?](https://www.youtube.com/watch?v=P-xTnxFNU80)

- **Official custom MCP only** — uses your AI client's native custom MCP connector (Streamable HTTP + legacy SSE). No wrapper, browser automation, or account login.
- **Runs locally on `127.0.0.1`** — the tunnel carries MCP calls only; the dashboard stays loopback-only.
- **Safe by default** — Folder Jail is ON, Secret Guard (`.env`, private keys, credentials) is ON, and Shell is OFF by default.

---

## Quickstart

Requires **Node.js 18+**. Run the stable release (`v2.5.2`) directly on the current folder (or pass a target folder):

```bash
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.5.2.tar.gz
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.5.2.tar.gz /path/to/your/project
```

Alternatively, you can download and run the **`v2.6.0-beta.2` pre-release** (which adds the `batch` meta-tool, 6 built-in Tool Call Profiles across C#/.NET, Rust, Node.js/TS, Python, and CLI Sandbox, real-time SSE dashboard push, granular batch revert, REPL log viewer, and automatic line-offset batch editing):

```bash
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.6.0-beta.2.tar.gz
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.6.0-beta.2.tar.gz /path/to/your/project
```

Or run from a clone (on Windows, you can also double-click `easy-mcp.bat`):

```bash
git clone https://github.com/doc-shashank/easy-mcp.git
cd easy-mcp
node easy-mcp.js /path/to/your/project
```

On startup, Easy MCP binds `127.0.0.1:9494`, starts the selected tunnel, checks GitHub Releases for updates, and opens the local dashboard.

### Tunnel Modes

Switchable live from the dashboard (saved in `~/.easy-mcp/config.json`):

- **Cloudflare Quick Tunnel (default)** — free, no account needed; URL changes on each restart.
- **Tailscale Funnel** — persistent `https://<machine>.<tailnet>.ts.net` URL across restarts (requires [Tailscale](https://tailscale.com/download)).
- **Local-only (`--no-tunnel`)** — loopback only, no public URL.

---

## Tools the AI Gets (38 Tools Across 11 Categories)

`tools/list` is **profile-aware** and **policy-aware** (dynamically exposing tools allowed by the active Tool Call Profile, hiding write tools in Read-Only mode, and hiding shell/job tools when Shell is off), includes MCP `title` labels and per-parameter descriptions, and sends dynamic `initialize.instructions` reflecting the active workspace path, active profile, policy state, and available presets or CLI tools. All schemas are flat and Gemini-compatible.

| Category | Tools |
|---|---|
| **File Read (8)** | `read_file`, `read_files`, `file_outline`, `list_directory`, `search_files`, `find_files`, `get_file_info`, `project_summary` |
| **File Write (8)** | `write_file`, `write_files`, `edit_file`, `edit_files`, `delete_file`, `move_file`, `create_directory`, `set_project` *(only when jail is off)* |
| **Git (1)** | `git` (`action`: `status`, `diff`, `log`, `show`, `branches`) |
| **Web (1)** | `fetch_url` |
| **Shell (3)** | `execute_command`, `background_job` (`action`: `start`, `status`, `stop`, `list`), `run_preset` *(when presets exist)* |
| **C# / .NET (4)** | `dotnet_build`, `dotnet_test`, `dotnet_format`, `dotnet_project` *(active in `C# / .NET` profile)* |
| **Rust / Cargo (4)** | `cargo_check`, `cargo_build`, `cargo_test`, `cargo_lint` *(active in `Rust / Cargo` profile)* |
| **Node.js / TS (3)** | `node_script`, `node_test`, `node_typecheck` *(active in `Node.js / TS` profile)* |
| **Python (3)** | `python_test`, `python_lint`, `python_typecheck` *(active in `Python` profile)* |
| **CLI (2)** | `available_paths`, `execute` *(active in `CLI Sandbox` profile)* |
| **Workflow (1)** | `batch` *(1–15 tool calls per turn)* |

### Key Tool Capabilities

- **Hybrid `edit_file` & atomic multi-file `edit_files` with automatic line-offset resolution** — supports search/replace (`old_text` + `new_text` with 3-pass exact/CRLF/trailing-whitespace matching and closest-region hints) and line-range mode (`start_line`/`end_line` or `insert_after_line`, optional `expected_start`/`expected_end` guards, and line deletion via `new_text: ""`). Atomic `edits: [...]` batches default to `line_coords: "original"`, automatically shifting line-range and `insert_after_line` coordinates when earlier `old_text` or line-range edits insert or delete lines (including `replace_all` and out-of-order hunks) and returning post-edit shift telemetry, or opt into `line_coords: "sequential"` for running coordinates. `edit_files` applies up to 100 edits across 25 files atomically with one combined Undo snapshot.
- **Context-safe reading (`read_file`, `read_files`)** — compact `N|line` output; `read_file` caps at 350 lines / 25 KB (1,000 lines / 60 KB for explicit slices). `read_files` enforces mutual exclusion between `paths` and `ranges` (up to 20 entries, 15 KB/file, 60 KB total), deduplicates per-call file reads and byte accounting, and reports distinct `succeeded`, `failed`, and `skipped` counts when the 60 KB budget is reached.
- **First-class `batch` meta-tool** — runs 1 to 15 tool calls in a single MCP turn with fail-fast pre-validation and OAuth scope enforcement, wave execution (`parallel_reads` up to 5 concurrent workers with sequential write/shell barriers, or strict `sequential` mode), mandatory `>= 100 ms` inter-call pacing plus natural command rate limiting, fair output budgeting across steps, live per-step progress, and unified 1-click Undo snapshot merging (including `edit_file` + `move_file` sequences on the same file).
- **Tool Call Profiles & Structured Ecosystem Workflows** — persistent `~/.easy-mcp/profiles.json` with 6 hot-switchable built-in profiles (**`Default`**, **`C# / .NET`**, **`Rust / Cargo`**, **`Node.js / TS`**, **`Python`**, **`CLI Sandbox`**) plus custom profiles (including Blank Custom empty-allowlist templates), per-project pinning and optional project auto-switch, fail-closed shell/read-only overrides, `MODIFIED` tracking with 1-click factory reset, and typed `shell: false` tools across all four language ecosystems while general Shell stays OFF:
  - **C# / .NET:** `dotnet_build`, `dotnet_test`, `dotnet_format`, `dotnet_project`
  - **Rust / Cargo:** `cargo_check`, `cargo_build`, `cargo_test`, `cargo_lint` (`clippy`, `fmt_check`, `fmt`)
  - **Node.js / TS:** `node_script` (strictly allowlisted to keys defined in `package.json` `scripts`, with `list_only` inspection), `node_test` (`node --test` or configured `npm`/`pnpm`/`yarn`/`bun` test), `node_typecheck` (`tsc --noEmit`)
  - **Python:** `python_test` (`-m pytest`), `python_lint` (`-m ruff` `check`/`format_check`/`format`), `python_typecheck` (`-m pyright` / `-m mypy`) with configurable system or `.venv` Python path
- **CLI Sandbox (`available_paths`, `execute`) & 3-Mode Execution Engine** — allowlist specific local executables by path and identifier via the native file picker without enabling general Shell. Supports `oneshot` (with optional `input` stdin and auto-detach), `repl` (persistent managed interactive sessions with prompt regex + idle/no-output settle, `session_status`, `reset_session`, `close_session`, and automatic idle reaping), and `auto` (probe + automatic REPL promotion); live REPL sessions are cleaned up automatically on profile switch, folder switch, restart, or shutdown.
- **Atomic batch writes (`write_files`)** — pre-validates and pre-stats every target, snapshots existing files up front, and rolls back earlier writes if a later write fails.
- **Fast search (`search_files`, `find_files`)** — `search_files` automatically uses `rg` (ripgrep) → `git grep` → JS fallback (with ReDoS pattern rejection and a 10s deadline), respects `.gitignore` (including `**` globs), skips build/vendor/lock/minified files and protected secrets, and supports `regex`, `case_insensitive`, `file_pattern`, `context_lines` (`0`–`5`), and `files_only`.
- **Multi-language orientation (`file_outline`, `project_summary`, `list_directory`)** — `file_outline` extracts symbols with line numbers for JS/TS, C# (`.cs`, `.csproj`/`.sln`), Python, Go, Rust, Java, C/C++, SQL, Markdown, JSON, and YAML. `project_summary` returns the workspace path, file counts, detected manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`, `.sln`/`.csproj`, `pom.xml`, `build.gradle`, `CMakeLists.txt`), 2-level tree, and git status.
- **Allowlisted presets & auto-detaching slow commands (`run_preset`, `execute_command`, `background_job`)** — `run_preset` executes human-allowlisted commands from `~/.easy-mcp/config.json` with `shell: false` (safe Windows `.cmd` shim handling) even while arbitrary Shell stays off. Commands or presets running past `detach_after_ms` (default 10s) automatically detach into a tracked `background_job` (`job#N`) and return partial output + job ID instead of hitting HTTP timeouts.
- **MCP Prompts & Resources** — exposes built-in workflow prompts (`review-diff`, `project-tour`, `run-and-fix`, `find-bugs`) via `prompts/list` & `prompts/get`, plus read-only workspace resources (`easymcp://workspace/summary` and `easymcp://workspace/file/{path}`) protected by Path Guard and Secret Guard.
- **Session resilience & streaming keep-alives** — refreshes session activity across all valid JSON-RPC calls (15m probe window, 45m active window), binds `GET /mcp` SSE streams to existing `Mcp-Session-Id` headers, runs read-only JSON-RPC batches concurrently, and streams `: ping` SSE heartbeats during slow `POST /mcp` tool calls when clients accept `text/event-stream`.
- **Output hygiene** — `fetch_url` strips HTML boilerplate (configurable `max_chars` up to 100 KB, or `raw: true`), `git` (`diff`/`show`) excludes lockfiles and caps at 25 KB, and shell/preset/job outputs strip ANSI codes and apply head+tail slicing.

---

## Dashboard (`http://127.0.0.1:9494/`)

- **Connection & Tunnel Controls** — copyable MCP link with **URL Only · OAuth 2.1** (default) vs **URL + Token · Instant** modes, quick-connect guides for Claude/ChatGPT/Gemini, and live Cloudflare/Tailscale switching.
- **Workspace & Native Folder Picker** — switch active projects on the fly via recent workspaces or the native OS folder dialog (`IFileOpenDialog` on Windows; pre-opened to current project on Windows/macOS/Linux).
- **Tool Call Profiles (Top-Left `Profiles` Panel + Right-Side Editor)** — left-sliding drawer to switch, create, duplicate, or reset profiles (`BUILT-IN`, `MODIFIED`, `CUSTOM`, and `ACTIVE` pills), pin profiles to project folders with auto-switch, and a paired right-side configuration drawer (`Configure Profile: <Name>`) with a sticky translucent top bar (`Save` / `Close`), structured sections (**Profile Details**, **General Settings**, ecosystem settings for C# / Rust / Node.js / Python / CLI Sandbox, and **Tool Access**), native executable file picker, live REPL `Logs`/`Stop` controls, shell-interpreter warning guard, and a hover quick-summary card on the top-left `Profiles` FAB.
- **Security Policies & Sidepanel** — live toggles for **Read-Only Mode**, **Disable Shell**, **Protect Secrets**, and **Disable Folder Jail** (with confirmation prompts and warning banners for risky changes); **Security** sidepanel for managing named master tokens (`~/.easy-mcp/keys.json`), rotating tokens with session severance, and optional ephemeral Cloudflare rotation.
- **Manage Presets & Registered Tools** — create/edit/test global or per-project presets with auto-detected manifest suggestions; searchable and filterable Registered Tools drawer with category chips, `Hide Blocked / Hidden` toggle, hover schema cards, and instant `notifications/tools/list_changed` broadcast.
- **Real-Time Tool Call List, Granular Batch Revert & Detail Drawer** — powered by `/api/events` SSE push (with automatic polling fallback) for instant live in-flight rows, animated multi-line `batch` rows with live per-step spinners and click-to-focus step cards, hover duration/timestamp chips, search + `All`/`Writes`/`Errors` filters, toast notifications, and 1-click Markdown audit export. Click any row to inspect full relative paths (with 1-click Copy), expandable `batch` step cards with inline diffs, **Unified / Split** red-green diffs, raw arguments, outputs, and **1-click Undo / Revert** — including a **granular per-file revert modal** for multi-file `batch` / `edit_files` / `write_files` snapshots with hash-based conflict detection (last 30 mutating calls / 20 MB buffer).
- **Live Console, Sessions, Errors, REPLs & Jobs** — filterable live log drawer, active Streamable HTTP/SSE session list, dedicated Transport/HTTP Errors panel, active CLI REPL console viewer (`/api/cli/repl-logs`), clickable background job rows (click any row or **Logs** to stream output, plus **Stop** for running jobs), and **Quick Restart** (resets state without changing the MCP URL) vs **Full Restart**.

---

## CLI Options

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

---

## Security Model

- **Scoped OAuth 2.1 & Rate Limiting** — every MCP call requires either the master token or an approved OAuth 2.1 Bearer token. Supports 4 enforced scopes (`mcp`, `mcp:read`, `mcp:write`, `mcp:shell`), RFC 9728 protected-resource discovery (`resource_name: "Easy MCP v<version>"`), `S256` PKCE, 60s single-use auth codes, 24h access tokens + refresh tokens, and a live **Yes / No** dashboard verification popup (with 6-character code). Sliding-window rate limiters with `Retry-After` protect `/oauth/register`, `GET`/`POST /oauth/authorize`, `/oauth/token`, and failed Bearer attempts.
- **Local-only Control Plane** — dashboard and `/api/*` routes accept loopback requests without proxy/tunnel headers only, enforce a per-process `X-Easy-Mcp-Admin` header, and set `X-Frame-Options: DENY` + `Content-Security-Policy: frame-ancestors 'none'`.
- **Folder Jail & `.git` Protection** — rejects path traversal, out-of-root symlinks, and Windows NTFS edge cases (trailing dots/spaces, ADS). While Shell is off (or token lacks `mcp:shell`), writes to `.git`/`.gitmodules`/`.gitattributes` and moving directories containing nested `.git` internals are blocked recursively.
- **Secret Guard (ON by default)** — blocks file tools and `git` (`diff`/`show`, including colon-containing commit refs, `<rev>:<path>`, and raw blob/tree hashes) from accessing `.env*`, private keys/certs (`.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.kdbx`, `id_rsa`, `id_ed25519`), `.ssh/*`, `.aws/credentials`, `.npmrc`, and `.netrc`, while allowing safe templates (`.env.example`, `.env.sample`, `.env.template`, `*.pub`).
- **Profile Fail-Closed Enforcement & CLI Guardrails** — Tool Call Profiles can only tighten (never weaken) global Read-Only or Shell policies (`shellPolicy: 'inherit'` never enables Shell when global Shell is off; `readOnlyOverride: 'inherit'` never permits writes when global Read-Only is on). Structured ecosystem tools (`dotnet_*`, `cargo_*`, `node_*`, `python_*`) run with `shell: false`, reject `-`-prefixed flag injection on path/filter arguments, restrict `node_script` strictly to declared `package.json` scripts, and enforce Folder Jail; CLI Sandbox denylists shell interpreters (`cmd.exe`, `powershell.exe`, `pwsh`, `bash`, `sh`, `zsh`, `wsl.exe`, etc.) unless explicitly confirmed (`allowShellBinary: true`).
- **Process & Output Hygiene** — strips `EASY_MCP_*` env vars from child processes, redacts master/admin tokens from outputs, verifies process command lines before cleaning up previous instances in `server.pid`, and uses PID-scoped atomic config writes.
- **SSRF Protection (`fetch_url`)** — `https://` only, rejects embedded credentials, blocks private/loopback/link-local/CGNAT/Tailscale/multicast/IPv6-mapped addresses, pins validated DNS IPs (with dual-stack support), and enforces byte caps plus idle and total timeouts.
- **The link is the key** — anyone holding your MCP link or master token has the same access as the AI. Keep both private.

---

## Connecting Clients

Works with **Claude Web**, **ChatGPT**, **Gemini Web**, **Gemini API (Interactions API)**, **Gemini CLI**, and **Antigravity** over Streamable HTTP (`/mcp`) and legacy SSE (`/sse` + `/messages`).

## License

MIT License — Copyright (c) 2026 Anh Phong. See [LICENSE](LICENSE) for full terms.
