# Easy MCP — Tools Reference (40 Tools Across 11 Categories)

`tools/list` is **profile-aware** and **policy-aware**: it dynamically exposes tools permitted by the active Tool Call Profile, hides write tools in Read-Only mode, hides arbitrary shell tools when Shell is off, and keeps `background_job` visible whenever detachable tools (`run_preset`, ecosystem tools, or CLI `execute`) are active.

| Category | Tools |
|---|---|
| **File Read (9)** | `read_file`, `read_files`, `read_image`, `file_outline`, `list_directory`, `search_files`, `find_files`, `get_file_info`, `project_summary` |
| **File Write (8)** | `write_file`, `write_files`, `edit_file`, `edit_files`, `delete_file`, `move_file`, `create_directory`, `set_project` *(only when jail is off)* |
| **Git (1)** | `git` (`action`: `status`, `diff`, `log`, `show`, `branches`) |
| **Web (1)** | `fetch_url` |
| **Shell (3)** | `execute_command`, `background_job` (`action`: `start`, `status`, `stop`, `list`), `run_preset` *(workspace/global allowlisted commands with optional `@alias`/subdir `cwd`, description, and human-opted `readOnly` support)* |
| **C# / .NET (4)** | `dotnet_build`, `dotnet_test`, `dotnet_format`, `dotnet_project` *(active in `C# / .NET` profile)* |
| **Rust / Cargo (4)** | `cargo_check`, `cargo_build`, `cargo_test`, `cargo_lint` *(active in `Rust / Cargo` profile)* |
| **Node.js / TS (3)** | `node_script`, `node_test`, `node_typecheck` *(active in `Node.js / TS` profile)* |
| **Python (3)** | `python_test`, `python_lint`, `python_typecheck` *(active in `Python` profile)* |
| **CLI (2)** | `available_paths`, `execute` *(active in `CLI Sandbox` profile)* |
| **Workflow (3)** | `batch_search` *(1–15 parallel `search_files`/`find_files` calls)*, `batch_read` *(1–15 read-only calls)*, `batch` *(1–15 mixed/mutating calls)* |

## MCP Annotations (`v2.7.0`)

- **Read-only tools** (including `batch_search`, `batch_read`): `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true }`
- **Reversible writes & structured check/test/lint tools** (`edit_file`, `edit_files`, `write_file`, `write_files`, `create_directory`, `background_job`, `dotnet_*`, `cargo_*`, `node_*`, `python_*`): `destructiveHint: false`
- **High-risk / destructive tools** (`delete_file`, `move_file`, `execute_command`, `run_preset`, `execute`, `batch`): `destructiveHint: true`

## Key Capabilities

- **Visual image reading (`read_image`):** Reads PNG, JPEG, WebP, GIF, and BMP files (up to 10 MB) via `path`, or stitches 2–4 images into a single labeled contact-sheet grid via `paths`. Returns standard MCP `ImageContent` (`type: "image"`) by default; pass `as_text_base64: true` (defaults: `max_width: 420` single / `640` grid, `quality: 50`, optional normalized `crop: [x, y, w, h]`) for text-only MCP bridges so the agent receives a fast, cached WebP base64 payload (`BASE64_START..BASE64_END`) with `encodeMs` timing.
- **4-pass `edit_file` & atomic `edit_files`:** Exact, CRLF-normalized, trailing-whitespace, and uniform leading-indentation-delta matching (preserving file indentation), plus line-range mode with automatic line-offset shifting and unified 1-click Undo snapshots.
- **Context-safe reading:** Compact `N|line` output with 350-line / 25 KB default cap (`read_file`) and 60 KB total budget (`read_files`).
- **Mandatory auto-detach:** All command-running tools clamp `detach_after_ms` to `100–25000` ms (default `10000` ms; cannot be disabled) and detach into `background_job`.
- **Graceful duplicate coalescing:** Identical in-flight commands coalesce to the active `jobId`; identical commands repeated within 8s return the cached result (`[Deduplicated]`, bypassable with `force: true`).
- **MCP `notifications/progress`:** Immediately acknowledges `tools/call` receipt over SSE when `params._meta.progressToken` is provided, with 10s progress heartbeats.
- **MCP Prompts & Resources:** Built-in prompts (`review-diff`, `project-tour`, `run-and-fix`, `find-bugs`) and read-only resources (`easymcp://workspace/summary`, `easymcp://workspace/file/{path}`).
