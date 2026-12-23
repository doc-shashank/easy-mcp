# Easy MCP — Tools Reference (35 Tools Across 11 Categories)

`tools/list` is **profile-aware** and **policy-aware**: it dynamically exposes tools permitted by the active Tool Call Profile, hides write tools in Read-Only mode, hides arbitrary shell tools when Shell is off, and keeps `background_job` visible whenever detachable tools (`run_preset`, ecosystem tools, or CLI `execute`) are active.

> Adding or modifying a tool? See the [Tool Authoring Guide](TOOL_AUTHORING.md).

| Category | Tools |
|---|---|
| **File Read (6)** | `read_files` *(single `path` with optional `start_line`/`end_line`/`symbol`, batch `paths`, or `ranges` slices)*, `file_outline` *(single `path` + optional `query` filter)*, `list_directory` *(folders or single-file metadata)*, `search_files` *(`context_lines` up to 15)*, `find_files`, `project_summary` *(optional `path`, inline scripts)* |
| **File Write (4)** | `write_files` *(atomic single/multi-file create or overwrite, auto-creates parent dirs)*, `edit_files` *(atomic single/multi-file search/replace edits with optional top-level `path`)*, `delete_file`, `move_file` |
| **Git (1)** | `git` (`action`: `status`, `diff` with optional `base`/`ref`, `log` with optional `grep`/`search`, `show`, `blame`, `branches`) |
| **Web (1)** | `fetch_url` |
| **Shell (3)** | `execute_command`, `background_job` (`action`: `start`, `status`, `stop`, `list`), `run_preset` *(workspace/global allowlisted commands with optional `@alias`/subdir `cwd`, description, and human-opted `readOnly` support)* |
| **C# / .NET (4)** | `dotnet_build`, `dotnet_test`, `dotnet_format`, `dotnet_project` *(active in `C# / .NET` profile)* |
| **Rust / Cargo (4)** | `cargo_check`, `cargo_build`, `cargo_test`, `cargo_lint` *(active in `Rust / Cargo` profile)* |
| **Node.js / TS (3)** | `node_script`, `node_test`, `node_typecheck` *(active in `Node.js / TS` profile)* |
| **Python (3)** | `python_test`, `python_lint`, `python_typecheck` *(active in `Python` profile)* |
| **CLI (2)** | `available_paths`, `execute` *(active in `CLI Sandbox` profile)* |
| **Workflow (4)** | `batch_search` *(1–15 parallel `search_files`/`find_files` calls)*, `batch_read` *(1–15 read-only calls with optional `run_if` and `from_step` path piping)*, `batch` *(1–15 mixed/mutating calls with `run_if` conditionals and `from_step` path piping)*, `set_project` *(switch active project folder; only when jail is off)* |

## MCP Annotations (`v2.7.0`)

- **Read-only tools** (including `batch_search`, `batch_read`): `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true }`
- **Reversible writes & structured check/test/lint tools** (`edit_files`, `write_files`, `background_job`, `dotnet_*`, `cargo_*`, `node_*`, `python_*`): `destructiveHint: false`
- **High-risk / destructive tools** (`delete_file`, `move_file`, `execute_command`, `run_preset`, `execute`, `batch`): `destructiveHint: true`

## Key Capabilities

- **2-pass atomic `edit_files`:** Exact and CRLF-normalized matching with UTF-8 BOM preservation, optional top-level `path` default, multi-file rollback, and unified 1-click Undo snapshots.
- **Context-safe reading:** Compact `N|line` output with 350-line / 25 KB default single-file cap (`read_files`), 1,000-line / 60 KB ranged cap, 60 KB water-filling batch budget (`paths`/`ranges`), and `file_outline` with `query` filtering (15 KB).
- **Mandatory auto-detach:** All command-running tools clamp `detach_after_ms` to `100–25000` ms (default `20000` ms; cannot be disabled) and detach into `background_job`. `background_job(action: "status")` defaults `wait_ms` to `10000` ms while a job is still running (`wait_ms: 0` for instant non-blocking checks).
- **Graceful duplicate coalescing:** Identical in-flight commands coalesce to the active `jobId`; identical commands repeated within 8s return the cached result (`[Deduplicated]`, bypassable with `force: true`).
- **MCP `notifications/progress`:** Immediately acknowledges `tools/call` receipt over SSE when `params._meta.progressToken` is provided, with 10s progress heartbeats.
- **MCP Prompts & Resources:** Built-in prompts (`review-diff`, `project-tour`, `run-and-fix`, `find-bugs`) and read-only resources (`easymcp://workspace/summary`, `easymcp://workspace/file/{path}`).
