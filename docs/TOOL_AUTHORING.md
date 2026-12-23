# Easy MCP — Tool Authoring Guide

Standard reference for **humans and LLM agents** adding or modifying tools in Easy MCP.

---

## 1. Where Tools Live

- **Core tools**: `server/tools/core/` (`file-read.js`, `file-write.js`, `file-edit.js`, `search.js`, `shell.js`, `git.js`, `web.js`, `cli.js`, `batch.js`)
- **Language profile tools**: `server/tools/profiles/` (`dotnet.js`, `cargo.js`, `node.js`, `python.js`)
- **Registry & policy gating**: `server/tools/index.js`

Each module exports `{ tools: [ /* tool spec objects */ ] }`.

---

## 2. Anatomy of a Tool Spec

Every tool spec **must** define all required fields below (enforced by `test/unit/tools-metadata.test.js`):

```js
{
  name: 'my_tool',                    // snake_case, unique across catalog
  friendlyName: 'My Tool',            // Human label shown in MCP title & dashboard
  summary: 'One-sentence summary.',   // Short summary for dashboard Tool Drawer
  category: 'File Read',              // Must be a valid TOOL_CATEGORIES entry
  description: 'Clear 1–2 sentence description for LLM agents (defaults, limits, when to use).',

  // Policy & classification flags (omit if false)
  // write: true,                     // Mutates workspace files (blocked in Read-Only, clears command dedup cache)
  // shell: true,                     // Arbitrary shell execution (blocked when Shell is OFF)
  // preset: true,                    // Preset runner
  // profileExec: true,               // Structured ecosystem command (dotnet/cargo/node/python)
  // profileKinds: ['node'],          // Restrict tool to specific Tool Call Profile kinds
  // keepProjectRoot: true,           // Opt out of automatic host-path redaction on success output
  // clearDedupOnRun: true,           // Clear command dedup cache after this tool runs (automatic for write: true)
  // batchTool: true,                 // Marks meta-batch tools disallowed inside nested batches
  //
  // Optional declarative policy hooks (prefer these over special-casing tool names in server/tools/index.js):
  // isReadOnlyCall(args, ctx)        // Return true if this specific invocation is safe under Read-Only mode
  // isPolicyHidden(policyCtx)        // Return true to hide from tools/list and mark policy-locked in dashboard
  // checkPreSchemaPolicy(policyCtx)  // Throw codedError before schema validation (e.g. jail-gated tools)
  // checkPolicy(args, policyCtx)     // Throw codedError / ScopeError after schema validation (per-action rules)
  // formatDescription(desc, ctx)     // Dynamically augment description for tools/list

  // MCP Annotations (required; drives client auto-approval UX)
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  },

  // JSON Schema for arguments (every property MUST have a non-empty `description`)
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1, description: 'Relative path inside the project.' }
    },
    required: ['path']
  },

  // Compact 1-line summary for the dashboard call feed
  formatSummary(args, meta, { fileNameOf, isDot }) {
    return `Checked ${fileNameOf(meta.path || args.path || '.')}`;
  },

  // Async handler (NEVER use fs.*Sync inside server/tools/**)
  async run(args, ctx, deps) {
    // 1. Validate & resolve paths through deps.pathGuard
    // 2. Check ctx?.signal?.aborted during long loops / child processes
    // 3. Return { text, meta } (or { text, meta, isError: true, error })
    return { text: '...', meta: { path: '...' } };
  }
}
```

### Design Rules for Schemas & Descriptions
- Keep descriptions concise (**~100–300 chars**): state what the tool does, its key defaults/caps, and when to prefer a sibling tool. Never leak internal `deps.*` names.
- Do **not** add internal batching (`paths: [...]`) to a tool unless it genuinely needs **all-or-nothing atomicity** (like `write_files` / `edit_files`) or **shared file caching / `from_step` piping** (like `read_files`). Otherwise, let `batch_read` / `batch` handle multi-call parallelism.
- Keep `readOnlyHint: true` tools strictly separated from mutating or destructive tools so MCP clients and OAuth scopes (`mcp:read`, `mcp:write`, `mcp:shell`) stay crisp.

