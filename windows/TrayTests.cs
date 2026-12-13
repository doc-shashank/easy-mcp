using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using EasyMcp.Windows;

internal static class TrayTests
{
    private static int checks;
    private static void Check(bool value, string label)
    {
        if (!value) throw new InvalidOperationException(label);
        checks++;
    }

    private static void Reject(params string[] args)
    {
        try { Dashboard.Parse(args); }
        catch (ArgumentException) { checks++; return; }
        throw new InvalidOperationException("Accepted an invalid dashboard");
    }

    private static void Wait(Func<bool> done)
    {
        var clock = Stopwatch.StartNew();
        while (!done() && clock.ElapsedMilliseconds < 5000) {
            Application.DoEvents();
            Thread.Sleep(10);
        }
        Check(done(), "Timed out waiting for a test menu action");
    }

    // A local disposable panel that accepts exactly one bodyless compatibility probe.
    private static void WithPanel(string response, Action<int> test)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        int port = ((IPEndPoint)listener.LocalEndpoint).Port;
        string request = null;
        var reply = new Thread(delegate() {
            try {
                using (var client = listener.AcceptTcpClient())
                using (var stream = client.GetStream())
                using (var reader = new StreamReader(stream, Encoding.ASCII)) {
                    stream.ReadTimeout = 2000;
                    request = reader.ReadLine();
                    while (!string.IsNullOrEmpty(reader.ReadLine())) { }
                    var bytes = Encoding.ASCII.GetBytes("HTTP/1.1 " + response +
                        "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    stream.Write(bytes, 0, bytes.Length);
                }
            } catch (IOException) { } catch (SocketException) { }
        }) { IsBackground = true };
        reply.Start();
        try {
            test(port);
            Check(reply.Join(3000) && request == "HEAD /dashboard HTTP/1.1", "Expected local HEAD, not GET");
            Check(!listener.Pending(), "The tray followed a redirect or launched a second probe");
        } finally { listener.Stop(); }
    }

    private static void Run()
    {
        Reject();
        Reject("A=1", "a=2");
        Reject("Lab  One=9494", "lab One=9495");
        Reject("A=1", "B=1");
        Reject("A=0");
        Reject("A=65536");
        Reject("A=9494\n");
        Reject("A =9494");
        Reject("A=http://127.0.0.1:9494/");
        Reject("A=9494?key=value");
        Reject("A&B=9494");
        Reject(new string('A', 25) + "=9494");
        try { AppWindow.FindBrowser("unknown"); throw new Exception("Accepted arbitrary browser"); }
        catch (ArgumentException) { checks++; }

        var panels = Dashboard.Parse(new[] { "Lab   One=9494", "Beta=9495" });
        string browser = Process.GetCurrentProcess().MainModule.FileName;
        Check(!AppWindow.MatchesBrowserModule(null, browser), "Unavailable process module is not a window match");
        Check(panels[0].Name == "Lab One", "Use the browser label in the tray menu");
        Check(panels[0].Title == "Easy MCP - Lab One [9494]", "Window caption");
        using (var first = new Form { Text = panels[0].Title })
        using (var second = new Form { Text = panels[1].Title }) {
            first.Show(); second.Show(); Application.DoEvents();
            Check(AppWindow.Restore(browser, panels[0].Title), "First panel");
            Check(AppWindow.Restore(browser, panels[1].Title), "Second panel");
            Check(!AppWindow.Restore(browser + ".other", panels[0].Title), "Wrong executable");
            first.WindowState = FormWindowState.Minimized;
            Application.DoEvents();
            Check(AppWindow.Restore(browser, panels[0].Title), "Minimized panel");
            Wait(() => first.WindowState == FormWindowState.Normal);
            first.Text = "Approval Needed (000000) \u2014 " + panels[0].Title;
            Check(AppWindow.Restore(browser, panels[0].Title), "OAuth prefix");
            first.Close();
            Check(!AppWindow.Restore(browser, panels[0].Title), "Closed panel");
            Check(AppWindow.Restore(browser, panels[1].Title), "Closing one panel must leave the other alone");
        }

        WithPanel("200 OK\r\nX-Easy-MCP-Tray: 1", delegate(int port) {
            var targets = Dashboard.Parse(new[] { "Active=" + port });
            var errors = 0;
            using (var window = new Form { Text = targets[0].Title })
            using (var menu = new TrayMenu(targets, browser, delegate { errors++; })) {
                window.Show();
                Application.DoEvents();
                Check(menu.Items[0].Text == "Open Active", "Menu alias");
                menu.Items[0].PerformClick();
                Check(!menu.Items[0].Enabled, "Probe must prevent a second click");
                menu.Items[0].PerformClick();
                Wait(() => menu.Items[0].Enabled);
                Check(errors == 0 && AppWindow.Restore(browser, targets[0].Title), "Reuse active panel");
            }
        });
        WithPanel("200 OK", delegate(int port) {
            var panel = Dashboard.Parse(new[] { "Incompatible=" + port })[0];
            Check(!panel.IsAvailable(), "Do not accept an unrelated service");
        });
        WithPanel("302 Found\r\nLocation: /redirected\r\nX-Easy-MCP-Tray: 1", delegate(int port) {
            var panel = Dashboard.Parse(new[] { "Redirect=" + port })[0];
            Check(!panel.IsAvailable(), "Do not follow redirects");
        });
        Check(!File.Exists(UnexpectedLaunch), "The tray opened a duplicate window");
    }

