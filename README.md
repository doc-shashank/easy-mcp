# Easy MCP

**Your web AI, working on your files. Nothing else.**

Connect a local project folder to Claude Web, ChatGPT, or Gemini over the Model Context Protocol (MCP). One command and you're in — zero dependencies, modular Node.js server (`server/` + `dashboard/`), and a local-only web dashboard.

> Maintained fork of `mrkaylabs/easy-mcp` (`doc-shashank/easy-mcp`, v2.4.2) with hybrid line-range editing, `.env`/secret guard, token-efficient output hygiene, structural file outlines, 1-click undo/revert, modern native folder picker, per-tool toggles, and a live console drawer.

▶️ **Watch the v2.3.1 (Original) Demo:** [Free Claude & ChatGPT vs Gemini Pro — who controls my PC?](https://www.youtube.com/watch?v=P-xTnxFNU80)

- **Official custom MCP only.** Easy MCP uses the built-in custom MCP connector of your AI client — the standard, first-party way to connect tools. No wrapper, no proxy, no browser automation, no cookies, no login scraping.
- **One link, no login.** Paste the link into your AI account and you are done. Easy MCP never asks for your credentials and cannot touch your account.
- **Everything runs on your machine.** The server binds `127.0.0.1` only; the tunnel only carries MCP calls. Nobody can touch your files unless you hand them the link — the link is the key.
- **Safe by default.** Folder jail is ON, Secret Guard (`.env`, private keys, credentials) is ON, and Shell is OFF by default. Models reason on their own cloud VMs; Easy MCP syncs files and lets you turn Shell on only when you want tests or builds run.

If you want shell access available around the clock, run Easy MCP inside a VM, WSL distro, or dedicated VPS.

## Tunnel modes

Easy MCP publishes your local server through a tunnel. Two modes, switchable
any time from the dashboard toggle:

- **Cloudflare (default)** — a free quick tunnel, no account needed. The URL
  changes on every run, so you re-paste the MCP link after each restart. Note:
  some AI providers' servers get blocked by Cloudflare's bot protection.
- **Tailscale Funnel (persistent link)** — a stable
  `https://<machine>.<tailnet>.ts.net` address that never changes: paste the
  MCP link once and forget it. Requires [Tailscale](https://tailscale.com/download)
  installed and signed in (free plan works).

Your choice is remembered in `~/.easy-mcp/config.json`. Your access token is
generated once and stored in `~/.easy-mcp/token`, so with Funnel the MCP link
stays identical across restarts. Run with `--rotate-token` to mint a new one.

## Quickstart

One command — paste into cmd, PowerShell, or terminal (needs Node.js 18+):

```bash
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.4.2.tar.gz
```

That runs Easy MCP on the current folder and opens the dashboard in your browser. To point it at another folder:

```bash
npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.4.2.tar.gz /path/to/your/project
```

Or clone the repository directly:

```bash
git clone https://github.com/doc-shashank/easy-mcp.git
cd easy-mcp
node easy-mcp.js /path/to/your/project
```

On Windows you can also double-click `easy-mcp.bat`.

### Updating

`npx` caches each downloaded tarball URL, so pinning to a release tag guarantees a fresh install whenever you bump the tag to a newer [GitHub Release](https://github.com/doc-shashank/easy-mcp/releases) (replace `v2.4.2` in the Quickstart command with the newer tag).

The launcher automatically checks GitHub Releases on startup and prints the exact update command when a newer release is available. If you cloned the repo instead, run `git pull`.

What happens on startup:

1. A local MCP server starts on `127.0.0.1:9494`.
2. The selected tunnel publishes it at a public HTTPS address.
3. Your browser opens the local dashboard.

## Dashboard

The local-only web dashboard (`http://127.0.0.1:9494/`) is the control panel:

- **MCP link, link modes & tunnel switcher** — copyable public MCP endpoint with a **URL Only · OAuth 2.1** (default) vs **URL + Token · Instant** mode switcher, **Rotate Token** with session severance, quick-connect cards for Claude, ChatGPT, and Gemini, and a live toggle between Cloudflare Quick Tunnel and Tailscale Funnel.
- **Active workspace & modern folder picker** — switch the active folder on the fly with recent workspaces one click away, or click **Browse** to open the modern native OS folder picker (Explorer-style `IFileOpenDialog` on Windows, pre-opened to the current project on Windows/macOS/Linux).
- **Security & Access Policies + Security Sidepanel** — live toggles for **Read-Only Mode**, **Disable Shell Execution** (ON by default, with a confirmation prompt and warning banner when turned off), **Allowlisted Presets (`run_preset`)** (manage global and per-project presets with live argument preview, manifest suggestions, and 1-click **Test** runs), **Protect Secrets (`.env`, keys)** (ON by default, with confirmation + warning banner when disabled), **Disable Folder Jail**, and **OAuth Access & Consent** (live **Yes / No** dashboard verification popup for new OAuth logins, 24h access tokens + persistent refresh tokens, and per-client or global revocation). Click the **Security** button directly below **Console** to open the Security sidepanel for managing stored master keys (`~/.easy-mcp/keys.json`), switching the active master token, rotating tokens, and optionally enabling ephemeral Cloudflare auto-rotation.
- **Per-tool & category toggles** — click **Registered Tools** to open the drawer and enable/disable individual tools or whole categories (*File Read*, *File Write*, *Git*, *Web*, *Shell*). Preferences persist in `~/.easy-mcp/config.json` and broadcast `notifications/tools/list_changed` to connected clients.
- **Recent tool calls & Call Detail Drawer** — live in-flight status rows plus human-readable call summaries (last 150 calls). Click any tool call to inspect structured diffs (red/green blocks for both text and line-range edits), code previews, raw JSON arguments, and **1-click Undo / Revert** with hash-based conflict detection (last 30 file-mutating calls / 20 MB in-memory snapshot buffer).
- **Live Console Drawer** — top-right **Console** button opens a live terminal feed of server, tunnel, HTTP, and tool events with category filters, tail-follow, and click-to-inspect tool calls.
- **Active sessions & Transport Errors** — inspect active Streamable HTTP / SSE sessions (45-minute idle timeout, **Hide 0-call** filter, **Clear** button) plus a dedicated Transport & HTTP Errors panel for diagnosing `400`/`401`/`413`/aborted requests.
- **Background jobs** — monitor and stop long-running commands/dev servers started by the AI.
- **Quick Restart / Full Restart** — **Quick Restart** resets sessions, history, snapshots, and jobs **without changing the MCP link**; **Full Restart** relaunches the process from disk while preserving your current toggles and project folder.

## Tools the AI gets

`read_file`, `read_files`, `file_outline`, `write_file`, `write_files`, `edit_file`, `list_directory`, `search_files`, `get_file_info`, `delete_file`, `move_file`, `create_directory`, `find_files`, `execute_command`, `start_job`, `job_status`, `stop_job`, `list_jobs`, `git_status`, `git_diff`, `git_log`, `git_show`, `git_branches`, `project_summary`, `fetch_url`, `run_preset` *(when presets are configured)*, `get_current_project`, `set_project` *(only when folder jail is off)*.

All file access is jailed to the project folder and uses flat JSON Schemas compatible with strict MCP validators (including Gemini Web/API). Shell tools (`execute_command`, `start_job`) only work while Shell is enabled and Read-Only mode is off. Key capabilities:

- **Hybrid `edit_file`** — supports both **search/replace mode** (`old_text` + `new_text` with 3-pass exact, CRLF/LF-normalized, and trailing-whitespace matching plus self-healing closest-region errors) and **line-range mode** (`start_line`/`end_line` or `insert_after_line` + `new_text`, with optional `expected_start`/`expected_end` anchor checks and clean line deletion via `new_text: ""`). Atomic `edits: [...]` batches automatically apply pure line-range edits bottom-up and reject overlapping ranges before writing.
- **Context-safe reading (`read_file`, `read_files`)** — compact `N|line` prefixes save tokens; full `read_file` reads soft-cap at 350 lines / 25 KB (explicit slices cap at 1,000 lines / 60 KB) with continuation hints. `read_files` accepts either `paths: [...]` or `ranges: [{ path, start_line?, end_line? }]` (up to 20 files, 15 KB/file, 60 KB cumulative).
- **Fast orientation (`file_outline`, `project_summary`, `list_directory`)** — `file_outline` extracts functions, classes, methods, exports, Markdown headings, and top-level JSON keys with line numbers without reading full file bodies. `project_summary` returns a 2-level directory tree (max 80 entries), auto-detected stack/manifests (`package.json` scripts, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`), file type counts, and git status in a single call. `list_directory` uses compact `dir/` and short file sizes (`1.2 KB`).
- **Smart search (`search_files`, `find_files`)** — respects `.gitignore` and skips build/vendor/lock/minified directories and files. `search_files` groups matches under `=== file ===` headers, caps output at 200 matches / 25 KB, and supports `regex`, `case_insensitive`, `file_pattern`, `context_lines` (`0`–`5`), and `files_only: true`.
- **Output hygiene (`fetch_url`, `git_diff`, `git_show`, `execute_command`, `run_preset`, `job_status`)** — `fetch_url` strips HTML boilerplate into readable text automatically (configurable `max_chars` default 25 KB / max 100 KB, or `raw: true`). `git_diff` automatically excludes lockfiles and minified bundles unless a specific `path` is passed, and caps `git_diff`/`git_show` at 25 KB. Shell/preset outputs strip ANSI escape codes and apply head+tail slicing on huge logs.
- **Allowlisted presets (`run_preset`)** — runs human-allowlisted commands defined in `~/.easy-mcp/config.json` (global `"presets"` or per-project `"projectPresets"`, editable from the Dashboard **Manage Presets** drawer with 1-click manifest suggestions and **Test** runs) using `shell: false` (and safe Windows `.cmd` shim resolution for `npm`/`npx`), so tests/builds can run while arbitrary Shell stays off. Hidden unless at least one preset is configured.

## Options

```bash
node easy-mcp.js [folder] [--port 9494] [--funnel] [--cloudflare] [--no-tunnel]
                          [--no-open] [--read-only] [--enable-shell]
                          [--allow-secrets] [--token <token>] [--rotate-token]
                          [--dangerously-skip-jail]
```

- `--read-only` — block file writes, deletions, and command/preset execution.
- `--enable-shell` — start with shell enabled (off by default; `--disable-shell` is accepted for compatibility).
- `--allow-secrets` — start with Secret Guard disabled so `.env` and key files can be read (Secret Guard is ON by default).
- `--funnel` / `--cloudflare` / `--no-tunnel` — choose Tailscale Funnel, Cloudflare Quick Tunnel, or local-only mode.
- `--rotate-token` — mint a new master token and invalidate existing OAuth sessions.
- `--dangerously-skip-jail` — **no folder jail**: the AI can read, write, and run commands anywhere on the machine (defaults the project to the drive root). The dashboard shows a red warning while it is on.
- `--no-open` — don't automatically open the dashboard in your browser.

## Security model

- **Authentication, Scoped OAuth 2.1 & Rate Limiting:** Every MCP request requires either your master token (`Authorization: Bearer <token>`, `x-easy-mcp-token`, `?token=<token>`, `/mcp/<token>`) or an approved OAuth 2.1 Bearer token. OAuth 2.1 supports 4 enforced scope tiers (`mcp`, `mcp:read`, `mcp:write`, `mcp:shell`) across discovery metadata, consent approval, token issuance, refresh narrowing, MCP `tools/list` & `tools/call`, `/call`, and SSE sessions (`mcp:read` and `mcp:write` block shell tools; `mcp:shell` permits shell/job execution only). Sliding-window rate limiters with `Retry-After` protect `/oauth/register`, `/oauth/authorize`, `/oauth/token`, and Bearer authentication failures on `/mcp`, `/sse`, `/messages`, and `/call`. A persistent random master token is generated once and stored in `~/.easy-mcp/keys.json` (synced to `~/.easy-mcp/token`), and you can store and switch between named keys in the **Security** sidepanel. By default, **Copy Link** uses **URL Only** (`/mcp`) so AI clients authenticate via OAuth 2.1: `/oauth/authorize` triggers a **Yes / No Verification Popup** on your local dashboard (with a matching 6-character code, requested scope display, and a master-token fallback), enforces `S256` PKCE, uses 60s single-use auth codes, issues **24-hour** access tokens + persistent refresh tokens, and supports individual, global, or full-severance **Rotate Token** revocation.
- **Local-only control plane:** The dashboard (`/`, `/dashboard/*`, and `/api/*`) only accepts loopback requests without proxy/tunnel headers, requires a per-process `X-Easy-Mcp-Admin` secret, and sets `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`.
- **Folder jail:** File operations cannot escape the project folder — path traversal, absolute paths outside the root, existing or dangling symlinks escaping the root, and Windows NTFS trailing dots/spaces or alternate data streams are rejected.
- **Secret Guard (ON by default):** Blocks all file read/search/write/edit/delete/move/mkdir tools (`read_file`, `read_files`, `file_outline`, `search_files`, `write_file`, `write_files`, `edit_file`, `delete_file`, `move_file`, `create_directory`, including moving folders containing secrets) as well as `git_diff` and `git_show` (omitting touched secret files from diffstat/patches and blocking secret `<rev>:<path>` specs or raw blob/tree hashes) from accessing `.env` / `.env.*`, private keys/certs (`.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.kdbx`, `id_rsa`, `id_ed25519`, etc.), `.ssh/*`, `.aws/credentials`, `.npmrc`, `.netrc`, and similar secret files, while allowing safe templates (`.env.example`, `.env.sample`, `.env.template`, `*.pub`). Toggleable live in the dashboard or via `--allow-secrets`.
- **Safe defaults, secret scrubbing & git protection:** Shell is off by default, and Read-Only mode blocks both file writes and shell/preset execution. Turning Shell on or Secret Guard off requires confirmation and shows a persistent dashboard warning banner. All `EASY_MCP_*` variables (including `EASY_MCP_TOKEN`) are stripped from child shell, job, git, and preset environments, and master/admin tokens are redacted from shell/job/preset MCP outputs. While Shell is off (or an OAuth token lacks `mcp:shell`), writes to `.git` internals (including normalized Windows variants), `.gitmodules`, and `.gitattributes`, as well as moving directories containing `.git`, are blocked.
- **SSRF protection:** `fetch_url` only fetches public `https://` addresses — private, loopback, link-local, CGNAT/Tailscale (`100.64.0.0/10`), multicast, and IPv6-mapped private addresses are blocked, DNS failures fail closed, validated IPs are pinned against DNS rebinding, and redirects are capped.
- **Resource bounds & Undo safety:** File reads, batch reads, search outputs, JSON-RPC batches, concurrent SSE/HTTP sessions, background jobs, and undo snapshots are bounded to prevent memory/context exhaustion.
- **The link is the key:** Anyone holding your MCP link or master token has the same access as the AI. Keep both private.

## Connecting clients

Claude Web, ChatGPT, Gemini Web, Gemini API (Interactions API), Gemini CLI, Antigravity. The `/mcp` endpoint speaks Streamable HTTP (with sessions) plus the legacy SSE transport.

## License

MIT — see [LICENSE](LICENSE).