---

## 3. Security & Runtime Invariants

1. **Zero dependencies & async-only I/O**: Use Node.js built-ins only and `fs.promises` exclusively (`test/unit/code-hygiene.test.js`).
2. **All paths go through `deps.pathGuard`**:
   - Reads: `deps.pathGuard.resolveInProject(rawPath)` + `deps.pathGuard.assertNotSensitive(abs)` + `deps.pathGuard.relOf(abs)`.
   - Writes: `deps.fs.resolveWritePath(rawPath, ctx?.allowShellScope)` (enforces per-root `readOnly`, Secret Guard, `.git` guards, and Windows NTFS checks).
3. **Child processes**: Spawn with `shell: false`, reject `-`-prefixed flag injection on path/filter args, use `buildSafeChildEnv()`, and respect `clampDetachAfterMs` (100–25,000 ms).
4. **Cancellation (`AbortSignal`)**: Pass `ctx?.signal` to spawned processes and check `ctx?.signal?.aborted` inside file-walking or multi-step loops.
5. **Centralized output guardrail**: `runSingleToolCore` in `server/tools/index.js` automatically runs `redactSecrets`, `redactProjectRoot` (unless `keepProjectRoot: true`), and trailing UTF-16 high-surrogate stripping on every tool's output. Still budget large outputs inside the tool using `safePrefix` / `safeSuffix` so responses stay context-friendly.
6. **Pagination**: Any tool that can cap output should expose a deterministic continuation parameter (`start_line` or `offset`) and include a `Pass offset=N to continue` / `Pass start_line=N to continue` hint when truncated.

---

## 4. Actionable Error Contract

Always throw structured errors using `codedError(code, message, extra)` from `server/security/` (never plain uncoded `Error`s for expected failure modes).

Follow the 3-part pattern: **Code + What failed + Best next action**:
- `VALIDATION_ERROR`: State which parameter failed and what range/type is expected.
- `FILE_TOO_LARGE`: Include size/limit and suggest `search_files` or line slicing.
- `BINARY_FILE`: Suggest `list_directory` to inspect size and timestamps.
- `SYMBOL_NOT_FOUND`: List available symbol candidates.
- `EDIT_NOT_FOUND`: Include closest matching region from `findClosestRegion`.
- `READ_ONLY` / `SHELL_DISABLED` / `PROFILE_BLOCKED`: Suggest allowed alternatives (`run_preset` read-only presets, ecosystem profile tools, or dashboard toggle).

---

## 5. Full Registration & Parity Checklist

When adding, renaming, or removing a tool, update **all** of the following:

- [ ] **Tool spec** in `server/tools/core/<mod>.js` or `server/tools/profiles/<mod>.js`
- [ ] **`ORDERED_TOOL_NAMES`** in `server/tools/index.js`
- [ ] **Dashboard icons**: `TOOL_ICONS` and `TOOL_ICON_CAT` in `dashboard/js/core/tool-metadata.js`
- [ ] **Result preview** (if the tool returns command/structured preview output for the Call Detail Drawer): `RESULT_PREVIEW_TOOLS` in `server/telemetry/call-history.js`
- [ ] **Declarative policy hooks** (only if the tool has per-action read-only/shell/visibility rules): define `isReadOnlyCall`, `isPolicyHidden`, `checkPreSchemaPolicy`, `checkPolicy`, or `formatDescription` directly on the tool spec (no edits needed in `server/tools/index.js`)
- [ ] **Documentation**: `docs/TOOLS.md` (and `README.md` if total tool count or categories changed)
- [ ] **Tests**: Add unit/integration tests using `createTestRegistry(t, opts)` (`test/helpers/workspace.js`) and run the full suite:
  ```bash
  node --test test/unit/*.test.js test/integration/*.test.js test/e2e/*.test.js
  ```
