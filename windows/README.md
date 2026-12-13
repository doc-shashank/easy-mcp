# Windows dashboard tray (optional)

One notification-area icon opens existing Easy MCP dashboards. It never
starts, stops, or restarts a server. Closing a dashboard or choosing **Exit
tray only** leaves every server and its settings alone.

## Try it

Use Windows x64, Windows PowerShell 5.1 and the .NET Framework 4.x compiler.
Build from the repository root, choosing a new file outside the checkout:

```powershell
$tray = Join-Path $env:TEMP 'EasyMcpTray.exe'
.\windows\Build-Tray.ps1 -OutputPath $tray
& $tray --browser=brave Alpha=9494 Beta=9495
```

Use the actual local ports of your running dashboards, not public URLs.
Both servers must be running code from this branch: older versions do not
advertise tray support. The tray can start before the servers. Choose
**Open Alpha** or **Open Beta** to check availability and open a panel.
To try a different configuration, exit the tray first.

- Supply 1 to 8 distinct `Name=port` pairs. Names start with a letter or
  digit and use up to 24 ASCII letters, digits, spaces, underscores or
  hyphens, with no trailing spaces. Quote pairs with spaces: `"Lab A=9494"`.
  Repeated spaces count as one, just like in browser window titles.
  Use short, non-sensitive labels: they appear in the menu and window title.
- Omit `--browser` to try Edge, Brave, then Chrome in standard installation
  locations. Pass `--browser=edge`, `--browser=brave`, or `--browser=chrome`
  before the pairs to require a particular browser.
- The tray probes only `HEAD /dashboard` on the configured IPv4 loopback
  port, without proxying or following redirects. The compatibility header
  is **not** proof of a local process's identity. Use trusted local services.
- Each selection opens a Chromium app window or restores the matching
  executable, label and port. A denied focus request flashes the taskbar
  instead of opening another window. Tabs opened outside the tray, browsers
  that alter captions and slow starts beyond the launch cooldown may not
  be recognized. Switching is in the tray, not in the web page.

## Two-panel demo

In two fresh PowerShell terminals at the repository root, run this block
once with `9494` and once with `9495`. Choose other ports if occupied. Each
run creates disposable settings and project folders outside the checkout.

```powershell
$env:EASY_MCP_PORT = '9494' # Use 9495 in the second terminal.
$demo = Join-Path $env:TEMP ('easy-mcp-demo-' + [guid]::NewGuid())
$env:EASY_MCP_HOME = Join-Path $demo 'settings'
$env:EASY_MCP_PROJECT = Join-Path $demo 'project'
$env:EASY_MCP_TUNNEL = 'none'
New-Item -ItemType Directory -Path $env:EASY_MCP_HOME, $env:EASY_MCP_PROJECT | Out-Null
node server/index.js --no-tunnel --read-only --disable-shell
```

Use the tray built above. Open Alpha, open Beta, minimize Alpha and select
Alpha again. The same Alpha window should return with Beta still open.
Choose **Exit tray only** and confirm both panels are still available.
Stop each demo with Ctrl+C. Remove only its temporary folder (stored in `$demo`) when done
and close both terminals to discard the temporary environment settings.

## Tests

```powershell
node --test test/windows-tray.test.js
.\windows\Test-Tray.ps1
```

The native tests build disposable executables and use a separate, non-visible
desktop with test windows and loopback listeners. They do not require a live
Easy MCP instance or control the user's browser.
