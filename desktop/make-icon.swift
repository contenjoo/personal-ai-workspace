// Regenerate the app icon with: swift desktop/make-icon.swift desktop/AppIcon.icns
import AppKit
import Foundation

let output = URL(fileURLWithPath: CommandLine.arguments[1])
let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
let iconset = temp.appendingPathComponent("Workspace.iconset")
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: temp) }

func color(_ r: Int, _ g: Int, _ b: Int) -> NSColor {
    NSColor(srgbRed: CGFloat(r)/255, green: CGFloat(g)/255, blue: CGFloat(b)/255, alpha: 1)
}
func shape(_ points: [(CGFloat, CGFloat)]) -> NSBezierPath {
    let path = NSBezierPath()
    for (i, pair) in points.enumerated() {
        let p = NSPoint(x: pair.0, y: pair.1)
        if i == 0 { path.move(to: p) } else { path.line(to: p) }
    }
    path.close()
    return path
}
func render(_ size: Int) throws -> Data {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
                                  samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.current = context
    context.cgContext.scaleBy(x: CGFloat(size)/1024, y: CGFloat(size)/1024)
    let base = NSBezierPath(roundedRect: NSRect(x: 87, y: 91, width: 850, height: 850), xRadius: 192, yRadius: 192)
    context.cgContext.setShadow(offset: CGSize(width: 0, height: -12), blur: 22, color: NSColor.black.withAlphaComponent(0.28).cgColor)
    color(50, 34, 53).setFill(); base.fill()
    context.cgContext.setShadow(offset: .zero, blur: 0, color: nil)
    NSGradient(starting: color(45, 32, 51), ending: color(94, 58, 86))!.draw(in: base, angle: 72)
    let back = shape([(266,266), (563,332), (563,691), (266,625)])
    NSGradient(starting: color(168, 134, 172), ending: color(217, 188, 217))!.draw(in: back, angle: 92)
    let front = shape([(397,348), (609,395), (745,531), (745,764), (397,687)])
    NSGradient(starting: color(246, 147, 112), ending: color(255, 186, 139))!.draw(in: front, angle: 95)
    let corner = shape([(609,395), (745,531), (609,500)])
    color(235,136,102).setFill(); corner.fill()
    context.flushGraphics()
    return bitmap.representation(using: .png, properties: [:])!
}
for size in [16,32,128,256,512] {
    for scale in [1,2] {
        let filename = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
        try render(size * scale).write(to: iconset.appendingPathComponent(filename))
    }
}
let command = Process()
command.executableURL = URL(fileURLWithPath:"/usr/bin/iconutil")
command.arguments = ["-c","icns",iconset.path,"-o",output.path]
try command.run()
command.waitUntilExit()
exit(command.terminationStatus)
