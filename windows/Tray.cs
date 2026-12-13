using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace EasyMcp.Windows
{
    // An explicit local destination, never a project path, public URL, or access token.
    internal sealed class Dashboard
    {
        internal readonly string Name;
        internal readonly int Port;
        private long lastLaunch = -LaunchCooldown;
        private const int LaunchCooldown = 4000;

        private Dashboard(string name, int port) { Name = name; Port = port; }

        internal static Dashboard[] Parse(string[] args)
        {
            const string usage = "Supply one to eight local dashboards, e.g. Alpha=9494 Beta=9495.";
            if (args.Length < 1 || args.Length > 8) throw new ArgumentException(usage);
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var ports = new HashSet<int>();
            var result = new List<Dashboard>();
            foreach (string arg in args) {
                var m = Regex.Match(arg, @"\A([A-Za-z0-9][A-Za-z0-9 _-]{0,23})=([1-9][0-9]{0,4})\z");
                if (!m.Success || m.Groups[1].Value.EndsWith(" ", StringComparison.Ordinal))
                    throw new ArgumentException(usage);
                int port = int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
                if (port > 65535) throw new ArgumentException("Invalid dashboard port.");
                // Chromium collapses spaces in window titles. Use the same label for matching and uniqueness.
                string name = Regex.Replace(m.Groups[1].Value, " +", " ");
                if (!names.Add(name) || !ports.Add(port))
                    throw new ArgumentException("Use a distinct name and port for each dashboard.");
                result.Add(new Dashboard(name, port));
            }
            return result.ToArray();
        }

        private string Origin { get { return "http://127.0.0.1:" + Port.ToString(CultureInfo.InvariantCulture); } }
        internal string Title { get { return "Easy MCP - " + Name + " [" + Port.ToString(CultureInfo.InvariantCulture) + "]"; } }

        // Detect a stopped panel or another service on a reused port. This is a
        // compatibility check, not authentication of other local processes.
        internal bool IsAvailable()
        {
            var request = (HttpWebRequest)WebRequest.Create(Origin + "/dashboard");
            request.Method = "HEAD";
            request.AllowAutoRedirect = false;
            request.Proxy = null;
            request.KeepAlive = false;
            request.Timeout = request.ReadWriteTimeout = 1500;
            try {
                using (var response = (HttpWebResponse)request.GetResponse())
                    return response.StatusCode == HttpStatusCode.OK && response.Headers["X-Easy-MCP-Tray"] == "1";
            } catch (WebException error) {
                if (error.Response != null) error.Response.Dispose();
                return false;
            }
        }

        internal void Open(string browser, long now)
        {
            if (AppWindow.Restore(browser, Title)) return;
            // Chromium can hand off to an existing process before its window is visible.
            if (now - lastLaunch < LaunchCooldown) return;
            string url = Origin + "/#easy-mcp-tray=" + Uri.EscapeDataString(Name);
            var info = new ProcessStartInfo(browser, "--app=" + url) { UseShellExecute = false };
            using (Process.Start(info)) { }
            lastLaunch = now;
        }
    }

    internal static class AppWindow
    {
        internal static string FindBrowser(string preference)
        {
            string[] apps = {
                @"Microsoft\Edge\Application\msedge.exe",
                @"BraveSoftware\Brave-Browser\Application\brave.exe",
                @"Google\Chrome\Application\chrome.exe"
            };
            switch (preference) {
                case "edge": apps = new[] { apps[0] }; break;
                case "brave": apps = new[] { apps[1] }; break;
                case "chrome": apps = new[] { apps[2] }; break;
                case null: break;
                default: throw new ArgumentException("Use --browser=edge, --browser=brave, or --browser=chrome.");
            }
            var roots = new[] {
                Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86,
                Environment.SpecialFolder.LocalApplicationData
            };
            foreach (string app in apps) {
                foreach (var folder in roots) {
                    string root = Environment.GetFolderPath(folder);
                    if (string.IsNullOrEmpty(root)) continue;
                    string path = Path.Combine(root, app);
                    if (File.Exists(path)) return path;
                }
            }
            throw new FileNotFoundException("Browser not found. Check that the selected browser is installed in a standard location.");
        }

        internal static bool MatchesBrowserModule(ProcessModule module, string browser)
        {
            return module != null && string.Equals(module.FileName, browser, StringComparison.OrdinalIgnoreCase);
        }

        private static bool Matches(IntPtr window, string browser, string title)
        {
            if (!IsWindowVisible(window)) return false;
            var text = new StringBuilder(256);
            if (GetWindowText(window, text, text.Capacity) == 0) return false;
            string caption = text.ToString();
            if (caption != title && !caption.EndsWith(" \u2014 " + title, StringComparison.Ordinal)) return false;
            uint pid;
            GetWindowThreadProcessId(window, out pid);
            if (pid == 0 || pid > int.MaxValue) return false;
            try {
                using (var process = Process.GetProcessById((int)pid))
                    return MatchesBrowserModule(process.MainModule, browser);
            } catch (ArgumentException) { return false; }
            catch (InvalidOperationException) { return false; }
            catch (Win32Exception) { return false; }
            catch (NotSupportedException) { return false; }
        }

        internal static bool Restore(string browser, string title)
        {
            IntPtr match = IntPtr.Zero;
            EnumWindows(delegate(IntPtr window, IntPtr ignored) {
                if (!Matches(window, browser, title)) return true;
                match = window;
                return false;
            }, IntPtr.Zero);
            // The first match might already have been closed or replaced.
            if (match == IntPtr.Zero || !Matches(match, browser, title)) return false;
            if (IsIconic(match)) ShowWindowAsync(match, 9); // SW_RESTORE
            if (!SetForegroundWindow(match)) FlashWindow(match, true);
            // A denied focus request must not create another window.
            return true;
        }

        private delegate bool WindowCallback(IntPtr window, IntPtr param);
        [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr param);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")] private static extern bool FlashWindow(IntPtr window, bool invert);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr window, StringBuilder text, int capacity);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    }

    internal sealed class TrayMenu : ContextMenuStrip
    {
        private readonly Stopwatch clock = Stopwatch.StartNew();
        private readonly string browser;
        private readonly Action<string> notify;

        internal TrayMenu(Dashboard[] dashboards, string browser, Action<string> notify)
        {
            this.browser = browser;
            this.notify = notify;
            ShowImageMargin = false;
            foreach (var panel in dashboards) {
                var item = Items.Add("Open " + panel.Name);
                item.ToolTipText = "Local dashboard on port " + panel.Port;
                item.Click += delegate { Open(item, panel); };
            }
            Items.Add(new ToolStripSeparator());
            Items.Add("Exit tray only", null, delegate { Application.ExitThread(); });
        }

        private async void Open(ToolStripItem item, Dashboard panel)
        {
            if (!item.Enabled) return;
            item.Enabled = false;
            try {
                bool ready = await Task.Run(() => panel.IsAvailable());
                if (IsDisposed) return;
                if (!ready) notify(panel.Name + " is unavailable. Check the dashboard version and local port.");
                else panel.Open(browser, clock.ElapsedMilliseconds);
            } catch (Win32Exception) {
                notify("Could not open the dashboard window. Check your browser installation.");
            } catch (InvalidOperationException) {
                notify("Could not open the dashboard window.");
            } finally {
                if (!IsDisposed) item.Enabled = true;
            }
        }
    }

    internal static class Tray
    {
        [DllImport("user32.dll")] private static extern bool DestroyIcon(IntPtr icon);

        private static Icon MakeIcon()
        {
            using (var bitmap = new Bitmap(32, 32))
            using (var canvas = Graphics.FromImage(bitmap)) {
                canvas.Clear(Color.Transparent);
                canvas.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                canvas.FillEllipse(Brushes.Orange, 1, 1, 30, 30);
                canvas.FillRectangle(Brushes.Black, 10, 8, 4, 16);
                foreach (int y in new[] { 8, 14, 20 }) canvas.FillRectangle(Brushes.Black, 13, y, 9, 4);
                IntPtr handle = bitmap.GetHicon();
                try { using (Icon icon = Icon.FromHandle(handle)) return (Icon)icon.Clone(); }
                finally { DestroyIcon(handle); }
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            Dashboard[] panels;
            string browser;
            try {
                string preference = null;
                const string option = "--browser=";
                if (args.Length > 0 && args[0].StartsWith(option, StringComparison.Ordinal)) {
                    preference = args[0].Substring(option.Length);
                    args = new List<string>(args).GetRange(1, args.Length - 1).ToArray();
                }
                panels = Dashboard.Parse(args);
                browser = AppWindow.FindBrowser(preference);
            } catch (ArgumentException error) { return Report(error.Message); }
            catch (FileNotFoundException error) { return Report(error.Message); }

            bool first;
            using (var instance = new Mutex(false, @"Local\EasyMcp.DashboardTray", out first)) {
                if (!first) return Report("Easy MCP tray is already running. Exit the tray to change dashboards.");
                Application.EnableVisualStyles();
                using (var icon = MakeIcon())
                using (var tray = new NotifyIcon { Icon = icon, Text = "Easy MCP dashboards" })
                using (var menu = new TrayMenu(panels, browser, message =>
                    tray.ShowBalloonTip(3000, "Easy MCP", message, ToolTipIcon.Warning))) {
                    tray.ContextMenuStrip = menu;
                    tray.MouseClick += delegate(object sender, MouseEventArgs e) {
                        if (e.Button == MouseButtons.Left) menu.Show(Cursor.Position);
                    };
                    tray.Visible = true;
                    try { Application.Run(); }
                    finally { tray.Visible = false; }
                }
            }
            return 0;
        }

        private static int Report(string message)
        {
            MessageBox.Show(message, "Easy MCP tray", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 1;
        }
    }
}
