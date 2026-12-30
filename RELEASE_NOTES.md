## Easy MCP v3.0.1

A release for protocol, security, tool reliability, performance, and dashboard polish fixes.

### Protocol, OAuth & Network Fixes

- Negotiated MCP `protocolVersion` now cleanly caps future versions to `2025-11-25` and includes `serverInfo.title` on protocol versions `2025-06-18` and newer.
- Modern Streamable HTTP `GET /mcp` streams no longer emit legacy SSE `event: endpoint` or `event: ping` frames, using lightweight comment heartbeats instead.
- Streamable HTTP responses now include `Mcp-Session-Id` on `202 Accepted` notifications and properly honor SSE-only `Accept` headers.
- Added `/mcp` and `/sse` suffixed `.well-known` OAuth discovery routes for both root and workspace endpoints.
- Fixed HTTP Basic Auth credential decoding at `/oauth/token` per RFC 6749 §2.3.1 (`application/x-www-form-urlencoded`).
- Updated CORS headers to allow `MCP-Protocol-Version` and expose `WWW-Authenticate` and `MCP-Protocol-Version`.
- Normalized default `:443` and `:80` host ports in network host checks and tunnel provider matching (including `X-Forwarded-Host` and Tailscale Funnel detection).
- Unauthenticated `DELETE /mcp` teardown probes now return quietly without penalizing the bearer rate limiter or spamming transport error logs.
- Added `img-src data:` to the `/oauth/authorize` Content-Security-Policy header.

### Security, CLI & Platform Fixes

- Canonicalized Windows paths with `fs.realpathSync.native` to avoid `8.3` short-name and drive-case mismatches.
- Unconditionally rejected Windows drive-letter prefixes inside `@alias` roots across all platforms.
- Removed premature `.unref()` on the folder-picker timeout timer so headless runs wait reliably.
- Added `--help`/`-h` and `--version`/`-v` CLI flags and ignored single-dash flags when locating the positional workspace path.
- Hardened cross-platform test fixtures for POSIX/Windows parity.

### Tools, Runner & Search Improvements

- Added a 1-second post-exit stdio fallback timer so finished commands and background jobs never hang waiting on orphaned grandchild handles.
- Normalized `shell: "auto"` during command coalescing to match the resolved platform shell (`cmd`/`sh`).
- Made `background_job(status)` non-blocking by default (`wait_ms: 0`), with per-waiter timeout clamping and shorthand numeric/string job ID support (`"4"`, `4`, `"job#4"`).
- Protected `write_files` against accidental overwrites unless `overwrite: true` is explicitly passed.
- Added a 10-second SHA-256 hash-verified idempotent retry ledger to `edit_files`.
- Allowed combining `paths` with `start_line`/`end_line` or `symbol` in `read_files`, while keeping open-ended `start_line` reads safely capped.
- Raised the `search_files` regex query cap to 250 characters, added fast lexical pre-filtering to `find_files`, cached system binary lookups with a 10-minute TTL, and added deadline and directory-level pruning support to `walkFiles`.

### Dashboard Polish

- Anchored split-diff horizontal scrollbars inside each visible column.
- Cleared stale row transform/transition styles and preserved `scrollTop` during live call table updates.
- Formatted failed tool calls with clearer `Tried <Verb>...` summaries.
- Replaced native `<select>` popups in Profiles with themed in-app dropdown menus.
- Hid the OAuth drawer "Revoke All" button when no clients are approved and added provider SVG icons.
- Grouped the Profile Tool Access matrix into per-category sections with counts and quick toggle buttons.
- Replaced verbose tunnel text labels and raw warning emoji with crisp SVG icons on the Landing page and Workspace Switcher.

---

