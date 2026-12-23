# Easy MCP Release Notes

## Easy MCP v3.0.0 (Final Feature Release)

**This is the last feature release of Easy MCP.** From now on, Easy MCP will only receive bug fixes. All new features will be developed in **[Ricogate MCP](https://github.com/doc-shashank/ricogate-mcp)**.

- **Upgrading from v2.7.1:** Your saved folders move into the new **Default Workspace** automatically the first time you start v3.0.0. Your old MCP link keeps working.

## New Features

### Multiple Workspaces

- Run several separate workspaces from one Easy MCP server, each with its own link, folders, settings, and access tokens.
- Add more than one folder to a workspace. Extra folders get a short name (like `@docs`) and can be locked as read-only.
- Create a workspace with no folder yet. The AI will ask you to add one when it needs it.
- Each workspace has its own sign-in approvals, so access to one workspace never grants access to another.

### Tunnels and Links

- Run Cloudflare and Tailscale tunnels at the same time, and choose per workspace which one (or neither) it is shared through.
- Manage both tunnels from one place on the home page, with clear error messages and one-click retry.
- If Tailscale isn't installed, Easy MCP tells you and shows a download link.

### Redesigned Dashboard

- A new home page that lists your workspaces and holds the global settings: tunnels, security, server controls, and the console.
- Inside a workspace, separate tabs for **MCP**, **Tool Calls**, **Security**, and **Profiles**.
- Quick workspace switcher and inline workspace renaming from the top bar.
- A much better diff viewer: line numbers, highlighted word changes, side-by-side view, and expandable context.
- Live step-by-step progress for batch tool calls, with filters and per-step undo.
- Release notes can be viewed right from the dashboard.
- Themed confirmation dialogs, smoother animations, better light mode, and keyboard-friendly controls.

### Server Controls

- **Headless mode** (`--headless`) runs Easy MCP in the background and shuts it down automatically when you close the last dashboard tab.
- New `status` and `stop` commands to check on or stop a running server.
- **Full Restart** now restarts in the same terminal window instead of opening a new one.
- After **Shut Down**, the dashboard offers a one-click **Start Server** button to bring it back.

### Profiles and Presets

- Built-in profiles are now protected. Click **Modify** to make your own editable copy.
- No limit on the number of custom profiles.
- A redesigned Profiles editor with search, category filters, and unsaved-change warnings.
- Presets can be saved per workspace, given descriptions, run from a sub-folder, and marked safe to run in Read-Only mode.

### Smarter AI Tools

- Fewer, more capable tools (34 instead of 41), so the AI uses less of its context on tool descriptions.
- The AI can read many files or parts of files in one call, jump straight to a function or class by name, and get a quick outline of a file.
- Better search: more surrounding context, exclude filters, and paging through large result sets.
- Git tools can now compare branches, show who changed each line (blame), and search commit history.
- Web pages fetched by the AI keep their headings, code blocks, and links.
- Long-running commands can be checked on and waited for without starting over, and commands can run inside a chosen sub-folder.
- Safe check-only actions (like type checks and lint checks) now work in Read-Only mode.
- MCP sessions stay connected for up to 8 hours of inactivity.

## Breaking Changes

- **Tool names changed.** If your prompts, notes, or AI client rules mention tools by name, update them:
  - `read_file` is now `read_files`
  - `write_file` is now `write_files`
  - `edit_file` is now `edit_files`
  - `batch_search` is now part of `batch_read`
  - `get_file_info` was removed. Use `list_directory` on the file instead.
  - `create_directory` was removed. Folders are created automatically when writing or moving files.
- **Batch tools are simpler.** Steps can no longer be made conditional on earlier steps or pass results to each other.
- **Editing is stricter.** Edits must match the existing text exactly (line-ending differences are still handled). If an edit can't be applied, none of the changes in that call are made.
- **Moving a file onto an existing file now fails** instead of overwriting it.
- **The default workspace link is now `/w/ws_default/mcp`.** The old `/mcp` link still works.
- **Each workspace now has its own token.** The master token still works for the default workspace.
- **Some dashboard options were removed or moved:** custom master-token management, Workspace Reset, and the duplicate "Copy Master Token" button.

## Bug Fixes

- Secret files (like `.env` and private keys) are now hidden from every file-listing and search tool, and from git diffs of renamed files.
- Revoking access now immediately disconnects any client that was using it.
- Read-only folders stay read-only when they become a workspace's main folder.
- Fixed tunnels getting stuck on "starting…" and tunnels being reported as active after they crashed.
- Fixed commands that timed out sometimes being reported as successful.
- Fixed duplicate commands sometimes reusing results from before a file was changed.
- Fixed edits failing on files with mixed line endings, byte-order marks, or trailing newlines.
- Fixed undo problems when renaming a file by changing only its letter case on Windows.
- Fixed stopping a background job that had already finished.
- Fixed old workspace data showing up after switching workspaces or using the browser's Back button.
- Fixed the Profiles tab jumping back to "Built In" and other cases of the dashboard losing your place.
- Fixed flickering, double-click, and copy-button issues across the dashboard.
- Fixed text being cut in the middle of special characters (such as emoji) in long outputs.
- Fixed several memory and timer leaks in long-running sessions.
