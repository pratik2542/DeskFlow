import Foundation
import CoreGraphics
import ApplicationServices

struct InputCmd: Decodable {
    let t: String
    let x: Double?
    let y: Double?
    let btn: Int?
    let drag: Bool?
    let dx: Int32?
    let dy: Int32?
    let code: UInt16?
    let down: Bool?
    let mods: [String]?
    let text: String?
}

let eventSource = CGEventSource(stateID: .hidSystemState)
var activeButtons: Set<Int> = []

func toCGButton(_ btn: Int) -> CGMouseButton {
    switch btn {
    case 1: return .center
    case 2: return .right
    default: return .left
    }
}

func moveEventType(btn: Int?, drag: Bool) -> CGEventType {
    if !drag { return .mouseMoved }
    switch btn ?? 0 {
    case 1: return .otherMouseDragged
    case 2: return .rightMouseDragged
    default: return .leftMouseDragged
    }
}

func downEventType(_ btn: Int) -> CGEventType {
    switch btn {
    case 1: return .otherMouseDown
    case 2: return .rightMouseDown
    default: return .leftMouseDown
    }
}

func upEventType(_ btn: Int) -> CGEventType {
    switch btn {
    case 1: return .otherMouseUp
    case 2: return .rightMouseUp
    default: return .leftMouseUp
    }
}

func modifierFlags(_ mods: [String]?) -> CGEventFlags {
    var flags: CGEventFlags = []
    guard let mods = mods else { return flags }
    for m in mods {
        switch m {
        case "shift": flags.insert(.maskShift)
        case "ctrl": flags.insert(.maskControl)
        case "alt": flags.insert(.maskAlternate)
        case "cmd": flags.insert(.maskCommand)
        default: break
        }
    }
    return flags
}

func postMouseMove(x: Double, y: Double, drag: Bool, btn: Int?) {
    let pt = CGPoint(x: x, y: y)
    let type = moveEventType(btn: btn, drag: drag)
    let cgBtn = toCGButton(btn ?? 0)
    if let ev = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: pt, mouseButton: cgBtn) {
        ev.post(tap: .cghidEventTap)
    }
}

func postMouseClick(x: Double, y: Double, btn: Int, down: Bool, clickCount: Int64 = 1) {
    let pt = CGPoint(x: x, y: y)
    let cgBtn = toCGButton(btn)
    let type = down ? downEventType(btn) : upEventType(btn)
    if down {
        activeButtons.insert(btn)
    } else {
        activeButtons.remove(btn)
    }
    if let ev = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: pt, mouseButton: cgBtn) {
        ev.setIntegerValueField(.mouseEventClickState, value: clickCount)
        ev.post(tap: .cghidEventTap)
    }
}

func postScroll(dx: Int32, dy: Int32) {
    if let ev = CGEvent(scrollWheelEvent2Source: eventSource, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
        ev.post(tap: .cghidEventTap)
    }
}

func postKey(code: UInt16, down: Bool, mods: [String]?) {
    if let ev = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: down) {
        let flags = modifierFlags(mods)
        if !flags.isEmpty {
            ev.flags = flags
        }
        ev.post(tap: .cghidEventTap)
    }
}

func postUnicodeText(_ text: String) {
    let utf16 = Array(text.utf16)
    if let downEv = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: true) {
        downEv.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
        downEv.post(tap: .cghidEventTap)
    }
    if let upEv = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: false) {
        upEv.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
        upEv.post(tap: .cghidEventTap)
    }
}

func releaseAllModifiersAndButtons() {
    let modifierKeys: [UInt16] = [0x37, 0x36, 0x38, 0x3c, 0x3a, 0x3d, 0x3b, 0x3e]
    for code in modifierKeys {
        postKey(code: code, down: false, mods: nil)
    }
    activeButtons.removeAll()
}

// Disable stdout buffering so status responses arrive immediately
setbuf(stdout, nil)

let decoder = JSONDecoder()
while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let cmd = try? decoder.decode(InputCmd.self, from: data) else {
        continue
    }

    switch cmd.t {
    case "check_perm":
        let trusted = AXIsProcessTrusted()
        print("{\"accessibility\":\(trusted)}")
    case "prompt_perm":
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        let trusted = AXIsProcessTrustedWithOptions(opts)
        print("{\"accessibility\":\(trusted)}")
    case "move":
        let x = cmd.x ?? 0
        let y = cmd.y ?? 0
        let drag = cmd.drag ?? !activeButtons.isEmpty
        let btn = cmd.btn ?? activeButtons.first ?? 0
        postMouseMove(x: x, y: y, drag: drag, btn: btn)
    case "down":
        postMouseClick(x: cmd.x ?? 0, y: cmd.y ?? 0, btn: cmd.btn ?? 0, down: true)
    case "up":
        postMouseClick(x: cmd.x ?? 0, y: cmd.y ?? 0, btn: cmd.btn ?? 0, down: false)
    case "wheel":
        postScroll(dx: cmd.dx ?? 0, dy: cmd.dy ?? 0)
    case "key":
        if let code = cmd.code {
            postKey(code: code, down: cmd.down ?? true, mods: cmd.mods)
        }
    case "text":
        if let text = cmd.text, !text.isEmpty {
            postUnicodeText(text)
        }
    case "release_all":
        releaseAllModifiersAndButtons()
    default:
        break
    }
}
