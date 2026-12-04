using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace PersonalWorkspace;

internal static class Program
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern uint RegisterWindowMessage(string name);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        var home = Environment.GetEnvironmentVariable("GYEOT_HOME");
        var profile = Path.GetFullPath(string.IsNullOrWhiteSpace(home)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".gyeot")
            : home);
        if (args.Length == 1 && args[0] == "--resume-entrusted")
        {
            using var client = new LocalServer(profile);
            try { Task.Run(() => client.StartAsync(CancellationToken.None)).GetAwaiter().GetResult(); }
            catch { Environment.ExitCode = 1; }
            return;
        }
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(profile.TrimEnd(Path.DirectorySeparatorChar).ToUpperInvariant())));
        var id = "PersonalAgentWorkspace." + hash;
        var activate = RegisterWindowMessage(id + ".Activate");
        using var instance = new Mutex(true, @"Local\" + id, out var first);
        if (!first)
        {
            PostMessage(new IntPtr(0xffff), activate, IntPtr.Zero, IntPtr.Zero);
            return;
        }
        // The release check reads the real browser DOM on an isolated user profile.
        var report = args.Length == 2 && args[0] == "--smoke-test-report" && Path.IsPathFullyQualified(args[1])
            ? args[1] : null;
        using var window = new WorkspaceWindow(profile, activate, report);
        Application.Run(window);
    }
}
