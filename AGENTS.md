# AGENTS.md

Guidance for coding agents working in `easy-mcp`.

## Project Overview

Easy MCP is a **zero-dependency, CommonJS Node.js (>=18)** MCP server (Streamable HTTP `/mcp` + legacy SSE `/sse`) with multi-workspace routing (`/w/ws_<id>/mcp`), `@alias` multi-root folder mounting, workspace-scoped OAuth 2.1, hot-switchable Tool Call Profiles, and a local-only vanilla HTML/CSS/JS web dashboard.

There is **no build or transpile step**. `dashboard/index.html`, `dashboard/style.css`, and the manifest-ordered classic scripts in `dashboard/js/` (`dashboard/js/manifest.js`) are read directly from disk at server startup.

## Commands

Run the built-in `node:test` suite (~140 tests across unit, integration, and e2e):

```bash
npm test                  # Full tiered suite (unit + integration + e2e)
npm run test:unit         # Fast unit & hygiene checks (~2s)
npm run test:integration  # In-process HTTP/MCP/tool integration tests (~10s)
npm run test:e2e          # Real child-process CLI smoke tests (~1s)
npm run test:coverage     # Full suite with --experimental-test-coverage
```

- On Windows PowerShell where `npm.ps1` may be blocked by execution policy, invoke `node --test` directly (e.g., `node --test test/unit/*.test.js`).
- Run a single test file with `node --test test/unit/<file>.test.js`.

## Architecture Map

- **Entrypoints**:
  - `easy-mcp.js` — CLI launcher (arg parsing, PID cleanup, token loading, browser open, update check).
  - `server.js` — Thin CLI entrypoint calling `server/index.js`'s `startFromCli()`.
  - `server/index.js` — HTTP/MCP/SSE/dashboard composition root; exports `createServer(options)` for in-process testing and `startFromCli()`.
- **Core Server Modules (`server/`)**:
  - `security.js` — `DomainError`/`codedError`/`HttpError`/`ScopeError`, `createPathGuard` (multi-root jail + symlinks + Windows NTFS guards), Secret Guard (`isSensitiveRelPath`), `.git` guards, `isPrivateHost` (SSRF), sliding-window `createRateLimiter`, `buildSafeChildEnv`, preset command parser.
  - `workspaces.js` — Multi-workspace lifecycle, `@alias` extra roots, folder-less workspaces, `RESULT_PREVIEW_TOOLS`, atomic persistence (`~/.easy-mcp/workspaces.json`).
  - `oauth.js` — Workspace-scoped OAuth 2.1 + PKCE (`S256`), 4-tier scope lattice (`mcp`, `mcp:read`, `mcp:write`, `mcp:shell`), RFC 8414/9728 discovery, rate limiting.
  - `profiles.js` — Built-in (`default`, `csharp`, `rust`, `node`, `python`, `cli-sandbox`) & custom profiles, CLI tool validation, project auto-switching.
  - `snapshots.js` — Async in-memory ring buffer for 1-click Undo / partial revert & 409 conflict checks.
  - `cli-runner.js` — 3-mode CLI Sandbox execution engine (`oneshot`, `repl`, `auto`).
  - `tunnel.js` — Dual Cloudflare Quick Tunnel + Tailscale Funnel manager.
  - `folder-picker.js` — Cross-platform native folder/file dialogs.
- **Modular Tool Registry (`server/tools/`)**:
  - `index.js` — Deterministic `ORDERED_TOOL_NAMES` registry, policy/scope/profile gating, `toolList()`, `callToolDetailed()`.
  - `core/` — `file-read.js`, `file-write.js`, `file-edit.js`, `search.js`, `shell.js`, `git.js`, `web.js`, `cli.js`, `batch.js`.
  - `profiles/` — `dotnet.js`, `cargo.js`, `node.js`, `python.js`.
  - `shared/` — `output.js`, `validation.js`, `edit-engine.js`, `fs-helpers.js`, `runner.js`, `metadata.js`.
  - `prompts-resources.js` — MCP prompts and `easymcp://` resources.
- **Dashboard (`dashboard/`)**:
  - `index.html`, `style.css` — Local-only vanilla HTML/CSS dashboard shell.
  - `js/manifest.js` — Single source of truth for ordered classic scripts in `dashboard/js/core/` (`state.js`, `tool-metadata.js`, `dom-utils.js`, `events-boot.js`) and `dashboard/js/views/` (`calls-formatters.js`, `navigation.js`, `mcp-workspace.js`, `calls-feed.js`, `security.js`, `presets.js`, `drawers.js`, `profiles-cli-drawer.js`, `profiles-editor.js`). Served concatenated at `/dashboard/app.js` and individually via an allowlist at `/dashboard/js/*` with SSE `/api/events` dirty-push updates.
  - `app.js` — Thin Node CommonJS facade evaluating `DASHBOARD_SCRIPTS` in a same-realm IIFE to export pure UI helpers for Node unit tests.

## Hard Invariants (Enforced by Tests)

