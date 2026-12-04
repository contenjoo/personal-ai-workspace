using System.Diagnostics;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace PersonalWorkspace;

internal sealed class LocalServer(string profile) : IDisposable
{
    private readonly string workspace = Path.Combine(AppContext.BaseDirectory, "workspace");
    private readonly HttpClient http = new(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
    {
        Timeout = TimeSpan.FromSeconds(2),
        MaxResponseContentBufferSize = 8192
    };
    public Uri? Origin { get; private set; }
    private static Uri Loopback(int port) => new($"http://127.0.0.1:{port}/");

    public async Task StartAsync(CancellationToken token)
    {
        var runtime = Path.Combine(AppContext.BaseDirectory, "runtime");
        var entry = Path.Combine(workspace, "desktop-worker.mjs");
        var info = new ProcessStartInfo(Path.Combine(runtime, "node.exe"))
        {
            WorkingDirectory = workspace, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        info.ArgumentList.Add(entry);
        info.ArgumentList.Add("ensure");
        info.Environment["GYEOT_HOME"] = profile;
        info.Environment["WORKSPACE_DESKTOP"] = "1";
        info.Environment["PATH"] = runtime + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
        foreach (var key in new[] { "NODE_OPTIONS", "NODE_PATH", "NODE_INSPECT_RESUME_ON_START", "WORKSPACE_DESKTOP_PARENT_PID" })
            info.Environment.Remove(key);

        // This short-lived command locates or starts a separate per-user worker.
        // Closing the WebView only disposes the client and never signals the worker.
        using var helper = Process.Start(info) ?? throw new IOException("작업실 실행기를 열 수 없습니다.");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(60));
        try
        {
            var line = await helper.StandardOutput.ReadLineAsync(timeout.Token);
            await helper.WaitForExitAsync(timeout.Token);
            const string prefix = "WORKSPACE_READY ";
            if (helper.ExitCode != 0 || line == null || !line.StartsWith(prefix, StringComparison.Ordinal) ||
                !int.TryParse(line.AsSpan(prefix.Length), out var port) || port is < 1 or > 65535 ||
                !await MatchesAsync(Loopback(port), timeout.Token))
                throw new IOException("이 계정의 백그라운드 실행기를 확인할 수 없습니다.");
            Origin = Loopback(port);
        }
        finally
        {
            if (!helper.HasExited) helper.Kill();
        }
    }

    public Task<bool> IsAliveAsync(CancellationToken token) =>
        Origin == null ? Task.FromResult(false) : MatchesAsync(Origin, token);

    private async Task<bool> MatchesAsync(Uri candidate, CancellationToken token)
    {
        try
        {
            var challenge = Guid.NewGuid().ToString();
            using var response = await http.GetAsync(new Uri(candidate, "api/desktop/identity?challenge=" + challenge), token);
            if (response.StatusCode != HttpStatusCode.OK) return false;
            using var data = JsonDocument.Parse(await response.Content.ReadAsStringAsync(token));
            using var local = JsonDocument.Parse(await File.ReadAllBytesAsync(Path.Combine(workspace, "package.json"), token));
            var remote = data.RootElement;
            if (remote.GetProperty("app").GetString() != local.RootElement.GetProperty("name").GetString() ||
                remote.GetProperty("version").GetString() != local.RootElement.GetProperty("version").GetString() ||
                remote.GetProperty("protocol").GetInt32() != 1) return false;
            var key = await File.ReadAllTextAsync(Path.Combine(profile, "desktop-identity.key"), token);
            var proof = Convert.FromHexString(remote.GetProperty("proof").GetString() ?? "");
            return key.Length == 64 && CryptographicOperations.FixedTimeEquals(proof,
                HMACSHA256.HashData(Encoding.ASCII.GetBytes(key), Encoding.ASCII.GetBytes(challenge)));
        }
        catch (Exception e) when (!token.IsCancellationRequested && e is
            HttpRequestException or IOException or UnauthorizedAccessException or TaskCanceledException or
            JsonException or KeyNotFoundException or InvalidOperationException or FormatException) { return false; }
    }

    public void Dispose() => http.Dispose();
}