    private static readonly string UnexpectedLaunch = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "duplicate");
    // Run native forms on a fresh, non-visible desktop. Never focus the user's own windows.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Startup {
        internal uint size;
        internal string reserved, desktop, title;
        internal uint x, y, xSize, ySize, xCount, yCount, fill, flags;
        internal ushort show, reserved2;
        internal IntPtr extra, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Child {
        internal IntPtr process, thread;
        internal uint pid, tid;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string executable, StringBuilder command, IntPtr processAttrs, IntPtr threadAttrs,
        bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out Child child);
    [DllImport("kernel32.dll")] private static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern bool TerminateProcess(IntPtr handle, uint code);
    private static readonly string Base = AppDomain.CurrentDomain.BaseDirectory;

    [STAThread]
    public static int Main(string[] args)
    {
        string report = Path.Combine(Base, "result.txt");
        if (args.Length == 1 && args[0] == "--worker") {
            try {
                Run();
                File.WriteAllText(report, "PASS: " + checks + " native tray checks");
                return 0;
            } catch (Exception e) { File.WriteAllText(report, "FAIL: " + e.Message); return 1; }
        }
        if (args.Length > 0) { File.WriteAllText(UnexpectedLaunch, "duplicate"); return 1; }

        string name = "EasyMcpFixture-" + Guid.NewGuid().ToString("N");
        var desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
        if (desktop == IntPtr.Zero) {
            Console.Error.WriteLine("Could not create non-visible fixture desktop: " + Marshal.GetLastWin32Error());
            return 1;
        }
        try {
            string exe = Process.GetCurrentProcess().MainModule.FileName;
            var start = new Startup { size = (uint)Marshal.SizeOf(typeof(Startup)), desktop = name };
            Child child;
            string command = "\"" + exe + "\" --worker";
            if (!CreateProcess(exe, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0x08000000,
                IntPtr.Zero, Base, ref start, out child)) {
                Console.Error.WriteLine("Could not start private desktop worker: " + Marshal.GetLastWin32Error());
                return 1;
            }
            try {
                if (WaitForSingleObject(child.process, 40000) != 0) {
                    TerminateProcess(child.process, 1);
                    WaitForSingleObject(child.process, 2500);
                    Console.Error.WriteLine("Private dashboard fixture timed out");
                    return 1;
                }
                string result = File.Exists(report) ? File.ReadAllText(report) : "FAIL: fixture exited without a result";
                Console.WriteLine(result);
                return result.StartsWith("PASS:", StringComparison.Ordinal) ? 0 : 1;
            } finally { CloseHandle(child.thread); CloseHandle(child.process); }
        } finally { CloseDesktop(desktop); }
    }
}
