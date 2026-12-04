import AppKit
import ApplicationServices
import ScreenCaptureKit
import ImageIO
import UniformTypeIdentifiers

typealias Object = [String: Any]
struct ControlError: Error { let message: String; init(_ message: String) { self.message = message } }
func send(_ object: Object) {
    if let data = try? JSONSerialization.data(withJSONObject: object) { FileHandle.standardOutput.write(data) }
}
func permissionState() -> Object {
    ["screenRecording": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted()]
}
func checkScreen() throws {
    guard CGPreflightScreenCaptureAccess() else { throw ControlError("시스템 설정의 화면 기록 권한을 허용해 주세요.") }
}
func checkAX() throws {
    guard AXIsProcessTrusted() else { throw ControlError("시스템 설정의 손쉬운 사용 권한을 허용해 주세요.") }
}
func attribute(_ item: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(item, name as CFString, &value) == .success else { return nil }
    return value
}
func str(_ item: AXUIElement, _ name: String) -> String { (attribute(item, name) as? String) ?? "" }
func bounded(_ text: String, _ count: Int = 140) -> String {
    String(text.replacingOccurrences(of: "[\\p{Cc}\\p{Cf}]+", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines).prefix(count))
}

func shareable() async throws -> [SCWindow] {
    try checkScreen()
    return try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true).windows.filter {
        guard let app = $0.owningApplication else { return false }
        return $0.windowLayer == 0 && $0.frame.width >= 80 && $0.frame.height >= 40 &&
               !app.bundleIdentifier.isEmpty && app.bundleIdentifier != "kr.learntoday.workspace.mac-control" &&
               NSRunningApplication(processIdentifier: app.processID)?.activationPolicy == .regular
    }
}
func processGeneration(_ pid: pid_t) -> String {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    if proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size {
        return "\(info.pbi_start_tvsec)-\(info.pbi_start_tvusec)"
    }
    return NSRunningApplication(processIdentifier:pid)?.launchDate.map { String($0.timeIntervalSince1970) } ?? ""
}
func meta(_ w: SCWindow) -> Object {
    let app = w.owningApplication!
    return ["window": Int(w.windowID), "pid": Int(app.processID), "bundle": app.bundleIdentifier,
            "launch": processGeneration(app.processID),
            "app": bounded(app.applicationName), "title": bounded(w.title ?? "")]
}
func selected(_ req: Object) async throws -> SCWindow {
    let windows = try await shareable()
    guard let target = req["target"] as? Object, let id = target["window"] as? Int,
          let pid = target["pid"] as? Int, let bundle = target["bundle"] as? String,
          let launch = target["launch"] as? String, !launch.isEmpty,
          let w = windows.first(where: {Int($0.windowID) == id && Int($0.owningApplication!.processID) == pid && $0.owningApplication!.bundleIdentifier == bundle}),
          processGeneration(w.owningApplication!.processID) == launch else {
        throw ControlError("선택한 창을 찾지 못했습니다. 창을 표시한 다음 다시 선택해 주세요.")
    }
    return w
}
func rect(_ item: AXUIElement) -> CGRect? {
    guard let p = attribute(item, kAXPositionAttribute), let s = attribute(item, kAXSizeAttribute),
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero; var size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: point, size: size)
}
func windowAX(_ w: SCWindow) throws -> AXUIElement {
    try checkAX()
    let app = AXUIElementCreateApplication(w.owningApplication!.processID)
    AXUIElementSetMessagingTimeout(app, 0.35)
    let items = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    let bounds = w.frame
    let matches = items.filter { item in
        guard let r = rect(item) else { return false }
        return abs(r.minX-bounds.minX)<2 && abs(r.minY-bounds.minY)<2 &&
               abs(r.width-bounds.width)<2 && abs(r.height-bounds.height)<2
    }
    let title = w.title ?? ""
    let candidates = title.isEmpty ? matches : matches.filter { str($0,kAXTitleAttribute) == title }
    guard candidates.count == 1 else { throw ControlError("이 창의 손쉬운 사용 요소를 구분할 수 없습니다. 창을 이동하거나 직접 조작해 주세요.") }
    return candidates[0]
}
func actionNames(_ item: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(item, &names) == .success else { return [] }
    return names as? [String] ?? []
}
func matches(_ text: String, _ pattern: String) -> Bool {
    text.range(of: pattern, options: [.regularExpression,.caseInsensitive]) != nil
}
func describe(_ item: AXUIElement, _ path: [Int]) -> Object? {
    let role = str(item,kAXRoleAttribute), subrole = str(item,kAXSubroleAttribute)
    guard !role.isEmpty, role != kAXWindowRole, subrole != kAXSecureTextFieldSubrole else { return nil }
    let title = bounded(str(item,kAXTitleAttribute))
    let desc = bounded(str(item,kAXDescriptionAttribute))
    let text = role == kAXStaticTextRole ? bounded(str(item,kAXValueAttribute)) : ""
    let label = [title,desc,text].first(where: {!$0.isEmpty}) ?? ""
    guard !label.isEmpty else { return nil }
    var actions = [String]()
    let enabled = (attribute(item,kAXEnabledAttribute) as? Bool) != false
    let sensitive = matches(label,"삭제|제거|휴지통|발송|전송|구매|결제|송금|주문|예약|게시|업로드|승인|허용|로그인|비밀번호|설치|터미널|콘솔|실행 명령|erase|delete|remove|trash|send|pay|purchase|buy|checkout|submit|publish|upload|authorize|allow|password|install|terminal|command")
    if enabled && !sensitive {
        if subrole == "AXSearchField" {
            var writable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(item,kAXValueAttribute as CFString,&writable) == .success && writable.boolValue { actions.append("search") }
        } else if [kAXButtonRole,kAXRadioButtonRole,kAXCheckBoxRole,kAXSliderRole,kAXIncrementorRole,kAXDisclosureTriangleRole,"AXLink"].contains(role) {
            let available = actionNames(item)
            let navigates = matches(label, "^(?:재생|일시 ?정지|정지|이전|다음|뒤로|앞으로|미리 ?보기|처음|마지막|확대|축소|펼치기|접기|일시 중지|되감기|빨리 감기|play|pause|stop playback|previous|next|go back|go forward|preview|zoom|expand|collapse|rewind|fast forward)(?:$|[\\s(·/,:—-])")
            if available.contains(kAXPressAction) && (navigates || role == kAXDisclosureTriangleRole) { actions.append("press") }
            let position = matches(label,"재생|탐색|타임라인|확대|축소|playback|seek|timeline|zoom")
            if position && available.contains(kAXIncrementAction) { actions.append("increment") }
            if position && available.contains(kAXDecrementAction) { actions.append("decrement") }
        }
    }
    return ["path":path,"role":role,"subrole":subrole,"label":label,"identity":bounded(str(item,kAXIdentifierAttribute)), "actions":actions]
}
func children(_ item: AXUIElement, _ maximum: Int = 100) -> [AXUIElement] {
    var result: CFArray?
    guard AXUIElementCopyAttributeValues(item,kAXChildrenAttribute as CFString,0,maximum,&result) == .success else { return [] }
    return result as? [AXUIElement] ?? []
}
func describeWindow(_ root: AXUIElement) -> [Object] {
    var result = [Object](), stack: [(AXUIElement,[Int])] = [(root,[])]
    var count = 0
    while let (item,path) = stack.popLast(), count < 450, result.count < 100 {
        count += 1
        if let detail = describe(item,path) { result.append(detail) }
        if path.count >= 12 || str(item,kAXSubroleAttribute) == kAXSecureTextFieldSubrole { continue }
        let childList = children(item)
        for (index,child) in childList.enumerated().reversed() { stack.append((child,path+[index])) }
    }
    return result
}
func perform(_ request: Object, root: AXUIElement, bounds: CGRect) throws -> Object {
    guard let expected = request["element"] as? Object, let path = expected["path"] as? [Int],
          path.count<=12,let kind=request["kind"] as? String else { throw ControlError("새 화면에서 대상을 다시 선택해 주세요.") }
    var element = root
    for index in path {
        let next = children(element)
        guard next.indices.contains(index) else { throw ControlError("창 내용이 바뀌었습니다. 다시 확인해 주세요.") }
        element = next[index]
    }
    guard let now=describe(element,path), ["role","subrole","label","identity"].allSatisfy({(now[$0] as? String) == (expected[$0] as? String)}),
          (now["actions"] as? [String])?.contains(kind) == true else { throw ControlError("동작 대상이 바뀌었습니다. 새 화면을 확인해 주세요.") }
    var result: Object = ["ok":true]
    if let box=rect(element), box.width>0 && box.height>0 && bounds.contains(CGPoint(x:box.midX,y:box.midY)) {
        result["marker"] = ["x":box.midX-bounds.minX,"y":box.midY-bounds.minY,"width":bounds.width,"height":bounds.height]
    }
    let rc: AXError
    switch kind {
    case "search":
        guard let text=request["text"] as? String,text.count<=256,text.unicodeScalars.allSatisfy({!CharacterSet.controlCharacters.contains($0)}) else { throw ControlError("검색어를 확인해 주세요.") }
        rc=AXUIElementSetAttributeValue(element,kAXValueAttribute as CFString,text as CFString)
    case "press": rc=AXUIElementPerformAction(element,kAXPressAction as CFString)
    case "increment": rc=AXUIElementPerformAction(element,kAXIncrementAction as CFString)
    case "decrement": rc=AXUIElementPerformAction(element,kAXDecrementAction as CFString)
    default: throw ControlError("지원하는 동작을 선택해 주세요.")
    }
    guard rc == .success else { throw ControlError("앱이 동작을 처리하지 못했습니다. 창 상태를 다시 확인해 주세요.") }
    return result
}
@main struct MacControl {
    @MainActor static func main() async {
        // Initialize AppKit's WindowServer connection before the ScreenCaptureKit callback.
        let helper = NSApplication.shared
        helper.setActivationPolicy(.prohibited)
        do {
            let input=FileHandle.standardInput.readDataToEndOfFile()
            guard let req = try JSONSerialization.jsonObject(with:input) as? Object,
                  let command=req["command"] as? String else { throw ControlError("올바른 창 요청이 필요합니다.") }
            switch command {
            case "status": send(permissionState()); return
            case "permissions":
                guard let permission=req["permission"] as? String,["screenRecording","accessibility"].contains(permission) else { throw ControlError("권한 종류를 확인해 주세요.") }
                let pane = permission == "screenRecording" ? "Privacy_ScreenCapture" : "Privacy_Accessibility"
                let url = URL(string:"x-apple.systempreferences:com.apple.preference.security?"+pane)!
                _ = NSWorkspace.shared.open(url)
                if permission == "screenRecording" { _ = CGRequestScreenCaptureAccess() }
                else { _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String:true] as CFDictionary) }
                send(permissionState()); return
            case "windows":
                send(["windows":try await shareable().prefix(250).map(meta)]); return
            default: break
            }
            let w=try await selected(req)
            if command == "validate" { send(meta(w));return }
            if command == "frame" {
                let filter=SCContentFilter(desktopIndependentWindow:w)
                let config=SCStreamConfiguration()
                let scale=min(1.5,1280/max(w.frame.width,1),900/max(w.frame.height,1))
                config.width=max(1,Int(w.frame.width*scale));config.height=max(1,Int(w.frame.height*scale))
                config.ignoreShadowsSingleWindow=true
                config.showsCursor=true
                let image=try await SCScreenshotManager.captureImage(contentFilter:filter,configuration:config)
                let data=NSMutableData()
                guard let output=CGImageDestinationCreateWithData(data,UTType.jpeg.identifier as CFString,1,nil) else { throw ControlError("창 사진을 만들지 못했습니다.") }
                CGImageDestinationAddImage(output,image,[kCGImageDestinationLossyCompressionQuality:0.7] as CFDictionary)
                guard CGImageDestinationFinalize(output) else { throw ControlError("창 사진을 저장하지 못했습니다.") }
                send(["jpeg":data.base64EncodedString(options:[]),"width":w.frame.width,"height":w.frame.height]);return
            }
            let ax=try windowAX(w)
            switch command {
            case "observe": send(["title":bounded(w.title ?? ""),"elements":describeWindow(ax)])
            case "act": send(try perform(req,root:ax,bounds:w.frame))
            case "raise":
                let app=NSRunningApplication(processIdentifier:w.owningApplication!.processID)
                _ = app?.activate(options:[])
                _ = AXUIElementPerformAction(ax,kAXRaiseAction as CFString)
                send(["ok":true])
            default: throw ControlError("지원하지 않는 창 요청입니다.")
            }
        } catch {
            let message=(error as? ControlError)?.message ?? "Mac 창 작업을 마치지 못했습니다. 창과 화면 기록 권한을 확인해 주세요."
            send(["error":message])
            exit(1)
        }
    }
}
