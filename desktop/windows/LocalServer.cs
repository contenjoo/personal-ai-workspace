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
    private Process? child;
    public Uri? Origin { get; private set; }
    private static Uri Loopback(int port) => new($"http://127.0.0.1:{port}/");

    public async Task StartAsync(CancellationToken token)
    {
        int port = int.TryParse(Environment.GetEnvironmentVariable("GYEOT_PORT"), out var value)
            && value is >= 0 and <= 65535 ? value : 4817;
        var candidate = await LaunchAsync(port, token);
        if (candidate != null) { Origin = candidate; return; }

        // Only the same user's backend at the same product version may be adopted.
        if (port != 0 && await MatchesAsync(Loopback(port), token))
        {
            Origin = Loopback(port);
            return;
        }
        Origin = await LaunchAsync(0, token) ?? throw new IOException("사용할 로컬 포트를 열 수 없습니다.");
    }

    private async Task<Uri?> LaunchAsync(int port, CancellationToken token)
    {
        var runtime = Path.Combine(AppContext.BaseDirectory, "runtime");
        var node = Path.Combine(runtime, "node.exe");
        var server = Path.Combine(workspace, "server.mjs");
        if (!File.Exists(node) || !File.Exists(server))
            throw new FileNotFoundException("설치 파일에서 작업실을 다시 설치해 주세요.");

        var info = new ProcessStartInfo(node)
        {
            WorkingDirectory = workspace, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        info.ArgumentList.Add(server);
        info.Environment["GYEOT_HOME"] = profile;
        info.Environment["GYEOT_PORT"] = port.ToString(System.Globalization.CultureInfo.InvariantCulture);
        info.Environment["WORKSPACE_DESKTOP"] = "1";
        info.Environment["WORKSPACE_DESKTOP_LAUNCH"] = "1";
        info.Environment["WORKSPACE_DESKTOP_PARENT_PID"] = Environment.ProcessId.ToString();
        info.Environment["PATH"] = runtime + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
        foreach (var key in new[] { "NODE_OPTIONS", "NODE_PATH", "NODE_INSPECT_RESUME_ON_START" })
            info.Environment.Remove(key);

        child = Process.Start(info) ?? throw new IOException("작업실 서버를 실행할 수 없습니다.");
        var proc = child;
        _ = proc.StandardError.BaseStream.CopyToAsync(Stream.Null);
        using var startupTimeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        startupTimeout.CancelAfter(TimeSpan.FromSeconds(35));
        while (await proc.StandardOutput.ReadLineAsync(startupTimeout.Token) is { } line)
        {
            const string prefix = "WORKSPACE_READY ";
            if (!line.StartsWith(prefix, StringComparison.Ordinal) ||
                !int.TryParse(line.AsSpan(prefix.Length), out var actual) ||
                actual is < 1 or > 65535 || (port != 0 && actual != port))
                continue;
            _ = proc.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
            return Loopback(actual);
        }
        await proc.WaitForExitAsync(startupTimeout.Token);
        var busy = proc.ExitCode == 98;
        child = null;
        proc.Dispose();
        if (busy) return null;
        throw new IOException("로컬 서버를 시작하지 못했습니다. 작업실을 다시 열어 주세요.");
    }

    public Task<bool> IsAliveAsync(CancellationToken token)
    {
        if (child != null) return Task.FromResult(!child.HasExited);
        return Origin == null ? Task.FromResult(false) : MatchesAsync(Origin, token);
    }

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

    public void Dispose()
    {
        if (child != null)
        {
            try
            {
                if (!child.HasExited)
                {
                    child.StandardInput.Close();
                    if (!child.WaitForExit(1500)) child.Kill(entireProcessTree: true);
                }
            }
            catch (InvalidOperationException) { /* The child may have already exited. */ }
            catch (IOException) { if (!child.HasExited) child.Kill(entireProcessTree: true); }
            finally { child.Dispose(); child = null; }
        }
        http.Dispose();
    }
}
