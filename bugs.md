Here is a detailed breakdown covering **(1) bugs found in the codebase**, **(2) tooling consolidation and improvements**, and **(3) an architecture for workflow Profiles (including C# / .NET)**.

---

## 1. Bugs Found in the Codebase

*(Quick note on the digest itself: `const repoUrl = 'https:` in `easy-mcp.js` is a **Repomix comment-stripping artifact**—Repomix stripped `//github.com/...` inside the string literal. The real source passes `node --check` via `test/tools-async.test.js`.)*

### Security Bugs

1. **Secret Guard bypass in `git_show` via any commit ref containing `:` (`server/tools.js`)**
   - `extractRevPathSpec(rev)` naively splits on `s.indexOf(':')`. Any valid git commit ref containing a colon—such as a reflog date spec (`HEAD@{2026-01-01 00:00:00}`) or a commit-message search (`HEAD^{/fix:}`)—sets `hasExplicitPath = true` with a non-sensitive `rawPath`.
   - Because `objType` is `'commit'` (not `'blob'` or `'tree'`), the blob/tree checks are skipped, and the commit-scanning block `if (!hasExplicitPath && ...)` is **also skipped**, leaving `sensitivePaths = []`.
   - Worse, the fallback diff redactor is gated on `if (isProtectSecrets() && sensitivePaths.length > 0)`, so `git_show` returns the full unredacted `.env` / private key patch.
   - **Fix:** Populate `sensitivePaths` whenever `objType === 'commit' || objType === 'tag'` regardless of `hasExplicitPath`, and run `redactSensitiveDiffOutput(out, sensitivePaths)` unconditionally whenever `isProtectSecrets()` is enabled.

2. **Non-recursive `.git` guard on directory moves (`server/security.js`)**
   - Unlike `assertDirHasNoSensitiveFiles` (which walks recursively up to depth 12), `assertDirHasNoGitInternal` only scans direct children of `dirAbs` and silently ignores `readdir` errors (`catch { return; }`).
   - Moving a parent folder containing a nested repo or submodule (e.g., `vendor/subrepo/.git` or `sub/.gitmodules`) bypasses the `.git` write protection while Shell is off or the OAuth token lacks `mcp:shell`.
   - **Fix:** Make `assertDirHasNoGitInternal` walk recursively (like `assertDirHasNoSensitiveFiles`) and fail closed on unexpected directory read errors.

3. **`DELETE /mcp` leaks SSE sessions and keeps revoked SSE session tokens valid (`server/index.js`)**
   - On `DELETE /mcp`, if `Mcp-Session-Id` refers to an SSE session, the handler calls `sseSessionMeta.delete(sessionId)` but **never deletes `sseSessions.get(sessionId)` or `sseSessionTokens.get(sessionId)`**, nor ends the SSE stream.
   - Because `authorized()` checks `sseSessionTokens`, the ephemeral session token continues authorizing requests after explicit session termination.
   - **Fix:** Delete from `sseSessions` and `sseSessionTokens` and call `res.end()` on the stored SSE response.

4. **Unbounded `GET /oauth/authorize` allows approval-popup flooding / DoS (`server/oauth.js`)**
   - While `/oauth/register`, `POST /oauth/authorize`, and `/oauth/token` are rate-limited, `GET /oauth/authorize` has **no rate limiter**.
   - Any holder of a `client_id` can flood `GET /oauth/authorize`, evicting legitimate entries from `pendingOAuthRequests` (capped at 100) and spamming verification popups on the user's dashboard.
   - **Fix:** Apply a per-client/global sliding-window rate limiter to `GET /oauth/authorize`.

5. **PID reuse hazard in `killOldInstances()` (`easy-mcp.js`)**
   - `killOldInstances()` reads `~/.easy-mcp/server.pid` and unconditionally kills `rec.serverPid` and `rec.tunnelPid` (with `taskkill /F` on Windows or `SIGTERM`/`SIGKILL` on Unix).
   - If Easy MCP crashed or the machine rebooted with a stale `server.pid`, Easy MCP can forcefully terminate an unrelated OS process that later reused that PID.
   - **Fix:** Verify the target process image/command line (or probe `http://127.0.0.1:<port>/` / check process start time) before sending kill signals.

---

### Correctness & Protocol Bugs

6. **Broken `**` globbing in `.gitignore` matcher (`server/tools.js`)**
   - In `loadGitignoreMatcherAsync`:
     ```js
     .replace(/\*\*/g, '.*')
     .replace(/\*/g, '[^/]*')
     ```
   - The second `.replace()` mutates the `*` produced by the first `.replace()`, turning `.*` into `.[^/]*`. Any `.gitignore` pattern using `**` without a trailing slash (like `dist/**` or `a**b`) fails to match across directory boundaries.
   - **Fix:** Use a placeholder token (e.g., `\x00`) for `**` before replacing single `*`, then restore `\x00` to `.*`.

7. **CRLF line-ending corruption in `edit_file` Pass 1 (`server/tools.js`)**
   - In `applySingleEdit`, Pass 2 (EOL-normalized) and Pass 3 (trailing-whitespace-trimmed) preserve CRLF (`if (hadCrlf) updated = updated.replace(/\n/g, '\r\n')`).
   - Pass 1 (exact match) does **not**. On Windows, if `old_text` is a single line (so it matches exactly in Pass 1) and `new_text` contains `\n` (which models almost always emit), `edit_file` writes mixed LF/CRLF endings into the file.

8. **`read_files` produces inverted ranges or spurious errors when `start_line > total` (`server/tools.js`)**
   - Unlike `read_file`, `read_files` does not guard `start > total`.
   - If a file has 50 lines and the caller passes `{ path: 'a.js', start_line: 100, end_line: 120 }`, `end` clamps to `50`, the loop runs 0 times, and the header prints `===== a.js (lines 100-99 of 50) =====`.
   - If `end_line` is omitted (`start_line: 100`), `rawEnd` defaults to `50` and throws `end_line must be >= start_line` even though no `end_line` was passed.

9. **`write_files` is non-atomic and drops its Undo snapshot on partial failure (`server/tools.js`)**
   - `TOOL_SUMMARIES` describes `write_files` as atomic, and it pre-validates paths, but it writes files sequentially. If file #2 fails (e.g., `EISDIR` or `EACCES`), file #1 is already mutated on disk and `ctx.recordSnapshot` is never called, leaving no way to undo the partial write.
   - **Fix:** Pre-stat targets (rejecting directories), snapshot all existing targets up front, and roll back already-written files in a `catch` block if a later write fails.

10. **`POST /messages` (Legacy SSE) executes tools for invalid/missing sessions (`server/index.js`)**
    - When `sessionId` is missing or not in `sseSessions`, `POST /messages` still invokes `handleRpc(...)` (mutating files or running commands), discards the response, and returns `202`.
    - **Fix:** Validate `sessionId` and `sseSessions.has(sessionId)` before calling `handleRpc`; return `404` otherwise.

11. **`softRestart()` doesn't clear `inFlightCalls` while resetting `callSeq = 0` (`server/index.js`)**
    - If a slow tool call is running when Quick Restart is triggered, `callSeq` resets to `0` while the old call remains in `inFlightCalls`. Subsequent calls collide on `id = 1`, corrupting `inFlightCalls` and snapshot tracking.
    - **Fix:** Clear `inFlightCalls` on soft restart (or never reset `callSeq` to `0`—keep it monotonically increasing).

12. **`--port 0` breaks OAuth URLs and `scheduleFullRestart()` (`server/index.js`)**
    - `createOAuthManager` receives the CLI `PORT` (`0`) instead of `server.address().port`, causing `http://127.0.0.1:0/` in the OAuth authorization page.
    - `scheduleFullRestart()` forwards `--port 0` to `easy-mcp.js`, which explicitly rejects `PORT < 1` and exits.

13. **Cross-process temp-file collision & silent persistence failures in `saveConfig` (`server/index.js` & `easy-mcp.js`)**
    - Both `server/index.js` (`saveConfig`) and `easy-mcp.js` (`checkForUpdate`) write to the exact same `config.json.tmp` path without a PID suffix, risking race conditions / `EBUSY` on Windows.
    - `saveConfig` swallows write errors (`catch {}`), so endpoints like `/api/presets/save` return `200 OK` even if saving to disk failed.

---

### Reliability & UI Bugs

14. **ReDoS vulnerability in `search_files` (`server/tools.js`)**
    - `new RegExp(query)` runs directly on the main Node.js thread across up to 5,000 files (up to 2 MB each). A backtracking regex like `(a+)+$` stalls the entire server, dashboard, and all SSE streams.

15. **`fetch_url` has no total timeout, measures chars instead of bytes, and lacks dual-stack fallback (`server/tools.js`)**
    - `https.get(..., { timeout: 20000 })` is an idle socket timeout, not a total timeout; a trickle response can hang indefinitely.
    - `pinned = addrs[0]` breaks on IPv4-only networks if DNS returns an IPv6 `AAAA` record first.

16. **413 oversized request body drains instead of aborting (`server/index.js`)**
    - In `readBody`, exceeding `maxBytes` rejects with `413` and calls `req.resume()` without closing the connection (`Connection: close` / `req.destroy()`), allowing a client to keep streaming unbounded data.

17. **`runCommand` / `runPresetArgv` timeout may hang (`server/tools.js`)**
    - On timeout, `killJob` is invoked, but the Promise only resolves on child `close`. If killing fails or a grandchild holds stdio pipes open, the tool call hangs forever.

18. **Dashboard UI bugs (`dashboard/app.js` & `dashboard/style.css`)**
    - `textareaRowMarkup` hardcodes `rows="7"` and `.detail-textarea` pins `height: 150px; min-height: 150px; max-height: 150px;`, ignoring `{ rows: 2 }` passed for short commands and active project paths.
    - Switching the active project while the **Presets** drawer is open does not refresh `presetSuggestions` or reset `presetEditingOrig`, leaving stale suggestions/edit state from the previous project.
    - `edit_file` silently ignores `start_line`/`end_line` if `old_text` or `insert_after_line` is also provided, rather than returning a validation error.

---

## 2. Consolidating & Improving Existing Tooling

Easy MCP currently registers **28 tools**. Every exposed tool adds ~100–250 tokens of schema overhead per turn and increases tool-selection confusion. Note also that `toolList()` currently exposes all 5 shell/job tools even when `DISABLE_SHELL` is `true`, and all write tools even when `READ_ONLY` is `true`.

### A. Concrete Tool Consolidations (28 -> ~16 tools, keeping flat Gemini-compatible schemas)

| Current Tools | Proposed Consolidation | Why |
|---|---|---|
| `start_job`, `job_status`, `stop_job`, `list_jobs` (4 tools) | **`background_job`** (`action: "start" \| "status" \| "stop" \| "list"`, `command?`, `id?`) | Cuts 3 tools immediately. Hide completely when `DISABLE_SHELL` is ON and `jobs.size === 0`. |
| `git_status`, `git_diff`, `git_log`, `git_show`, `git_branches` (5 tools) | **`git`** (`action: "status" \| "diff" \| "log" \| "show" \| "branches"`, optional `path`, `staged`, `stat_only`, `ref`, `patch`, `limit`) | Cuts 4 tools with zero loss of capability while staying 100% flat JSON Schema. |
| `get_current_project` + `project_summary` (2 tools) | Fold into **`project_summary`** (or include active workspace in `initialize` `instructions`) | `project_summary` already returns `Project: <root>` on line 1. |
| `write_file` + `write_files` (2 tools) | Keep `write_file` OR unify into **`write_file`** + optional batch mode | If keeping flat schemas strictly for Gemini, keeping `read_file`/`read_files` separate is fine, or keep `write_file` as primary and disable `write_files` unless needed. |
| Policy-aware `toolList()` | Hide `write` tools when `READ_ONLY` is ON; hide `start_job`/`background_job` when `DISABLE_SHELL` is ON (optionally keep `execute_command` or replace with an `initialize` instruction telling the model shell is off) | Saves ~1,500–2,000 tokens per prompt in read-only / default safe mode. |

### B. High-Leverage Tooling Improvements

1. **Fast `search_files` backend (`rg` / `git grep` with JS fallback)**
   - Detect `rg` (ripgrep) or `git grep` on PATH (excluding CWD/project dir, just like `findSystemCloudflared`) and invoke with `shell: false`.
   - Benefits: 10–50× faster on large repositories, accurate nested `.gitignore` handling, and **completely avoids Node.js ReDoS** (ripgrep uses linear-time finite automata). Always post-filter paths through Secret Guard.
2. **Richer `file_outline` language support**
   - Currently only JS/TS, Python, Go, Rust, Markdown, and JSON have dedicated extractors. Adding **C# (`.cs`), `.csproj`/`.sln`, Java, C/C++, SQL, and YAML** makes `file_outline` dramatically more useful across enterprise stacks.
3. **Smarter `SKIP_DIRS` and manifest detection**
   - Add `bin`, `obj`, `.vs`, `packages`, `TestResults`, `.gradle`, `.idea`, `.pytest_cache`, `.mypy_cache` to `SKIP_DIRS` (or profile-scoped skip dirs).
   - Expand `detectProjectManifestsAsync` and `detectPresetSuggestionsAsync` to understand `.sln`, `.csproj`, `pom.xml`, `build.gradle`, and `CMakeLists.txt`.
4. **Line-ending & formatting fidelity**
   - Fix `edit_file` Pass 1 CRLF preservation and optionally return a small 3-line surrounding context snippet after `edit_file` so the model doesn't waste a follow-up `read_file` call just to confirm the edit.
5. **MCP `instructions` field in `initialize`**
   - MCP `2025-03-26`+ supports an `instructions` string in the `initialize` response. Populating it dynamically with the active profile, available `run_preset` names, and active policy (e.g., "Shell is OFF; use `run_preset` for `build`/`test`") reduces wasted exploratory tool calls on turn 1.

---

## 3. Designing & Implementing "Profiles" (e.g., C# / .NET Codebase)

A **Profile** should be a named, reusable workflow bundle that shapes **navigation noise filtering, Secret Guard additions, `file_outline` / `project_summary` behavior, allowlisted `run_preset` commands, tool visibility, and MCP `instructions`**—without compromising Easy MCP's security model.

### Security Rule #1: Profiles Live Outside the Workspace
Just like `run_preset`, profiles **must only be stored in `~/.easy-mcp/config.json`** (and built-in defaults in `server/profiles.js`), **never** auto-executed from a file inside the project repo. Otherwise, a malicious cloned repository could disable Secret Guard or inject commands.

### A. Data Model (`server/profiles.js` + `~/.easy-mcp/config.json`)

```js
// Example built-in profile definition in server/profiles.js
const BUILTIN_PROFILES = {
  default: {
    id: 'default',
    name: 'General / Default',
    builtIn: true,
    detect: {},
    extraSkipDirs: [],
    extraNoisyFiles: [],
    extraSecretPatterns: [],
    disabledTools: [],
    presets: {},
    mcpInstructions: ''
  },
  'csharp-dotnet': {
    id: 'csharp-dotnet',
    name: 'C# / .NET',
    description: 'Optimized for .NET solutions (.sln/.csproj), dotnet CLI presets, and C# navigation.',
    builtIn: true,
    detect: {
      extensions: ['.sln', '.csproj', '.fsproj'],
      files: ['global.json', 'Directory.Build.props']
    },
    extraSkipDirs: ['bin', 'obj', '.vs', 'packages', 'TestResults', 'BenchmarkDotNet.Artifacts'],
    extraNoisyFiles: [
      '*.Designer.cs', '*.g.cs', '*.g.i.cs', '*.AssemblyInfo.cs',
      'project.assets.json', 'project.nuget.cache'
    ],
    // Additive only: never weakens built-in Secret Guard
    extraSecretPatterns: [
      'appsettings.*.json', // while allowlisting appsettings.json / appsettings.Example.json
      'secrets.json',
      '*.snk'
    ],
    extraSecretAllowlist: [
      'appsettings.json', 'appsettings.example.json', 'appsettings.sample.json'
    ],
    disabledTools: [],
    presets: {
      build: ['dotnet', 'build', '--nologo', '-v', 'minimal'],
      test: ['dotnet', 'test', '--nologo', '--verbosity', 'normal'],
      restore: ['dotnet', 'restore'],
      'format-check': ['dotnet', 'format', '--verify-no-changes']
    },
    outlineParser: 'csharp',
    mcpInstructions:
      'Active profile: C# / .NET. Use `run_preset` (`build`, `test`, `format-check`) instead of requesting arbitrary shell. ' +
      'Prefer `file_outline` on large `.cs` files before reading slices. Generated `bin/`, `obj/`, and `*.g.cs` files are automatically skipped.'
  },
  'code-review': {
    id: 'code-review',
    name: 'Code Review (Read-Only)',
    description: 'Safe read-only mode focused on diffs, history, search, and code outlines.',
    builtIn: true,
    policyOverride: { readOnly: true, disableShell: true },
    disabledTools: ['fetch_url'],
    presets: {},
    mcpInstructions: 'Active profile: Code Review (read-only). Focus on git diff/log, file_outline, and targeted read_file slices.'
  }
  // + 'node-ts', 'python', 'rust', 'go'
};
```

In `~/.easy-mcp/config.json`, persist:
```json
{
  "activeProfile": "default",
  "projectProfiles": {
    "c:\\code\\my-dotnet-app": "csharp-dotnet"
  },
  "customProfiles": {
    "unity-csharp": { "...": "user-defined profile" }
  }
}
```
Precedence: **`projectProfiles[projectKey]` → `activeProfile` → `'default'`**.

### B. C#-Specific Capabilities Enabled by the Profile

1. **C# `file_outline` parser (`server/tools.js`)**
   - Add a dedicated `.cs` branch in `extractFileOutline`:
     - `namespace Foo.Bar` (both block and file-scoped `namespace Foo.Bar;`)
     - Type declarations: `(public|internal|private|protected)? (static|abstract|sealed|partial|readonly|ref)? (class|record class|record struct|record|struct|interface|enum|delegate)`
     - Attributes on endpoints/tests: `[HttpGet(...)]`, `[Fact]`, `[Theory]`
     - Methods & constructors (including `async Task<T> MethodName(...)` and expression-bodied `=>`)
     - Properties (`public string Name { get; set; }`)
   - Add a `.csproj` / `.sln` outline branch: extracts `<TargetFramework>`, `<ProjectReference>`, `<PackageReference>`, and solution projects (`Project(...) = "Name", "Path"`).

2. **.NET awareness in `project_summary` & `detectPresetSuggestionsAsync`**
   - When `.sln` or `.csproj` files exist in the root (or 1 level down):
     - Report solution name, target frameworks (`net8.0`, `net9.0`), project list, and key NuGet packages (e.g., `xunit`, `NUnit`, `Microsoft.EntityFrameworkCore`, `Swashbuckle`).
     - Suggest `dotnet build`, `dotnet test`, and `dotnet format --verify-no-changes` in the Presets drawer.

3. **Additive Secret Guard rules for .NET (`server/security.js`)**
   - `createPathGuard` accepts `getProfileSecretRules()`.
   - When `csharp-dotnet` is active, files like `appsettings.Development.json`, `appsettings.Production.json`, `secrets.json`, and strong-name keys (`*.snk`) are automatically blocked by Secret Guard while `appsettings.json` and `appsettings.example.json` remain readable.

4. **Preset layering (`server/index.js`)**
   - Layer presets cleanly: `{ ...profile.presets, ...globalPresets, ...projectPresets }`.
   - Switching to the `csharp-dotnet` profile immediately gives the AI `run_preset` (`build`, `test`, `restore`, `format-check`) **even while arbitrary Shell stays OFF**, and user-defined project presets can still override any built-in preset (e.g., passing `-c Release` or `--filter Category=Unit`).

### C. Wiring Across Server & Dashboard (Minimal Footprint)

1. **New module `server/profiles.js`**
   - Pure registry + validator (`validateProfile`, `resolveActiveProfile`, `detectRecommendedProfileAsync`).
2. **`server/index.js`**
   - Load active profile via `resolveActiveProfile(projectRoot, loadConfig())`.
   - Include `instructions: activeProfile.mcpInstructions` in `handleRpc`'s `initialize` result when non-empty.
   - Add local-only admin API routes (protected by `isLocalAdminRequest` + `X-Easy-Mcp-Admin`):
     - `GET /api/profiles` (built-ins, custom profiles, active profile, auto-detected recommendation for current project)
     - `POST /api/profiles/select` (`{ id, scope: 'project' | 'global', applyPolicy?: boolean }`)
     - `POST /api/profiles/save` / `POST /api/profiles/delete` (for custom profiles)
   - Trigger `broadcastToolsListChanged()` whenever the profile changes or the project switches to one with a different bound profile.
   - Note on policy relaxation: if a profile specifies `policyOverride`, applying **stricter** settings (`readOnly: true`, `disableShell: true`) can happen automatically, while **relaxing** settings (`disableShell: false`, `protectSecrets: false`) should require explicit confirmation in the dashboard.
3. **Dashboard UI (`dashboard/index.html`, `dashboard/app.js`)**
   - Add a **Profile pill/selector** in the *Active Project Workspace* card header (e.g., `Profile: C# / .NET`), plus a subtle non-intrusive banner when auto-detection finds a match: *"Detected `.sln`/`.csproj` — Apply C# / .NET profile?"* with a 1-click **Apply** button.
   - Add a **Profiles Drawer** (matching the existing `presetsDrawer` and `toolDrawer` pattern) so users can inspect what a profile changes (skip dirs, extra secrets, presets, disabled tools, instructions) and clone/customize their own profiles (e.g., "Unity C#", "ASP.NET Core + Docker").

If you'd like, we can start by fixing the highest-priority bugs (starting with the `git_show` Secret Guard bypass, `.gitignore` `**` regex bug, `DELETE /mcp` SSE leak, and `assertDirHasNoGitInternal` recursion) or drafting `server/profiles.js` and the C# `file_outline` parser directly.