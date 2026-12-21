# Easy MCP Release Notes

## Highlights

- **Multi-Workspace & Multi-Root Support:** Run multiple isolated workspaces (`/mcp` and `/w/ws_<id>/mcp`) from a single Easy MCP server, each with its own folder jail, tool profile, security toggles, workspace-scoped OAuth 2.1 issuer, rotatable instant token, and additional folders accessible via `@alias/path`.
- **Concurrent Cloudflare + Tailscale Funnel Tunnels:** Run Cloudflare quick tunnels and Tailscale Funnel side-by-side simultaneously on the same server. Workspaces configured for Cloudflare and workspaces configured for Tailscale each stay live on their respective public origins with strict host-matched routing and OAuth discovery.
- **Redesigned MCP-First Dashboard:**
  - Clean split Landing Page with workspace switcher, version badge, GitHub link, and in-app release notes viewer.
  - Clicking **New Workspace** opens the dashboard directly on the new leftmost **MCP** tab in Draft Mode — configure workspace name, primary folder, extra folders (**Add Folder**), tunnel, and link mode in one place.
  - Dedicated **MCP**, **Tool Calls**, **Security**, and **Profiles** tabs in the sticky top strip.
  - **Profiles Studio** redesigned into a stacked layout with horizontally scrollable **Available Profiles** above an inline **Configure Profile** editor.
- **Security & Reliability Hardening:** Fail-closed host & tunnel exposure checks, missing-folder resilience, multi-root secret redaction, and workspace-scoped OAuth revocation.
