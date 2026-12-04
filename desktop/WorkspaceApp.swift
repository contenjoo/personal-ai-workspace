import Cocoa
import CryptoKit
import WebKit

private let appName = "내 작업실"
private let env = ProcessInfo.processInfo.environment

private func localURL(_ port: Int) -> URL {
    URL(string: "http://127.0.0.1:\(port)")!
}

private func sameOrigin(_ url: URL?, _ origin: URL?) -> Bool {
    guard let url, let origin else { return false }
    return url.scheme == "http" && url.host == "127.0.0.1" && url.port == origin.port &&
        url.user == nil && url.password == nil
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private struct Identity: Decodable {
    let app: String
    let version: String
    let `protocol`: Int
    let proof: String
}

private func identityMatches(_ origin: URL) async -> Bool {
    let home = FileManager.default.homeDirectoryForCurrentUser
    let dataHome = env["GYEOT_HOME"].map { URL(fileURLWithPath: $0, isDirectory: true) } ?? home.appendingPathComponent(".gyeot")
    let challenge = UUID().uuidString
    var components = URLComponents(url: origin.appendingPathComponent("api/desktop/identity"), resolvingAgainstBaseURL: false)!
    components.queryItems = [URLQueryItem(name: "challenge", value: challenge)]
    var request = URLRequest(url: components.url!)
    request.timeoutInterval = 2
    let config = URLSessionConfiguration.ephemeral
    config.connectionProxyDictionary = [:]
    config.httpShouldSetCookies = false
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    let session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    do {
        let (stream, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200, sameOrigin(http.url, origin) else { return false }
        var data = Data()
        for try await byte in stream {
            if data.count >= 4096 { return false }
            data.append(byte)
        }
        let id = try JSONDecoder().decode(Identity.self, from: data)
        guard id.app == "personal-agent-workspace", id.protocol == 1,
              id.version == Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String else { return false }
        let key = try String(contentsOf: dataHome.appendingPathComponent("desktop-identity.key"), encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard key.utf8.count == 64, key.allSatisfy({ $0.isHexDigit }) else { return false }
        let mac = HMAC<SHA256>.authenticationCode(for: Data(challenge.utf8), using: SymmetricKey(data: Data(key.utf8)))
        return id.proof == mac.map { String(format: "%02x", $0) }.joined()
    } catch { return false }
}

private struct SavedDownload {
    let destination: URL
    let staging: URL
    let folder: URL
}

private final class WorkspaceApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private var window: NSWindow!
    private var web: WKWebView?
    private var origin: URL?
    private var child: Process?
    private var loginItem: NSMenuItem?
    private var loginIssue: String?
    private var generation = 0
    private var quitting = false
    private var refreshOnActivation = false
    private var downloadFiles: [ObjectIdentifier: SavedDownload] = [:]
    private var loopbackMonitor: Timer?

    private var preferredPort: Int {
        let value = env["GYEOT_PORT"].flatMap(Int.init) ?? 4817
        return (0...65535).contains(value) ? value : 4817
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        configureLogin()
        setupMenu()
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1240, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = appName
        window.minSize = NSSize(width: 480, height: 380)
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("WorkspaceMain")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        start()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        // OAuth is completed by the system browser. Refresh the connection view without resetting a draft.
        if refreshOnActivation, let web {
            refreshOnActivation = false
            web.evaluateJavaScript("window.dispatchEvent(new Event('focus'))", completionHandler: nil)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        quitting = true
        generation += 1
        loopbackMonitor?.invalidate()
        stopChild()
    }

    private func setupMenu() {
        let menu = NSMenu()
        let appItem = NSMenuItem()
        menu.addItem(appItem)
        let appMenu = NSMenu()
        if loginPlist != nil {
            let toggle = NSMenuItem(title: "로그인할 때 맡긴 일 재개", action: #selector(toggleLogin), keyEquivalent: "")
            toggle.target = self
            toggle.state = loginEnabled && loginIssue == nil ? .on : .off
            appMenu.addItem(toggle)
            loginItem = toggle
        }
        let stop = NSMenuItem(title: "작업실과 백그라운드 실행기 종료", action: #selector(stopWorkerAndQuit), keyEquivalent: "")
        stop.target = self
        appMenu.addItem(stop)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "작업실 창 종료 (맡긴 일 계속)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        let edit = NSMenuItem(title: "편집", action: nil, keyEquivalent: "")
        menu.addItem(edit)
        let edits = NSMenu(title: "편집")
        for (label, command, key) in [("실행 취소", "undo:", "z"), ("잘라내기", "cut:", "x"),
                                      ("복사", "copy:", "c"), ("붙여넣기", "paste:", "v"), ("모두 선택", "selectAll:", "a")] {
            edits.addItem(withTitle: label, action: Selector(command), keyEquivalent: key)
        }
        edit.submenu = edits
        let win = NSMenuItem(title: "창", action: nil, keyEquivalent: "")
        menu.addItem(win)
        let windows = NSMenu(title: "창")
        windows.addItem(withTitle: "최소화", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "창 닫기", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        win.submenu = windows
        NSApp.windowsMenu = windows
        NSApp.mainMenu = menu
    }

    @objc private func start() {
        generation += 1
        loopbackMonitor?.invalidate()
        loopbackMonitor = nil
        stopChild()
        showStatus("작업실을 여는 중…", retry: false)
        launch(generation: generation)
    }

    private func stopChild() {
        guard let process = child else { return }
        child = nil
        if process.isRunning { process.terminate() }
    }

    private func showStatus(_ text: String, retry: Bool) {
        web?.stopLoading()
        web = nil
        origin = nil
        let content = NSView()
        let label = NSTextField(wrappingLabelWithString: text)
        label.alignment = .center
        label.font = .systemFont(ofSize: 15)
        let stack = NSStackView(views: [label])
        stack.orientation = .vertical
        stack.spacing = 15
        if retry {
            stack.addArrangedSubview(NSButton(title: "다시 열기", target: self, action: #selector(start)))
        }
        stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        NSLayoutConstraint.activate([stack.centerXAnchor.constraint(equalTo: content.centerXAnchor),
                                     stack.centerYAnchor.constraint(equalTo: content.centerYAnchor),
                                     stack.widthAnchor.constraint(lessThanOrEqualTo: content.widthAnchor, multiplier: 0.85)])
        window.contentView = content
    }

    private var runtime: URL { Bundle.main.resourceURL!.appendingPathComponent("runtime/bin") }
    private var workspace: URL { Bundle.main.resourceURL!.appendingPathComponent("workspace") }
    private var searchPath: String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let search = [runtime.path, home + "/.local/bin", home + "/.npm-global/bin", "/opt/homebrew/opt/ffmpeg-full/bin",
                      "/usr/local/opt/ffmpeg-full/bin", "/opt/homebrew/bin", "/usr/local/bin", home + "/.volta/bin",
                      home + "/Library/pnpm", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        var seen = Set<String>()
        return (search + (env["PATH"] ?? "").components(separatedBy: ":"))
            .filter { $0.hasPrefix("/") && seen.insert($0).inserted }.joined(separator: ":")
    }

    private var loginPlist: URL? {
        // A DMG mount, a disposable profile or a development build must never become the login item.
        let home = FileManager.default.homeDirectoryForCurrentUser
        let parent = Bundle.main.bundleURL.deletingLastPathComponent().standardizedFileURL.path
        guard env["GYEOT_HOME"] == nil && env["GYEOT_PORT"] == nil,
              parent == "/Applications" || parent == home.appendingPathComponent("Applications").path else { return nil }
        return home.appendingPathComponent("Library/LaunchAgents/kr.learntoday.personalworkspace.worker.plist")
    }

    private var loginEnabled: Bool { UserDefaults.standard.object(forKey: "workspaceResumeAtLogin") as? Bool ?? true }

    private func configureLogin() {
        guard let path = loginPlist else { return }
        do {
            if loginEnabled {
                let args = [runtime.appendingPathComponent("node").path, workspace.appendingPathComponent("desktop-worker.mjs").path, "run"]
                let job: [String: Any] = ["Label": "kr.learntoday.personalworkspace.worker", "ProgramArguments": args,
                    "WorkingDirectory": workspace.path, "EnvironmentVariables": ["PATH": searchPath],
                    "LimitLoadToSessionType": "Aqua", "RunAtLoad": true, "KeepAlive": ["SuccessfulExit": false],
                    "ThrottleInterval": 10]
                let data = try PropertyListSerialization.data(fromPropertyList: job, format: .xml, options: 0)
                if (try? Data(contentsOf: path)) != data {
                    try FileManager.default.createDirectory(at: path.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try data.write(to: path, options: .atomic)
                }
            } else if FileManager.default.fileExists(atPath: path.path) {
                try FileManager.default.removeItem(at: path)
            }
            loginIssue = nil
        } catch { loginIssue = "로그인 자동 시작 설정을 저장하지 못했습니다." }
    }

    @objc private func toggleLogin() {
        UserDefaults.standard.set(!loginEnabled, forKey: "workspaceResumeAtLogin")
        configureLogin()
        loginItem?.state = loginEnabled && loginIssue == nil ? .on : .off
        if let issue = loginIssue {
            let alert = NSAlert()
            alert.messageText = issue
            alert.beginSheetModal(for: window)
        }
    }

    private func workerCommand(_ mode: String) -> Process {
        let process = Process()
        process.executableURL = runtime.appendingPathComponent("node")
        process.arguments = [workspace.appendingPathComponent("desktop-worker.mjs").path, mode]
        process.currentDirectoryURL = workspace
        var environment = env
        environment["PATH"] = searchPath
        environment["WORKSPACE_DESKTOP"] = "1"
        environment["GYEOT_PORT"] = String(preferredPort)
        for key in ["NODE_OPTIONS", "NODE_PATH", "NODE_INSPECT_RESUME_ON_START", "WORKSPACE_DESKTOP_PARENT_PID"] {
            environment.removeValue(forKey: key)
        }
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        return process
    }

    @objc private func stopWorkerAndQuit() {
        let process = workerCommand("stop")
        process.standardOutput = FileHandle.nullDevice
        do {
            try process.run()
            process.waitUntilExit()
            if process.terminationStatus == 0 { NSApp.terminate(nil); return }
        } catch {}
        showStatus("실행기 종료를 확인할 수 없습니다.", retry: true)
    }

    private func launch(generation ticket: Int) {
        let process = workerCommand("ensure"), out = Pipe()
        process.standardOutput = out
        process.terminationHandler = { [weak self] ended in
            let bytes = out.fileHandleForReading.readDataToEndOfFile()
            let words = String(decoding: bytes.prefix(512), as: UTF8.self).split(whereSeparator: { $0.isWhitespace })
            DispatchQueue.main.async {
                guard let self, self.child === ended, self.generation == ticket, !self.quitting else { return }
                self.child = nil
                guard ended.terminationStatus == 0, words.count == 2, words[0] == "WORKSPACE_READY",
                      let port = Int(words[1]), (1...65535).contains(port) else {
                    self.showStatus("백그라운드 실행기를 시작하지 못했습니다. 다시 열어 주세요.", retry: true)
                    return
                }
                let candidate = localURL(port)
                Task { @MainActor in
                    let verified = await identityMatches(candidate)
                    guard self.generation == ticket, !self.quitting else { return }
                    if verified { self.showWorkspace(candidate, borrowed: true) }
                    else { self.showStatus("내 작업실 실행기 연결을 확인할 수 없습니다.", retry: true) }
                }
            }
        }
        child = process
        do { try process.run() }
        catch { stopChild(); showStatus("작업실에 포함된 실행 파일을 열 수 없습니다.", retry: true) }
    }

    private func showWorkspace(_ url: URL, borrowed: Bool) {
        origin = url
        let view = WKWebView(frame: window.contentView?.bounds ?? .zero, configuration: WKWebViewConfiguration())
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
        web = view
        window.subtitle = preferredPort > 0 && url.port != preferredPort ? "로컬 연결 · 포트 \(url.port ?? 0)" : ""
        if let issue = loginIssue { window.subtitle = issue }
        window.contentView = view
        window.makeFirstResponder(view)
        view.load(URLRequest(url: url))
        if borrowed {
            var checking = false
            loopbackMonitor = Timer.scheduledTimer(withTimeInterval: 6, repeats: true) { [weak self] timer in
                guard !checking else { return }
                checking = true
                Task { @MainActor in
                    let alive = await identityMatches(url)
                    checking = false
                    guard let self, self.origin == url, !alive else { return }
                    timer.invalidate()
                    self.showStatus("연결했던 로컬 작업실이 종료됐습니다. 다시 열어 주세요.", retry: true)
                }
            }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if sameOrigin(url, origin) {
            if action.shouldPerformDownload { decisionHandler(.download); return }
            if action.targetFrame == nil {
                if action.navigationType == .linkActivated { NSWorkspace.shared.open(url) }
                decisionHandler(.cancel)
            } else { decisionHandler(.allow) }
            return
        }
        if action.sourceFrame.isMainFrame && url.user == nil && url.password == nil && url.scheme == "https" {
            let oauthHosts = ["auth.openai.com", "accounts.google.com", "www.canva.com", "canva.com"]
            if action.navigationType == .linkActivated || oauthHosts.contains(url.host ?? "") {
                refreshOnActivation = true
                NSWorkspace.shared.open(url)
            }
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard sameOrigin(response.response.url, origin) else { decisionHandler(.cancel); return }
        let http = response.response as? HTTPURLResponse
        let attachment = http?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment") == true
        decisionHandler(attachment || !response.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void) {
        decisionHandler(sameOrigin(request.url, origin) ? .allow : .cancel)
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        guard sameOrigin(response.url, origin) else { completionHandler(nil); return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { result in
            guard result == .OK, let destination = panel.url else { completionHandler(nil); return }
            do {
                let folder = try FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask,
                                                         appropriateFor: destination, create: true)
                let staging = folder.appendingPathComponent(UUID().uuidString)
                self.downloadFiles[ObjectIdentifier(download)] = SavedDownload(destination: destination, staging: staging, folder: folder)
                completionHandler(staging)
            } catch { completionHandler(nil); self.showDownloadError() }
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloadFiles.removeValue(forKey: ObjectIdentifier(download)) else { return }
        let fm = FileManager.default
        defer { try? fm.removeItem(at: file.folder) }
        do {
            if fm.fileExists(atPath: file.destination.path) {
                _ = try fm.replaceItemAt(file.destination, withItemAt: file.staging)
            } else {
                try fm.moveItem(at: file.staging, to: file.destination)
            }
        } catch { showDownloadError() }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let file = downloadFiles.removeValue(forKey: ObjectIdentifier(download)) {
            try? FileManager.default.removeItem(at: file.folder)
            showDownloadError()
        }
    }

    private func showDownloadError() {
        let alert = NSAlert()
        alert.messageText = "파일을 저장하지 못했습니다."
        alert.informativeText = "저장 위치를 확인한 뒤 대화에서 다시 다운로드해 주세요."
        alert.beginSheetModal(for: window)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.isMainFrame, sameOrigin(frame.request.url, origin) else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.urls : nil) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if let origin { webView.load(URLRequest(url: origin)) }
    }
}

@main
private struct Entry {
    static func main() {
        let app = NSApplication.shared
        let delegate = WorkspaceApp()
        app.setActivationPolicy(.regular)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
