# Easy MCP Release Notes

## Beta Pre-Release (`v3.0.0-beta.1`)

**Status:** Beta preview for testing and feedback ahead of `v3.0.0` general availability.

**Latest Stable Release:** Stay on **[v2.7.1 on GitHub Releases](https://github.com/doc-shashank/easy-mcp/releases/tag/v2.7.1)** for production or daily use. You can run it directly with `npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v2.7.1.tar.gz`.

## Changes in 1st Beta (`v3.0.0-beta.1`)

### Global Landing Page Control Plane

- **Global MCP Link Management:** Moved shared Cloudflare Quick Tunnel and Tailscale Funnel management out of individual workspaces onto the Landing Page below the workspace list. Displays bare Cloudflare and Tailscale base URLs vertically with inline **Retry / Refresh** (warning modal before regenerating or restarting an installed tunnel), **Copy**, and right-side **Settings** dropdowns (`Enable Tunnel` + `Auto (QUIC)` / `HTTP/2 (TCP)` transport for Cloudflare; `Enable Funnel` + live CLI status for Tailscale).
- **Tailscale Missing UX:** When Tailscale is not installed, the Tailscale field displays `"Tailscale not installed."`, the **Copy** icon turns into a **Download** icon linking to the official Tailscale download page, and clicking **Retry** silently re-checks for Tailscale installation without showing a warning modal.
- **Hover-Expanding Left Rail (`MCP Link Management` / `Security` / `Server` / `Console`):** Added vertical icon tabs along the lower-left edge of the Landing Page that expand on hover to reveal their labels, switching between **MCP Link Management**, **Security**, and **Server**, plus a dedicated **Console** button (with unread error indicator) that opens the server console drawer.
- **Global Security & Master Key Management:** Moved Master Token controls (`eye | rotate | copy`, CLI `--token` override badge, and sever-all-workspaces rotation) and cross-workspace OAuth management (**Revoke All Access** + global approved client viewer) into the Landing Page **Security** panel.
- **Global Server Restarts & Console:** Moved **Quick Restart** (clears sessions, call history, snapshots, jobs, and logs across all workspaces while keeping active tunnels and links alive), **Full Restart**, **Shut Down**, and the **Console** trigger out of individual workspaces onto the Landing Page.

### Server Lifecycle, Headless Mode & Standby Recovery

- **In-Place IPC Supervisor & Graceful Shutdown:** `easy-mcp.js` now supervises `server/index.js` over Node IPC so **Full Restart** respawns in the same terminal without spawning a blank Windows CMD window (with `windowsHide: true`), and Ctrl+C/`SIGINT`/`SIGTERM` cleanly flushes OAuth state, stops tunnels, and removes `server.pid` before exit.
- **Headless Mode & CLI Subcommands:** Added `--headless` (aliases `--background`, `--daemon`), `easy-mcp-headless.bat` on Windows, `node easy-mcp.js status` and `node easy-mcp.js stop` subcommands, and `POST /api/shutdown`. In headless mode, the server auto-shuts down after a reconnect grace window once the last local dashboard tab closes, while keeping `/api/events` SSE alive across backgrounded or minimized browser tabs.
- **Landing Server Actions & Port-Handoff Standby Mode:** Replaced the Landing Server card restart rows with a compact **Server Actions** row (**Quick Restart**, **Full Restart** with warning badge, and **Shut Down** icon buttons plus a **Headless** indicator). Clicking **Shut Down** hands off the local port to a lightweight headless standby listener (`server/lifecycle/standby.js`) with an animated Landing transition (`Server has stopped` + one-click **Start Server** recovery), secured via stdin-only `ADMIN_SECRET` handoff, loopback/Host/tunnel header checks, `X-Easy-Mcp-Admin` auth, no CORS, clickjacking headers, fail-closed respawn defaults, and 15s/3s auto-exit timers. `easy-mcp.bat` now closes automatically on clean exit (pausing only on error).

### Dashboard & Layout Polish

- **Landing Page & Tunnel Errors:** Eliminated permanent vertical scroll on the Landing Page, equalized global panel heights to prevent tab-switch jitter, inset the workspace list scrollbar with edge fade masks, floated the Server Disconnected banner top-right, added slide-out workspace deletion animations, and moved tunnel errors (such as Cloudflare rate limits) inline inside the URL input field.
- **Workspace Security, MCP & Profiles Studio:** Reorganized Workspace Security into a two-column layout (Policies on the left, Active Token and a compact OAuth Access card with **See All** on the right) with icon Copy buttons; refined Workspace MCP & Draft Mode (hover-revealed Primary folder pill, animated warning icon, Draft Cancel/Create buttons inside the top card); and upgraded Profiles Studio Tool Access to 2-column cards with icon clear/delete/discard actions and improved per-field search matching.

### Uniform Default Workspace Routing & Token Isolation

- **Uniform `/w/ws_default/mcp` Endpoints:** Switched Default Workspace displayed links and workspace-scoped OAuth 2.1 discovery/issuers to `/w/ws_default/mcp` (matching `/w/ws_<hex>/mcp` for custom workspaces), while keeping legacy `/mcp`, `/sse`, `/messages`, `/call`, and root `/oauth/*` routes working as backwards-compatible aliases.
- **Isolated Default Workspace Token:** Default Workspace now generates and persists its own rotatable per-workspace token (`Active Workspace Token` in its Security tab) independent from the global Master Token, while continuing to accept the Master Token as a backwards-compatible fallback for Default Workspace / legacy `/mcp` and `--token` CLI overrides.
- **Decoupled Tunnel Exposure & Cleaner Workspace MCP Tab:** Starting/stopping global tunnels is now persisted in `~/.easy-mcp/config.json` (`enabledTunnels`) via `POST /api/tunnels/set`, `POST /api/tunnels/refresh`, and `POST /api/tunnels/settings`. Selecting a tunnel inside a workspace's **Link & Exposure** card only controls that workspace's exposure without mutating global tunnel processes, while Global Presets and Profiles remain conveniently inside workspaces.

## Changes in 4th Alpha (`v3.0.0-alpha.4`)

### Workspace Navigation, State Isolation & Draft Mode

- Clear stale workspace DOM elements, Profile/Preset editor state, and open drawers/modals on workspace switches, Landing navigation, and browser Back/Forward (`popstate`).
- Push a `?draft=new` history entry when entering New Workspace Draft Mode, hide the global CF Transport row so draft mode cannot mutate live settings, and default Draft Mode to **Local Only** on `--no-tunnel` servers.
- Guard against duplicate workspace creation on rapid Enter presses, clear stale tab warning dots, and keep global OAuth consent popups and Console updates active during Draft Mode.
- Correct per-view `document.title` values and add visible server-disconnect indicators on both the Landing Page and workspace topbar (red status dot + rename lock).
- Add a topbar Quick Workspace Switcher dropdown alongside inline rename, plus hover-revealed topbar back chevron and stationary Landing Page workspace cards.

### Tunnels & Workspace Folders

- Require an active public URL for `tunnelExposed` and mark `slot.active = false` immediately when `cloudflared` crashes, errors, or fails to spawn.
- Refresh `rootMissing` across all workspace summaries in `/api/dashboard`.
- Add a Tailscale availability guard to `POST /api/workspaces/create` and enable the **Reconnect** retry button for failed Tailscale Funnel workspaces.
- Add per-folder hover quick actions (Copy path, Read-Only toggle, inline `@alias` rename via `/api/workspaces/roots/update`), **Primary** / `@alias` / `Read-Only` badges, and an empty-state prompt.
- Surface `pickFolder()` feedback via toasts on non-MCP tabs and harden all Copy/Export buttons against rapid double-clicks and clipboard rejections.

### Diff Viewer, Call Detail Drawer & Batch Trace Viewer

- Overhaul diff rendering across `edit_file`, `edit_files`, `write_file`, `write_files`, `delete_file`, and `git diff` / `git show` with non-selectable line-number gutters, intraline word/token highlights, expandable unchanged-context separators, and **Wrap** / **Copy** / **Collapse** controls.
- Synchronize Split diff horizontal scrolling and row alignment across the 250-line expand boundary, add a persistent Wide drawer toggle (`#callDrawerWideBtn`) with auto-expand for Split diffs, and strip heavy diff arrays from `/api/dashboard` while retaining full metadata in `/api/call-details`.
- Visually distinguish failed/unapplied edits, reverted files, and `replace_all` occurrence counts, and display `"Wrote"` vs `"Created"` for `write_file` overwrites (including inside batches).
- Slim `#callDrawer` into a sticky inline header with compact `detailMetaGrid` parameters, auto-sized textareas, and a collapsed **Technical details** footer, while eliminating async drawer race conditions and leaked 600ms polling intervals.
- Upgrade `batch` inspection with bounded per-step output previews, live in-flight step updates (`liveSteps`, `offsetMs` waterfall bars), **Expand/Collapse all** and **All / Writes / Errors** filters, smart auto-open, and per-step revert badges.
- Deduplicate linked Streamable HTTP + SSE MCP sessions into a single `streamable-http+sse` row with accurate call counts, strengthen `renderCallsTable()` diff-key fingerprinting, and keep live running elapsed chips visible.
- Route cross-workspace reverts and detached job log views using the call's owning `workspaceId`, reset Revert Modal 409 conflict states on checkbox changes, preserve failed `edit_file` / `edit_files` step arguments in `batch`, widen `#jobsCard` Actions (`124px`), enable row-click on `#replBody`, guard `timeAgo()`, and replace invalid nested `<div>` elements inside batch `<button>` rows.

### Profiles Studio & CLI Sandbox

- Attach `friendlyName` to `/api/dashboard` `allTools` items so Profiles Tool Access search and tooltips match friendly names.
- Stop SSE ticks from switching users back to the `Built In` tab after cancelling `+ New Profile` or deleting a custom profile, and propagate `workspaceId` on profile save/create/delete requests.
- Add live dirty-state UI in Profiles Studio (disabled **Save** when clean, **Unsaved** badge, **Discard** draft button, and icon-based **Duplicate** custom profile).
- Update the Tool Access matrix live for `Force Read-Only Mode`, `background_job` detachable-tool eligibility, and global tool disables.
- Validate `promptPattern` regexes (including ReDoS checks) inside the CLI Tool Drawer before closing, preserve `allowShellBinary` consent while editing paths, surface file-picker statuses (`busy` / `timeout` / errors), reset `+ New Profile` type to `standard`, and recalculate profile selector marquees on tab reveal and resize.

### Security, OAuth, Presets, Console & UI Polish

- Replace all remaining native `confirm()` dialogs with a themed async `#confirmModalOverlay` (danger/warn variants, Escape/backdrop dismiss).
- Lock `#togReadOnly` ON and disable it when the active profile enforces `Force Read-Only Mode`, and add HTTP/network error toasts and state rollback across Security, OAuth, and Tool Drawer actions.
- Refresh expired OAuth approval modals automatically, preserve focused OAuth client highlighting, and show `"Refresh active"` alongside minute-granularity `<1h` access-token expiries.
- Prevent Presets `<datalist>` flicker, duplicate suggestion fetches, scope-switch edit duplicates, unlocked Enter submits, and description wipes on suggested updates.
- Key Console unread-error tracking on process-scoped `serverStartedAt`, isolate live running entries into `#consoleLiveSlot` to preserve scroll/selection, refresh open Tool Hover Cards on toggle, and add close-button and tap-outside dismissal on narrow viewports.
- Expand the telemetry bar to 5 columns (adding **Active Profile** and clickable **Errors Encountered** jump-to-errors), add light-yellow stopped shimmers (`row-finish-stop`) with smoother one-shot sweeps, auto-scroll Active Background Jobs on new jobs, replace the Security tab dot with an animated yellow warning icon, switch Profiles scroll edges to `mask-image` fades, polish Light Mode CSS variables, raise `#introOverlay` above `.ws-topbar` (`z-index: 2600`), and add `role="dialog" aria-modal="true"` plus keyboard support to clickable telemetry cards.

### Backend Security, Auth Revocation & Secret Guard Hardening

- Close active OAuth-bound SSE streams and invalidate `sseSessionTokens` / `mcpSessions` immediately upon workspace, client, or global OAuth revocation.
- Add CORS headers and `204` preflight responses to `/oauth/*` and `/w/<wsId>/oauth/*` routes.
- Close the `git diff` / `git show` Secret Guard rename/copy bypass (including targeted `path:` diffs against renamed secret files), enforce `assertNotSensitive` in `search_files`, and exclude secret files and extensions from `project_summary`.
- Preserve `primaryReadOnly` when `createWorkspace` promotes a read-only root, enforce primary-root writability across mutating ecosystem profile tools (`dotnet_format`, `dotnet_project`, `cargo_lint`, `python_lint`), and gate effective read-only policies consistently.
- Reject empty/control-char paths in `setProjectAsync`, tighten global/workspace preset `cwd` validation, return `400 ROOT_UNAVAILABLE` from `/api/presets/test` on missing roots, and enforce `run_preset` validation precedence under Read-Only Mode.

### Lifecycle, Architecture & Tool Reliability

- Separate monolithic backend files into isolated domain modules: `server/storage/` (`atomic-file.js`, `config-store.js`), `server/security/` (`errors.js`, `path-guard.js`, `network-guard.js`, `process-env.js`), `server/auth/` (`scopes.js`, `key-store.js`, `oauth.js`), `server/routes/admin/` (`assets.js`, `dashboard-view.js`, `workspaces.js`, `profiles.js`, `presets.js`, `security.js`, `runtime.js`), `server/workspaces/` (`index.js`, `workspace-store.js`), `server/mcp/session-store.js`, `server/telemetry/call-history.js`, `server/observability/logger.js`, `server/lifecycle/restart.js`, `server/tools/shared/process-primitives.js`, and `shared/summary-tokens.js`.
- Respect CLI tunnel flags (`--no-tunnel`, `--funnel`, `--cloudflare`) over persisted workspace defaults without leaving `--no-tunnel` workspaces stuck on `(tunnel starting...)`.
- Normalize `ws.setProfileId` casing and synchronize `autoSwitchByProject` with `profileManager` (skipping non-activatable built-in profiles).
- Prevent `background_job(stop)` and `/api/stop-job` from mutating already-finished jobs.
- Exclude timed-out and aborted runs from the 8s dedup cache across shell, presets, and CLI Sandbox, and ensure `runner.js` and `cli-runner.js` always report `exitCode: -1` on timed-out or aborted runs even if the child exits `0` during termination.
- Fix `cliRunner` `idleReaper` timer leaks on workspace disposal and `pendingSessionSpawns` cancellation races.
- Emit `/api/events` `security` pushes on master-token rotation and randomize `saveConfig` temp filenames.
- Add `withFileLock` serialization and same-path / Windows case-only rename handling to `delete_file` and `move_file`.
- Fix trailing-newline matching in `edit-engine` Passes 3–5, `search_files` `@alias/` `file_pattern` globs, `context_lines` parity under fast backends, and `resolveToolPathArg` for non-alias `@scope/` paths.
- Harden UTF-16 surrogate handling in `sliceCommandOutput` and `decodeHtmlEntities`, `extractFileOutline(..., 0)`, past-EOF `read_file` / `read_files` metadata, JSON-RPC `-32600` validation, and `POST /messages` SSE activity tracking.

## Changes in 3rd Alpha (`v3.0.0-alpha.3`)

### Sessions & Command Runner

- Raise active MCP session idle timeout from 45 minutes to 8 hours (keeping 0-call probes at 15 minutes), protect SSE-bound sessions from idle eviction, refresh `lastActivity` on SSE open and keepalive pings, clear sessions on workspace token rotation, and update the dashboard subtitle to `8h idle`.
- Settle Call #1 immediately as detached when Call #2 promotes it via `promoteNow()`, and cache completed detached job outputs for 8s when exiting cleanly without intervening writes.
- Track workspace mutation epochs so post-edit runs refuse to coalesce onto stale pre-edit running jobs (`STALE_COMMAND_RUNNING`), and promote overlapping foreground commands after the 500ms rate-limit window with a concurrency notice.
- Add a Windows PowerShell 5.1 `&&` runtime stderr hint, keep `recentCalls` and Markdown audit exports strictly ordered by call ID descending, and include `· Dispatched to Job#<N>` on detached entries.

### Edit Engine, Reads & Batching

- Add 3-line disambiguation snippets on multi-match errors (up to 5 matches), Pass 5 tab-vs-space indentation normalization (2- and 4-space widths), majority-EOL detection, aggregated `EDIT_NOT_FOUND` diagnostics (up to 5 mismatches), upfront idempotency pre-checks before `edit_file` / `edit_files`, and bounded post-edit hunk snippets.
- Extract `allocateWaterFillingBudget` in `server/tools/shared/output.js` for `read_files` and `batch`, align `read_files` line-range validation with `read_file`, strip leading UTF-8 BOM (`\uFEFF`) in `bufferToUtf8Text`, and skip the 100ms sub-call pacing delay on parallel local read-only waves (`batch_read` and `batch_search`).

### Security, Profiles, Tunnels & Cleanup

- Enforce Secret Guard in `get_file_info`, `list_directory` (depth 1 and recursive tree views), `find_files`, and `project_summary`.
- Preserve `readOnly: true` when promoting a read-only extra root to primary (`primaryReadOnly`) and restore saved `Default Workspace` `primaryRoot` paths on startup when no explicit folder argument is passed.
- Omit `--iglob` for plain substring `file_pattern` filters under `ripgrep` for directory-segment parity with `git-grep` and the JS fallback.
- Add `resolveToolPathArg` for `@alias` paths across `dotnet_*`, `cargo_*`, `node_*`, and `python_*`, fix double-prefixed `dir` paths in `node_test` / `node_typecheck`, and preserve explicit `timeout_ms` after auto-detach in `runStructuredCommand`.
- Serialize initial CLI Sandbox `repl`/`auto` spawns, include `command` in `auto`-mode dedup keys, and emit a notice when an `auto`-mode process exits before REPL promotion.
- Fail closed (`active: false`, empty URL, `FUNNEL_FAILED`) when `tailscale funnel --bg` fails, and emit `onStateChanged('oauth')` across `decidePendingRequest`, fallback `POST /oauth/authorize`, and `revokeAllOAuthState`.
- Decompose `server/index.js` into `server/presets.js`, `server/routes/admin.js`, and `server/routes/mcp.js`; introduce shared `summary-tokens.js` formatting and `server/tools/profiles/_shared.js` schemas; and remove legacy v2 `savedKeys`, `recentProjects`, `POST /api/profiles/reset`, and dead backend/dashboard/CSS code.

## Changes in 2nd Alpha (`v3.0.0-alpha.2`)

### Batch Tools & Dashboard Modularization

- Add dedicated read-only `batch_search` (`search_files` / `find_files`, up to 15 parallel calls) and rename `read_batch` to `batch_read` across the tool registry, MCP `initialize` instructions, dashboard, docs, and tests.
- Split monolithic `dashboard/app.js` into manifest-ordered modules under `dashboard/js/` (`core/` and `views/`), keeping `dashboard/app.js` as a thin Node facade.

### Dashboard UX, Console & Profiles

- Remove the Target Workspace banner from the OAuth approval popup and clarify browser-tab verification wording.
- Mark Console errors as seen when opening the Console, show only **Console** on hover when unread count is 0, and downgrade benign `cloudflared` `"canceled by remote with error code 0"` disconnects from `error` to `info`.
- Remove active indicator dots from Link, Tunnel, and CF Transport pills, remove the redundant **Copy Master Token** button, rename **Revoke Workspace OAuth** to **Revoke Workspace Access**, and remove legacy Cloudflare auto-rotate plumbing.
- Enforce read-only fields on the Stock **CLI Sandbox** template, move its read-only banner above **Profile Details**, and add scroll-edge overlays and tighter heading spacing in Profiles Studio.
- Add green/red one-shot completion shimmers to **Active Background Jobs**, white shimmer + `Dispatched to Job#<number>` on detached tool calls, smooth **SHELL EXECUTION IS ON** banner animations, and remove the redundant `SHELL ON` topbar pill.
- Serve release notes purely from bundled `RELEASE_NOTES.md` and simplify the modal subtitle to **Release Notes**.

## Upcoming Features (`v3.0.0` — Alpha 1)

### Multi-Workspace & Multi-Root Support

- **Isolated Multi-Workspace Routing:** Run multiple workspaces from one server (`/mcp` for `Default Workspace` and `/w/ws_<6-hex>/mcp` for additional workspaces, plus `/sse`, `/messages`, and `/call`) with immutable IDs, isolated runtime state, and strict cross-workspace auth isolation.
- **Unified Workspace Folders & `@alias` Mounts:** Manage folders from a scrollable **Workspace Folders** list (**Add Folder** picker, hover delete, primary promotion on removal), mount extra folders as `@alias/path` with optional per-root Read-Only locks, and fan out search/find with `all_roots`.
- **Folder-Less Workspaces:** Create workspaces with no initial folder; MCP tool and resource calls fail safely with an actionable prompt instructing the AI to ask you to add a folder.
- **Workspace-Scoped OAuth 2.1 & Migration:** Scope OAuth 2.1 discovery (RFC 8414 / 9728 / 9207), PKCE consent, verification, and revocation per workspace with rotatable instant tokens, and migrate pre-v3.0.0 active folders and `recent-projects.json` on first run.

### Concurrent Dual Tunnels

- **Cloudflare + Tailscale Funnel Side-by-Side:** Run Cloudflare Quick Tunnel and Tailscale Funnel simultaneously on one server with multi-host validation, host-matched workspace isolation, and request-aware OAuth 2.1 discovery.
- **Per-Workspace Tunnel Controls:** Persist `tunnelMode` and `includeTokenInLink` per workspace, fail closed with `403` on tunneled requests to unexposed workspaces, detect Tailscale CLI availability before switching, and surface clean errors instead of stuck `(tunnel starting...)` states.

### Redesigned MCP-First Dashboard

- **Split Landing Page & Release Notes Viewer:** Choose a workspace from the Landing Page (also home to workspace deletion), view version and GitHub links, and open bundled release notes via `GET /api/release-notes`.
- **Sticky Workspace Top Strip:** Launch **New Workspace** straight into the leftmost **MCP** tab in draft mode, switch between **MCP**, **Tool Calls**, **Security**, and **Profiles**, rename workspaces inline from the centered title, and toggle the left-side **Console** drawer.
- **Navigation & Accessibility Polish:** Support browser Back/Forward history, unsaved profile-edit guards, topmost-only Escape modal dismissal, light-mode contrast fixes, and keyboard-accessible Tool Hover Cards.

### Overhauled Profiles Studio

- **Immutable Built-In Profiles with Fork Flow:** Keep built-in profiles read-only (`BUILTIN_PROFILE_IMMUTABLE`) with a **Modify** fork flow into custom profiles, legacy modification migration, and stock CLI Sandbox activation disabled until forked.
- **Unbounded Custom Profiles:** Generate unique `ctm<hh><mm><ss><ms>` custom IDs and remove the previous 50-profile cap.
- **Split-Pane Studio & Slide-Out CLI Editor:** Stationary desktop split-pane layout with a **Built In / Custom** switch, flat grouped tool grid with **All Eligible** checkbox, category chips, search filter, **Clear**, auto-save on **Activate**, and a slide-out **Add/Edit CLI Tool** panel.

### Upgraded Allowlisted Presets (`run_preset`)

- **Workspace-Scoped Storage & Metadata:** Migrate legacy `projectPresets` into workspace-scoped presets with descriptions, optional `@alias/subdir` `cwd`, and extra-root manifest suggestions.
- **Safer Execution & Testing:** Support human-flagged `readOnly` presets under Read-Only Mode (still requiring the `mcp:shell` OAuth scope), shell-binary confirmation guardrails, and non-detaching `/api/presets/test` execution.

### Security, Reliability & Test Architecture

- **Hardened Multi-Root Guards:** Fail-closed missing-root jail checks, `GIT_CEILING_DIRECTORIES` clamped to the owning mounted root, extra-root path redaction in errors, `EXDEV` cross-drive fallback for moves/reverts, and `assertWritable` checks on mutating profile tool paths. Non-default workspaces always boot with `disableShell: true` and `skipJail: false`.
- **Streamlined Security UI & API:** Move **Disable Workspace Jail** above **Allowlisted Presets**, add masked `type="text"` token display with inline `eye | rotate | copy` controls and a 4-icon **Token Lifetimes** grid, and remove custom master-token CRUD APIs (`/api/keys/add|select|delete`) and Workspace Reset (`/api/workspaces/reset`).
- **Tiered Zero-Dependency Test Suite:** Extract in-process `createServer(options)`, injectable clock/I/O/process seams, stable machine-readable `err.code` values, a 3-tier `node:test` suite (`test/unit/`, `test/integration/`, `test/e2e/`) with a `node:vm` fake-DOM dashboard harness, and `AGENTS.md`.

## Latest Stable Highlights (`v2.7.1`)

- **Strict Output Budgeting (`v2.7.1`):** Enforce strict output ceilings across tools, fair `read_files` budgeting for mixed-size results, preserved git Secret Guard notices, and `en-US` dashboard formatting.
- **39 Profile-Aware MCP Tools:** Full tool catalog across 11 categories, including dedicated read-only `read_batch` and mixed `batch` meta-tools with unified 1-click Undo and accurate per-tool MCP annotations.
- **Hot-Switchable Tool Call Profiles:** Structured `shell: false` workflows for **C# / .NET**, **Rust / Cargo**, **Node.js / TS**, **Python**, and **CLI Sandbox** (oneshot + persistent REPL).
- **Mandatory Auto-Detach & Duplicate Coalescing:** Slow commands auto-detach into `background_job` (default 10s, max 25s) to prevent HTTP timeouts, and rapid duplicate commands coalesce cleanly instead of spawning duplicates.
- **Smart 4-Pass File Editing:** `edit_file` and `edit_files` with exact, CRLF, trailing-whitespace, and uniform indentation-delta matching, line-offset auto-shifting, and granular per-file revert.
- **Real-Time Local Dashboard:** SSE live tool feed, inline diffs, 1-click Undo/Revert, preset manager, live console, and background job viewer.
- **Modular Server Package:** Decomposed `server/tools/` registry with zero external dependencies and Node.js 18+ support.
