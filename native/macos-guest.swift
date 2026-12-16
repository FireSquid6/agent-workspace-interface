import AppKit
import ApplicationServices
import Darwin
import Foundation
import ImageIO

struct Failure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

func requireGuest() throws {
    var size = 0
    guard sysctlbyname("hw.model", nil, &size, nil, 0) == 0, size > 0, size < 1024 else {
        throw Failure("Cannot identify macOS guest hardware")
    }
    var model = [CChar](repeating: 0, count: size)
    let status = model.withUnsafeMutableBytes { sysctlbyname("hw.model", $0.baseAddress, &size, nil, 0) }
    guard status == 0, model.withUnsafeBufferPointer({ String(cString: $0.baseAddress!) }).hasPrefix("VirtualMac"),
          getuid() != 0, CGSessionCopyCurrentDictionary() != nil else {
        throw Failure("ADM guest helper requires a non-root macOS VM GUI session")
    }
}

func printResult(_ result: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: result)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
}

func executable(_ command: String, cwd: URL) throws -> URL {
    let candidates: [URL]
    if command.hasPrefix("/") { candidates = [URL(fileURLWithPath: command)] }
    else if command.contains("/") { candidates = [cwd.appendingPathComponent(command)] }
    else {
        let path = ProcessInfo.processInfo.environment["PATH"] ?? "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        candidates = path.split(separator: ":").filter { $0.hasPrefix("/") }.map {
            URL(fileURLWithPath: String($0), isDirectory: true).appendingPathComponent(command)
        }
    }
    guard let file = candidates.first(where: { FileManager.default.isExecutableFile(atPath: $0.path) }) else {
        throw Failure("Guest command is not executable")
    }
    return file
}

func launch(_ arguments: [String]) throws -> [String: Any] {
    guard arguments.count >= 2, !arguments[1].isEmpty else { throw Failure("Expected cwd and command") }
    let directory = arguments[0]
    guard directory.isEmpty || directory.hasPrefix("/") else { throw Failure("Guest cwd must be absolute") }
    let home = FileManager.default.homeDirectoryForCurrentUser
    let cwd = directory.isEmpty ? home : URL(fileURLWithPath: directory, isDirectory: true)
    let logs = home.appendingPathComponent("Library/Logs/ADM", isDirectory: true)
    try FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let descriptor = open(logs.appendingPathComponent("apps.log").path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0o600)
    guard descriptor >= 0 else { throw Failure("Could not open guest application log") }
    let log = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    let child = Process()
    child.currentDirectoryURL = cwd
    child.executableURL = try executable(arguments[1], cwd: cwd)
    child.arguments = Array(arguments.dropFirst(2))
    child.standardInput = FileHandle.nullDevice
    child.standardOutput = log
    child.standardError = log
    try child.run()
    return ["pid": child.processIdentifier]
}

func screenshot(_ display: CGDirectDisplayID) throws -> [String: Any] {
    guard CGPreflightScreenCaptureAccess(), let image = CGDisplayCreateImage(display) else {
        throw Failure("Guest Screen Recording permission or capture unavailable")
    }
    let png = NSMutableData()
    guard let writer = CGImageDestinationCreateWithData(png as CFMutableData, "public.png" as CFString, 1, nil) else {
        throw Failure("Could not encode guest screenshot")
    }
    CGImageDestinationAddImage(writer, image, nil)
    guard CGImageDestinationFinalize(writer) else { throw Failure("Could not finish guest screenshot") }
    return ["png": png.base64EncodedString()]
}

func click(_ arguments: [String], _ display: CGDirectDisplayID) throws -> [String: Any] {
    let width = CGDisplayPixelsWide(display)
    let height = CGDisplayPixelsHigh(display)
    guard arguments.count == 3, let x = Int(arguments[0]), let y = Int(arguments[1]),
          x >= 0, y >= 0, x < width, y < height else { throw Failure("Invalid guest pixel coordinates") }
    guard CGPreflightPostEventAccess() else { throw Failure("Guest event-posting permission unavailable") }
    let events: (CGMouseButton, CGEventType, CGEventType)
    switch arguments[2] {
    case "left": events = (.left, .leftMouseDown, .leftMouseUp)
    case "right": events = (.right, .rightMouseDown, .rightMouseUp)
    case "middle": events = (.center, .otherMouseDown, .otherMouseUp)
    default: throw Failure("Unsupported mouse button")
    }
    let (button, down, up) = events
    let bounds = CGDisplayBounds(display)
    let point = CGPoint(x: bounds.minX + CGFloat(x) * bounds.width / CGFloat(width),
                        y: bounds.minY + CGFloat(y) * bounds.height / CGFloat(height))
    guard let press = CGEvent(mouseEventSource: nil, mouseType: down, mouseCursorPosition: point, mouseButton: button),
          let release = CGEvent(mouseEventSource: nil, mouseType: up, mouseCursorPosition: point, mouseButton: button) else {
        throw Failure("Could not construct guest pointer events")
    }
    press.setIntegerValueField(.mouseEventClickState, value: 1)
    release.setIntegerValueField(.mouseEventClickState, value: 1)
    press.post(tap: .cghidEventTap)
    release.post(tap: .cghidEventTap)
    return ["ok": true]
}

