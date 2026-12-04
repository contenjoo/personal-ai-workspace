using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PersonalWorkspace;

internal sealed class WorkspaceWindow : Form
{
    private readonly string profile;
    private readonly uint activateMessage;
    private readonly string? report;
    private readonly CancellationTokenSource lifetime = new();
    private readonly FlowLayoutPanel statusPanel = new() { Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, Padding = new Padding(28), WrapContents = false };
    private readonly Label status = new() { AutoSize = true, Text = "작업실을 여는 중입니다." };
    private readonly Button retry = new() { AutoSize = true, Text = "다시 열기", Visible = false };
    private readonly LinkLabel installRuntime = new() { AutoSize = true, Text = "Microsoft Edge WebView2 설치", Visible = false };
    private readonly System.Windows.Forms.Timer monitor = new() { Interval = 5000 };
    private LocalServer? server;
    private WebView2? browser;
    private bool checking;

    public WorkspaceWindow(string profile, uint activateMessage, string? report)
    {
        this.profile = profile;
        this.activateMessage = activateMessage;
        this.report = report;
        Text = "내 작업실";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        ClientSize = new Size(1200, 790);
        MinimumSize = new Size(550, 420);
        StartPosition = FormStartPosition.CenterScreen;
        statusPanel.Controls.AddRange([status, retry, installRuntime]);
        Controls.Add(statusPanel);
        retry.Click += async (_, _) => await StartAsync();
        installRuntime.LinkClicked += (_, _) => OpenExternal("https://developer.microsoft.com/microsoft-edge/webview2/");
        monitor.Tick += async (_, _) => await MonitorAsync();
        Shown += async (_, _) => await StartAsync();
    }

    protected override void WndProc(ref Message message)
    {
        if (activateMessage != 0 && message.Msg == activateMessage)
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Show();
            Activate();
            return;
        }
        base.WndProc(ref message);
    }

    private async Task StartAsync()
    {
        retry.Visible = installRuntime.Visible = false;
        status.Text = "작업실을 여는 중입니다.";
        statusPanel.BringToFront();
        CloseWorkspace();
        try
        {
            server = new LocalServer(profile);
            await server.StartAsync(lifetime.Token);
            lifetime.Token.ThrowIfCancellationRequested();
            browser = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = false };
            Controls.Add(browser);
            var data = Path.Combine(profile, "webview2");
            var environment = await CoreWebView2Environment.CreateAsync(null, data);
            lifetime.Token.ThrowIfCancellationRequested();
            await browser.EnsureCoreWebView2Async(environment);
            lifetime.Token.ThrowIfCancellationRequested();
            ConfigureBrowser(browser.CoreWebView2);
            browser.BringToFront();
            browser.CoreWebView2.Navigate(server.Origin!.AbsoluteUri);
            monitor.Start();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (WebView2RuntimeNotFoundException)
        {
            ShowFailure("작업실 창을 열려면 Microsoft Edge WebView2 Runtime을 설치해 주세요.", true);
        }
        catch (Exception error) when (!lifetime.IsCancellationRequested) { ShowFailure(error.Message); }
    }

    private bool IsLocal(string? address) =>
        server?.Origin is { } origin && Uri.TryCreate(address, UriKind.Absolute, out var uri) &&
        uri.Scheme == origin.Scheme && uri.Host == origin.Host && uri.Port == origin.Port && uri.UserInfo.Length == 0;

    private void ConfigureBrowser(CoreWebView2 core)
    {
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.NavigationStarting += (_, e) =>
        {
            if (IsLocal(e.Uri)) return;
            e.Cancel = true;
            if (e.IsUserInitiated) OpenExternal(e.Uri);
        };
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (!e.IsUserInitiated) return;
            if (IsLocal(e.Uri)) core.Navigate(e.Uri);
            else OpenExternal(e.Uri);
        };
        core.LaunchingExternalUriScheme += (_, e) => e.Cancel = true;
        core.DownloadStarting += (_, e) =>
        {
            var uri = e.DownloadOperation.Uri;
            if (!IsLocal(uri) && !(uri.StartsWith("blob:", StringComparison.OrdinalIgnoreCase) && IsLocal(uri[5..])))
            {
                e.Cancel = true;
                return;
            }
            // Schedule the modal picker after returning from the WebView2 callback.
            var deferral = e.GetDeferral();
            e.Handled = true;
            BeginInvoke(() =>
            {
                try
                {
                    using var picker = new SaveFileDialog { FileName = Path.GetFileName(e.ResultFilePath), OverwritePrompt = true };
                    if (picker.ShowDialog(this) == DialogResult.OK) e.ResultFilePath = picker.FileName;
                    else e.Cancel = true;
                }
                finally { deferral.Complete(); }
            });
        };
        core.NavigationCompleted += async (_, e) =>
        {
            if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled || lifetime.IsCancellationRequested) return;
            if (!e.IsSuccess)
            {
                BeginInvoke(() => ShowFailure("작업실 화면을 불러오지 못했습니다."));
                return;
            }
            if (report != null && IsLocal(core.Source))
            {
                string result = await core.ExecuteScriptAsync("""
                    (() => {
                        const body = workspaceMarkdown.render('- **일정** [캘린더](https://example.org/calendar)');
                        const link = body.querySelector('li a');
                        return {
                            title: document.title,
                            origin: location.origin,
                            chatInput: !!document.querySelector('form#task-form textarea#request'),
                            formattedAnswer: body.querySelector('li strong')?.textContent === '일정' &&
                                link?.textContent === '캘린더' && link.href === 'https://example.org/calendar'
                        };
                    })()
                    """);
                if (lifetime.IsCancellationRequested) return;
                try
                {
                    using var data = JsonDocument.Parse(result);
                    if (data.RootElement.GetProperty("chatInput").GetBoolean())
                    {
                        using var file = new FileStream(report, FileMode.CreateNew, FileAccess.Write, FileShare.Read);
                        JsonSerializer.Serialize(file, data.RootElement);
                    }
                }
                catch (IOException) { /* At most one report per invocation. */ }
                catch (JsonException) { /* A failed render produces no successful report. */ }
            }
        };
    }

    private static void OpenExternal(string address)
    {
        if (!Uri.TryCreate(address, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp) || uri.UserInfo.Length > 0) return;
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (System.ComponentModel.Win32Exception) { MessageBox.Show("기본 브라우저를 열 수 없습니다.", "내 작업실"); }
    }

    private async Task MonitorAsync()
    {
        var current = server;
        if (checking || current == null) return;
        checking = true;
        try
        {
            if (!await current.IsAliveAsync(lifetime.Token) && !lifetime.IsCancellationRequested && server == current)
                ShowFailure("로컬 작업실의 연결이 끊겼습니다. 다시 열어 주세요.");
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        finally { checking = false; }
    }

    private void ShowFailure(string reason, bool webViewMissing = false)
    {
        CloseWorkspace();
        status.Text = reason;
        retry.Visible = true;
        installRuntime.Visible = webViewMissing;
        statusPanel.BringToFront();
    }

    private void CloseWorkspace()
    {
        monitor.Stop();
        browser?.Dispose();
        browser = null;
        server?.Dispose();
        server = null;
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        lifetime.Cancel();
        CloseWorkspace();
        monitor.Dispose();
        base.OnFormClosed(e);
    }
}