1. **Zero dependencies**: Never add entries to `dependencies` or `devDependencies` in `package.json`. Use Node.js built-ins only (`test/unit/code-hygiene.test.js`).
2. **No synchronous `fs.*Sync` in async runtime modules**: `server/tools/**`, `server/snapshots.js`, and `server/cli-runner.js` must use `fs.promises` exclusively (`test/unit/code-hygiene.test.js`).
3. **Syntax check**: All runtime JS files (`easy-mcp.js`, `server.js`, `dashboard/**/*.js`, `server/**/*.js`) must pass `node --check`.
4. **Coded errors**: Throw structured errors via `codedError(code, msg, extra)`, `HttpError`, or `ScopeError` from `server/security.js` (e.g., `VALIDATION_ERROR`, `READ_ONLY`, `SHELL_DISABLED`, `PROFILE_BLOCKED`, `NO_ACTIVE_FOLDER`, `SSRF_BLOCKED`, `INVALID_ALIAS`). Do not replace coded errors with plain uncoded `Error`s.
5. **Adding or changing a tool requires full parity** (`test/unit/tools-metadata.test.js`):
   - Spec must define `name`, `friendlyName`, `summary`, valid `category` (from `TOOL_CATEGORIES`), `description`, `inputSchema` (every property must have a non-empty `description`; never leak `deps.*` strings), `annotations`, `formatSummary(args, meta, helpers)`, and `async run(args, ctx, deps)`.
   - Register the tool name in `ORDERED_TOOL_NAMES` in `server/tools/index.js`.
   - Add matching entries to `TOOL_ICONS` and `TOOL_ICON_CAT` in `dashboard/js/core/tool-metadata.js`.
   - If the tool returns command/structured preview output for the dashboard, add it to `RESULT_PREVIEW_TOOLS` in `server/workspaces.js`.
   - Update `docs/TOOLS.md` and `README.md` if the tool catalog or count changes.

## Security & Hygiene Rules

- **Fail-closed defaults**: Folder Jail ON, Secret Guard ON, Shell OFF. Never persist unsafe flags (`disableShell: false`, `skipJail: true`) to `~/.easy-mcp/workspaces.json`; non-default workspaces always boot with shell off and jail on.
- **Profiles only tighten**: A profile may force Read-Only or disable Shell, never weaken global restrictions.
- **Multi-root & symlink safety**: All file/search/git tools must go through `deps.pathGuard` (`resolveInProject`, `assertNotSensitive`, `assertWritable`, `relOf`). Respect per-root `readOnly`, fail closed on missing roots, protect mounted root directories from delete/move, and preserve `.git`/`.gitmodules`/`.gitattributes` guards when shell is off or `mcp:shell` is absent.
- **Process execution**: Structured profile tools and presets must spawn with `shell: false`, reject `-`-prefixed flag injection on path/filter args, strip `EASY_MCP_*` env vars (`buildSafeChildEnv`), and obey auto-detach bounds (`clampDetachAfterMs`, default 10s, max 25s).
- **Output budgeting & redaction**: Strictly enforce `max_output_chars` including wrappers, headers, labels, and truncation markers. Apply budgeting *after* secret redaction, slice with `safePrefix`/`safeSuffix` (never split UTF-16 surrogate pairs), and redact host paths via `redactProjectRoot` (mapping extra roots to `@alias`).
- **Control plane & OAuth isolation**: `/api/*` and dashboard routes are loopback-only, require `X-Easy-Mcp-Admin`, and must reject proxied/tunneled requests. Tokens and OAuth issuers must never cross workspace boundaries.
- **Atomic file writes**: Config and secret files under `~/.easy-mcp/` must be written to a PID-scoped temp file (`mode: 0o600`), renamed atomically, and unlinked on failure.

## Dashboard Conventions

- Keep browser globals guarded (`if (typeof document !== 'undefined')` / `if (typeof window !== 'undefined')`) in `dashboard/js/**/*.js` so `dashboard/app.js` can evaluate them in Node for unit tests.
- Escape all dynamic strings with `esc()` when constructing HTML.
- Keep all element `id`s in `dashboard/index.html` unique, and keep interactive search/filter inputs (e.g. `#toolSearchInput`, `#toolHideLockedCb`) outside dynamically re-rendered containers (`#toolDrawerBody`) so SSE/poll ticks never steal focus.
- Do not emit native `title=""` tooltips in batch call cells (`test/unit/dashboard-helpers.test.js`).

## Testing Conventions

- **Use existing helpers** in `test/helpers/`:
  - `startTestServer(t, opts)` (`server.js`) — In-process server on ephemeral port `0` with isolated temp `easyMcpHome` and automatic `t.after()` teardown. Prefer this over spawning child processes; reserve `spawnServerProcess` for `test/e2e/`.
  - `createTestRegistry(t, opts)` (`workspace.js`) — Isolated tool registry harness with automatic job/REPL cleanup.
  - `createFakeClock()` (`clock.js`) — Injectable deterministic clock/sleep for pacing and rate-limiter tests (avoid real `setTimeout` waits where injectable clocks exist).
  - `requireCapability(t, name)` (`capabilities.js`) — Skip cleanly when OS capabilities (`git`, `gitSubmodule`, `fileSymlink`, `dirSymlink`, `npm`, `powershell`) are unavailable.
  - `assertThrowsCode` / `assertRejectsCode` / `assertMcpToolOk` / `assertWithinBudget` / `assertNoUnpairedSurrogates` / `assertNoSecretLeak` / `assertNoHostPathLeak` (`assertions.js`).
  - `dom-stub.js` — `node:vm` fake DOM harness for `dashboard/app.js` runtime tests.
- **Never touch the real `~/.easy-mcp`**: Always pass a temp `easyMcpHome` directory via `createTempDir(t)`.

## Cross-Platform Notes (Windows + POSIX)

- Compare canonical paths case-insensitively on `win32`.
- Reject Windows NTFS alternate data streams (`:`) and trailing dots/spaces in path segments (`assertSafeWin32Path`).
- Preserve CRLF line endings in file edits/overwrites.
- Account for `win32` process tree termination (`taskkill /PID ... /T /F`) and `.cmd`/`.bat` binary resolution (`resolveWin32PresetSpawn`).
