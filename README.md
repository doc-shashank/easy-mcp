# Easy MCP

> [!IMPORTANT]
> **v3.0.0 is the last feature release of Easy MCP.** From now on, Easy MCP will only receive bug fixes. All new features will be developed in **[Ricogate MCP](https://github.com/doc-shashank/ricogate-mcp)**.

**Your web AI, working on your files. Nothing else.**

- Connects a folder on your computer to **Claude**, **ChatGPT**, or **Gemini** on the web using the Model Context Protocol (MCP).
- Uses each AI's official custom MCP connector. No browser automation, wrappers, or account logins.
- Zero external dependencies. Just Node.js 18 or newer.
- Includes a local dashboard at `http://127.0.0.1:9494/` that only you can open.

## Safe by Default

- **Folder Jail is on.** The AI can only see the folders you add.
- **Secret Guard is on.** Files like `.env`, private keys, and credentials stay hidden.
- **Shell is off.** The AI can't run arbitrary commands unless you turn it on.
- **Undo is built in.** Every file change can be reverted from the dashboard.

> **Warning:** Easy MCP has no built-in sandbox. If you turn Shell on, commands run directly on your computer. Use **Tool Call Profiles** or **Presets** instead whenever you can.

---

## Quickstart

1. **Start Easy MCP** on your project folder (requires Node.js 18+):

   ```bash
   npx -y https://github.com/doc-shashank/easy-mcp/archive/refs/tags/v3.0.0.tar.gz /path/to/your/project
   ```

   - Leave out the folder path to pick one from the dashboard instead.
   - Or clone this repo and run `node easy-mcp.js /path/to/your/project`.
   - On Windows, you can double-click `easy-mcp.bat` (or `easy-mcp-headless.bat` to run in the background).
   - The previous version is still available: replace `v3.0.0` with `v2.7.1` in the link.

2. **Copy your MCP link** from the dashboard, which opens automatically.
   - Choose a workspace on the home page, or click **New Workspace**.
   - Copy the link from the **MCP** tab.

3. **Connect your AI.**
   - Paste the link into the custom MCP connector in Claude, ChatGPT, Gemini, Gemini CLI, or Antigravity.
   - Click **Yes** on the approval popup in the dashboard.

---

## Sharing Options (Tunnels)

- **Cloudflare (default):** Free, no account needed. You get a new link each time you restart.
- **Tailscale Funnel:** Keeps the same link across restarts, so your AI remembers which tools you approved. Requires [Tailscale](https://tailscale.com/download).
- **Local only (`--no-tunnel`):** No public link. Only apps on your own computer can connect.
- Cloudflare and Tailscale can run at the same time. Each workspace chooses which one it's shared through.

---

## Features

- **Multiple workspaces:** Run several separate workspaces from one server, each with its own link, folders, and access.
- **Multiple folders per workspace:** Add extra folders with short names (like `@docs`) and lock any of them as read-only.
- **34 AI tools:** Read, search, write, and edit files, use Git, fetch web pages, and run approved commands.
- **Tool Call Profiles:** Ready-made, safe tool sets for **C# / .NET**, **Rust**, **Node.js / TypeScript**, **Python**, and a **CLI Sandbox**. Switch between them at any time.
- **Presets:** Save commands you trust (like `npm test`) so the AI can run them without full Shell access.
- **Background jobs:** Slow commands keep running in the background instead of timing out.
- **Live dashboard:** Watch every tool call as it happens, see diffs of each change, undo with one click, and check the server console.
- **Headless mode:** Run in the background and stop automatically when you close the dashboard.
- **Secure sign-in:** OAuth 2.1 approval popups, per-workspace tokens, and one-click access revocation.

---

## Documentation

- [Release Notes](RELEASE_NOTES.md): what's new in v3.0.0, breaking changes, and bug fixes.
- [Tools Reference](docs/TOOLS.md): every tool and what it does.
- [Profiles & CLI Sandbox](docs/PROFILES.md): built-in profiles and how to create your own.
- [Security Model](docs/SECURITY.md): how folders, secrets, and access are protected.
- [CLI Options](docs/CLI_OPTIONS.md): command-line flags and configuration files.
- [Tool Authoring Guide](docs/TOOL_AUTHORING.md): how to add or change a tool.

---

## License

- MIT License. Copyright (c) 2026 Anh Phong. See [LICENSE](LICENSE).
- Fork by [doc-shashank](https://github.com/doc-shashank). Only bug fixes from now on; new features go to [Ricogate MCP](https://github.com/doc-shashank/ricogate-mcp).