struct Reference: Codable {
    let pid: Int32
    let launched: Double
    let path: [Int]
    let signature: [String]

    func encode() throws -> String {
        try JSONEncoder().encode(self).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func decode(_ value: String) throws -> Self {
        guard !value.isEmpty, value.count <= 4096,
              value.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { throw Failure("Invalid AX reference") }
        let base = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let encoded = base + String(repeating: "=", count: (4 - base.count % 4) % 4)
        guard let data = Data(base64Encoded: encoded) else { throw Failure("Invalid AX reference") }
        return try JSONDecoder().decode(Self.self, from: data)
    }
}

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, key as CFString, &value) != .success { return nil }
    return value
}

func childElements(_ element: AXUIElement) -> [AXUIElement] {
    (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

func signature(_ element: AXUIElement) -> [String] {
    [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute].map {
        String(((attribute(element, $0) as? String) ?? "").prefix(160))
    }
}

func describe(_ element: AXUIElement, _ ref: Reference) throws -> [String: Any] {
    var settable: DarwinBoolean = false
    let editable = ref.signature[1] != "AXSecureTextField" &&
        AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue
    var actions: CFArray?
    let clickable = AXUIElementCopyActionNames(element, &actions) == .success &&
        ((actions as? [String]) ?? []).contains(kAXPressAction)
    let name = ref.signature[3].isEmpty ? (attribute(element, kAXDescriptionAttribute) as? String ?? "") : ref.signature[3]
    return ["ref": try ref.encode(), "role": ref.signature[0], "name": String(name.prefix(2048)),
            "editable": editable, "clickable": clickable]
}

func snapshot() throws -> [String: Any] {
    var remaining = 192
    var truncated = false
    func visit(_ element: AXUIElement, _ app: NSRunningApplication, _ launched: Double, _ path: [Int]) throws -> [String: Any]? {
        guard remaining > 0, path.count <= 10 else { truncated = true; return nil }
        remaining -= 1
        let ref = Reference(pid: app.processIdentifier, launched: launched, path: path, signature: signature(element))
        var node = try describe(element, ref)
        var children: [[String: Any]] = []
        for (index, child) in childElements(element).enumerated() {
            if let record = try visit(child, app, launched, path + [index]) { children.append(record) }
            if remaining == 0 { truncated = true; break }
        }
        node["children"] = children
        return node
    }
    var nodes: [[String: Any]] = []
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
        guard let launched = app.launchDate?.timeIntervalSince1970 else { continue }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.5)
        if let node = try visit(element, app, launched, []) { nodes.append(node) }
        if remaining == 0 { truncated = true; break }
    }
    return ["nodes": nodes, "truncated": truncated]
}

func accessibility(_ arguments: [String]) throws -> [String: Any] {
    guard AXIsProcessTrusted() else { throw Failure("Guest Accessibility permission unavailable") }
    guard let action = arguments.first else { throw Failure("Missing accessibility action") }
    if action == "snapshot" { return try snapshot() }
    guard arguments.count >= 2 else { throw Failure("Missing AX reference") }
    let ref = try Reference.decode(arguments[1])
    guard ref.pid > 0, ref.path.count <= 10, let app = NSRunningApplication(processIdentifier: ref.pid),
          app.activationPolicy == .regular, app.launchDate?.timeIntervalSince1970 == ref.launched else {
        throw Failure("Stale AX reference")
    }
    var element = AXUIElementCreateApplication(ref.pid)
    AXUIElementSetMessagingTimeout(element, 0.5)
    for index in ref.path {
        let children = childElements(element)
        guard children.indices.contains(index) else { throw Failure("Stale AX path") }
        element = children[index]
    }
    // shortcut: stateless tree paths plus fingerprints cannot distinguish identical reordered controls; use a resident AX handle table if needed.
    guard signature(element) == ref.signature else { throw Failure("Stale AX element") }
    let node = try describe(element, ref)
    if action == "inspect" { return node }
    if action == "click", node["clickable"] as? Bool == true,
       AXUIElementPerformAction(element, kAXPressAction as CFString) == .success { return ["ok": true] }
    if action == "fill", arguments.count == 3, node["editable"] as? Bool == true,
       AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, arguments[2] as CFString) == .success { return ["ok": true] }
    throw Failure("AX element does not support the requested action")
}

func run() throws {
    try requireGuest()
    let arguments = Array(CommandLine.arguments.dropFirst())
    let display = CGMainDisplayID()
    guard display != 0 else { throw Failure("No guest main display") }
    let rest = Array(arguments.dropFirst())
    switch arguments.first {
    case "ping": try printResult(["width": CGDisplayPixelsWide(display), "height": CGDisplayPixelsHigh(display),
        "screenshot": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted(), "click": CGPreflightPostEventAccess()])
    case "exec": try printResult(launch(rest))
    case "screenshot": try printResult(screenshot(display))
    case "click": try printResult(click(rest, display))
    case "accessibility": try printResult(accessibility(rest))
    default: throw Failure("Unsupported guest command")
    }
}

do { try run() }
catch {
    FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
    exit(1)
}