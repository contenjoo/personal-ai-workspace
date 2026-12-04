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
    private var input: Pipe?
    private var lineBuffer = Data()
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
        appMenu.addItem(withTitle: "\(appName) 종료", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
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
        launch(port: preferredPort, generation: generation)
    }

    private func stopChild() {
        guard let process = child else { return }
        child = nil
        (process.standardOutput as? Pipe)?.fileHandleForReading.readabilityHandler = nil
        try? input?.fileHandleForWriting.close()
        input = nil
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

    private func launch(port: Int, generation ticket: Int) {
        guard let resources = Bundle.main.resourceURL else { return showStatus("앱 리소스를 찾을 수 없습니다.", retry: true) }
        let workspace = resources.appendingPathComponent("workspace", isDirectory: true)
        let runtime = resources.appendingPathComponent("runtime/bin", isDirectory: true)
        let process = Process()
        process.executableURL = runtime.appendingPathComponent("node")
        process.arguments = [workspace.appendingPathComponent("server.mjs").path]
        process.currentDirectoryURL = workspace
        var environment = env
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let search = [runtime.path, home + "/.local/bin", home + "/.npm-global/bin", "/opt/homebrew/opt/ffmpeg-full/bin",
                      "/usr/local/opt/ffmpeg-full/bin", "/opt/homebrew/bin", "/usr/local/bin", home + "/.volta/bin",
                      home + "/Library/pnpm", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        var seen = Set<String>()
        environment["PATH"] = (search + (env["PATH"] ?? "").components(separatedBy: ":"))
            .filter { $0.hasPrefix("/") && seen.insert($0).inserted }.joined(separator: ":")
        environment["WORKSPACE_DESKTOP"] = "1"
        environment["WORKSPACE_DESKTOP_LAUNCH"] = "1"
        environment["WORKSPACE_DESKTOP_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        environment["GYEOT_PORT"] = String(port)
        for key in ["NODE_OPTIONS", "NODE_PATH", "NODE_INSPECT_RESUME_ON_START"] { environment.removeValue(forKey: key) }
        process.environment = environment
        let pipe = Pipe(), incoming = Pipe()
        process.standardOutput = pipe
        process.standardInput = incoming
        process.standardError = FileHandle.nullDevice
        lineBuffer.removeAll()
        pipe.fileHandleForReading.readabilityHandler = { [weak self, weak process] handle in
            let bytes = handle.availableData
            if bytes.isEmpty { handle.readabilityHandler = nil; return }
            DispatchQueue.main.async {
                guard let self, let process, self.child === process, self.generation == ticket, self.origin == nil else { return }
                self.lineBuffer.append(bytes)
                if self.lineBuffer.count > 65536 {
                    self.stopChild()
                    self.showStatus("작업실 실행 응답을 확인할 수 없습니다.", retry: true)
                    return
                }
                while let newline = self.lineBuffer.firstIndex(of: 10) {
                    let line = String(decoding: self.lineBuffer[..<newline], as: UTF8.self)
                    self.lineBuffer.removeSubrange(...newline)
                    let words = line.split(separator: " ")
                    guard words.count == 2, words[0] == "WORKSPACE_READY", let bound = Int(words[1]),
                          (1...65535).contains(bound), (port == 0 || bound == port), process.isRunning else { continue }
                    self.showWorkspace(localURL(bound), borrowed: false)
                    return
                }
            }
        }
        process.terminationHandler = { [weak self] ended in
            DispatchQueue.main.async {
                guard let self, self.child === ended, self.generation == ticket, !self.quitting else { return }
                pipe.fileHandleForReading.readabilityHandler = nil
                self.child = nil
                try? self.input?.fileHandleForWriting.close()
                self.input = nil
                if ended.terminationStatus == 98 && port != 0 { self.reuseOrFallback(port: port, ticket: ticket) }
                else { self.showStatus("작업실 서버가 종료됐습니다. 다시 열어 주세요.", retry: true) }
            }
        }
        child = process
        input = incoming
        do { try process.run() }
        catch { stopChild(); showStatus("앱에 포함된 실행 파일을 시작하지 못했습니다. 설치 파일에서 앱을 다시 복사해 주세요.", retry: true); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self, weak process] in
            guard let self, self.generation == ticket, let process, self.child === process, self.origin == nil else { return }
            self.stopChild()
            self.showStatus("작업실 시작이 지연됐습니다. 다시 열어 주세요.", retry: true)
        }
    }

    private func reuseOrFallback(port: Int, ticket: Int) {
        let candidate = localURL(port)
        Task { @MainActor in
            let verified = await identityMatches(candidate)
            guard generation == ticket, !quitting else { return }
            if verified { showWorkspace(candidate, borrowed: true) }
            else { launch(port: 0, generation: ticket) }
        }
    }

    private func showWorkspace(_ url: URL, borrowed: Bool) {
        origin = url
        let view = WKWebView(frame: window.contentView?.bounds ?? .zero, configuration: WKWebViewConfiguration())
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
        web = view
        window.subtitle = preferredPort > 0 && url.port != preferredPort ? "로컬 연결 · 포트 \(url.port ?? 0)" : ""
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
