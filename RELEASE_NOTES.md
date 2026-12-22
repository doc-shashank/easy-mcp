# Easy MCP Release Notes

## Unstable Pre-Release (`v3.0.0-alpha.2`)

**Status:** Unstable alpha preview for testing and feedback. Expect rough edges and breaking changes before `v3.0.0` reaches general availability.

**Latest Stable Release:** Stay on **[v2.7.1 on GitHub Releases](https://github.com/doc-shashank/easy-mcp/releases/tag/v2.7.1)** for production or daily use. You can run it directly with `npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.7.1.tar.gz`.

## Changes in 2nd Alpha (`v3.0.0-alpha.2`)

- **Authorization Modal Cleanup:** Removed the Target Workspace banner from the OAuth approval popup and updated the prompt copy to clearly confirm client access and browser-tab verification code matching.
- **Console Indicator & Tunnel Log Hygiene:** Opening the Console now marks existing errors as seen—clearing the red dot and error count badge until a new error arrives—and shows only **Console** on hover when there are no unread errors. Downgraded benign `cloudflared` `"canceled by remote with error code 0"` stream disconnects from `error` to `info` so normal client disconnects no longer inflate console error counts.
- **Cleaner Pill Selectors & Security Page:** Removed active indicator dots from Link, Tunnel, and CF Transport selector pills. Removed the redundant **Copy Master Token** button from OAuth Access & Consent, renamed **Revoke Workspace OAuth** to **Revoke Workspace Access**, and aligned it inline with the **OAuth Access & Consent** heading.
- **Removed Auto-Rotate on Cloudflare Renewal:** Removed the legacy Cloudflare ephemeral master-token auto-rotation toggle and runtime plumbing cleanly ahead of a future ground-up redesign.
- **Profiles Studio Polish & Read-Only Stock CLI Sandbox:** Raised the Configuration Card heading/content spacing, added dynamic top/bottom scroll-edge blur overlays to both the Profile Selector and Configuration scrollpanes, moved the Stock **CLI Sandbox** read-only template banner directly above **Profile Details**, and enforced non-editable read-only fields and handlers for **CLI Sandbox Settings** / **Allowed CLI Tools** matching other built-in profiles.
- **Bundled Release Notes:** Confirmed release notes are served purely from the bundled `RELEASE_NOTES.md` without Git fetching and simplified the modal subtitle to **Release Notes**.
- **Dedicated `batch_search` Meta-Tool:** Added a new read-only `batch_search` workflow tool (`search_files` and `find_files`, up to 15 parallel calls) whose description and MCP `initialize` instructions recommend using it instead of `batch_read` for multi-search turns, with full dashboard icon/row/detail parity.
- **Renamed `read_batch` to `batch_read`:** Renamed the read-only batch workflow tool from `read_batch` to `batch_read` across the server registry, MCP `initialize` protocol instructions, tool descriptions/error messages, dashboard icons/labels (`Batch Read`), docs, and tests for consistent `batch` / `batch_read` / `batch_search` naming.
- **Jobs Table Shimmer & Detached Call Indicators:** Added green/red one-shot completion shimmer animations to the **Active Background Jobs** table (green on exit 0 or stop, red on non-zero exit/error/timeout). Detached command calls now display `Dispatched to Job#<number>` in the Tool Calls table with a white one-shot shimmer; checking jobs (`status`/`list`) no longer triggers a shimmer, while stopping a job (`stop`) triggers a green shimmer on success.
- **Smooth Shell Warning Banner & Cleaner Workspace Pill:** Enabling Shell now smoothly fades in the **SHELL EXECUTION IS ON** banner while sliding Security Page content down (and collapses smoothly when turned off), and removed the redundant `SHELL ON` pill from the topbar workspace badge.
- **Modular Dashboard Decomposition:** Split the monolithic `dashboard/app.js` into manifest-ordered modules under `dashboard/js/` (`core/` and `views/`), keeping `dashboard/app.js` as a lightweight facade while updating `server/index.js`, `AGENTS.md`, and test harness loading.

## Upcoming Features (v3.0.0 — Alpha 1)

### Multi-Workspace & Multi-Root Support

- **Isolated Multi-Workspace Routing:** Run multiple workspaces from one server (`/mcp` for `Default Workspace` and `/w/ws_<6-hex>/mcp` for additional workspaces, plus matching `/sse`, `/messages`, and `/call` routes) with immutable IDs, isolated runtime state, and strict cross-workspace auth isolation.
- **Unified Workspace Folders & `@alias` Mounts:** Manage folders from a scrollable **Workspace Folders** list (**Add Folder** picker, hover delete, primary promotion on removal), mount extra folders as `@alias/path` with optional per-root Read-Only locks, and fan out search/find with `all_roots`.
- **Folder-Less Workspaces:** Create workspaces with no initial folder; MCP tool and resource calls fail safely with an actionable prompt instructing the AI to ask you to add a folder.
- **Workspace-Scoped OAuth 2.1 & Migration:** Scope OAuth 2.1 discovery (RFC 8414 / 9728 / 9207), PKCE consent, verification, and revocation per workspace with rotatable instant tokens. Existing pre-v3.0.0 active folders and `recent-projects.json` entries migrate automatically on first run (local-only defaults for migrated recents).

### Concurrent Dual Tunnels

- **Cloudflare + Tailscale Funnel Side-by-Side:** Run Cloudflare Quick Tunnel and Tailscale Funnel simultaneously on one server with multi-host validation, host-matched workspace isolation, and request-aware OAuth 2.1 discovery.
- **Per-Workspace Tunnel Controls:** Persist `tunnelMode` and `includeTokenInLink` per workspace, fail closed with `403` on tunneled requests to unexposed workspaces, detect Tailscale CLI availability before switching (keeping your active tunnel intact if missing), and surface clean errors instead of stuck `(tunnel starting...)` states.

### Redesigned MCP-First Dashboard

- **Split Landing Page & Release Notes Viewer:** Choose a workspace from the Landing Page (also home to workspace deletion), view version and GitHub links, and open bundled release notes via `GET /api/release-notes`.
- **Sticky Workspace Top Strip:** Launch **New Workspace** straight into the leftmost **MCP** tab in draft mode, switch between **MCP**, **Tool Calls**, **Security**, and **Profiles**, rename workspaces inline from the centered title (with `Default Workspace` locked), and toggle the left-side **Console** drawer from the far-left hover-expanding button.
- **Navigation & Accessibility Polish:** Browser Back/Forward history, unsaved profile-edit guards, topmost-only Escape modal dismissal, light-mode contrast fixes, and keyboard-accessible Tool Hover Cards.

### Overhauled Profiles Studio

- **Immutable Built-In Profiles with Fork Flow:** Built-in profiles are read-only (`BUILTIN_PROFILE_IMMUTABLE`) with a **Modify** action to fork into a custom profile, legacy modification migration, and stock CLI Sandbox activation disabled until forked.
- **Unbounded Custom Profiles:** Generate unique `ctm<hh><mm><ss><ms>` custom IDs and remove the previous 50-profile cap.
- **Split-Pane Studio & Slide-Out CLI Editor:** Stationary desktop split-pane layout with a **Built In / Custom** switch and scrollable selector card alongside a scrolling config card, flat grouped tool grid with **All Eligible** checkbox, category chips, search filter, **Clear**, auto-save on **Activate**, and a right-hand slide-out **Add/Edit CLI Tool** panel.

### Upgraded Allowlisted Presets (`run_preset`)

- **Workspace-Scoped Storage & Metadata:** Migrate legacy `projectPresets` into workspace-scoped presets with descriptions, optional `@alias/subdir` `cwd`, and extra-root manifest suggestions.
- **Safer Execution & Testing:** Support human-flagged `readOnly` presets under Read-Only Mode (still requiring the `mcp:shell` OAuth scope), shell-binary confirmation guardrails, and non-detaching `/api/presets/test` execution.

### Security, Reliability & Test Architecture

- **Hardened Multi-Root Guards:** Fail-closed missing-root jail checks, `GIT_CEILING_DIRECTORIES` clamped to the owning mounted root, extra-root path redaction in errors, `EXDEV` cross-drive fallback for moves/reverts, and `assertWritable` checks on mutating profile tool paths. Non-default workspaces always boot with `disableShell: true` and `skipJail: false`.
- **Streamlined Security UI & API:** Moved **Disable Workspace Jail** above **Allowlisted Presets**, added masked `type="text"` token display with inline `eye | rotate | copy` controls and a 4-icon **Token Lifetimes** grid, and removed custom master-token CRUD APIs (`/api/keys/add|select|delete`, keeping `/api/keys/rotate`) and Workspace Reset (`/api/workspaces/reset`).
- **Tiered Zero-Dependency Test Suite:** Extracted in-process `createServer(options)`, injectable clock/I/O/process seams, stable machine-readable `err.code` values, a 3-tier `node:test` suite (`test/unit/`, `test/integration/`, `test/e2e/`) with a `node:vm` fake-DOM dashboard harness, expanded control-plane/security/tool coverage, and `AGENTS.md`.

## Latest Stable Highlights (`v2.7.1`)

- **Strict Output Budgeting (`v2.7.1`):** Enforce strict output ceilings across tools, fair `read_files` budgeting for mixed-size results, preserved git Secret Guard notices, and `en-US` dashboard formatting.
- **39 Profile-Aware MCP Tools:** Full tool catalog across 11 categories, including dedicated read-only `read_batch` and mixed `batch` meta-tools with unified 1-click Undo and accurate per-tool MCP annotations.
- **Hot-Switchable Tool Call Profiles:** Structured `shell: false` workflows for **C# / .NET**, **Rust / Cargo**, **Node.js / TS**, **Python**, and **CLI Sandbox** (oneshot + persistent REPL).
- **Mandatory Auto-Detach & Duplicate Coalescing:** Slow commands auto-detach into `background_job` (default 10s, max 25s) to prevent HTTP timeouts, and rapid duplicate commands coalesce cleanly instead of spawning duplicates.
- **Smart 4-Pass File Editing:** `edit_file` and `edit_files` with exact, CRLF, trailing-whitespace, and uniform indentation-delta matching, line-offset auto-shifting, and granular per-file revert.
- **Real-Time Local Dashboard:** SSE live tool feed, inline diffs, 1-click Undo/Revert, preset manager, live console, and background job viewer.
- **Modular Server Package:** Decomposed `server/tools/` registry with zero external dependencies and Node.js 18+ support.
