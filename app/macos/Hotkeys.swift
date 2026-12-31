import AppKit
import Darwin

/// Manages the 3 global summon/search hotkeys (`⌥Space`, `⌃⌥Space`, `⌥⇧Space`)
/// and the in-window `sheet_keys()` shortcuts from `shell.rs`.
///
/// Global hotkeys resolve `RegisterEventHotKey` / `InstallEventHandler`
/// dynamically via `dlsym(RTLD_DEFAULT, ...)` from HIToolbox (already loaded
/// transitively by AppKit), avoiding any direct link against `Carbon.framework`
/// and requiring zero Accessibility permissions.
final class HotkeyManager {
    private typealias EventHandlerProc = @convention(c) (
        UnsafeMutableRawPointer?,
        UnsafeMutableRawPointer?,
        UnsafeMutableRawPointer?
    ) -> OSStatus

    private typealias GetAppEventTargetFn = @convention(c) () -> UnsafeMutableRawPointer?
    private typealias InstallEventHandlerFn = @convention(c) (
        UnsafeMutableRawPointer?,
        EventHandlerProc?,
        UInt,
        UnsafePointer<SeamuxEventTypeSpec>?,
        UnsafeMutableRawPointer?,
        UnsafeMutablePointer<UnsafeMutableRawPointer?>?
    ) -> OSStatus
    private typealias RegisterEventHotKeyFn = @convention(c) (
        UInt32,
        UInt32,
        SeamuxEventHotKeyID,
        UnsafeMutableRawPointer?,
        UInt32,
        UnsafeMutablePointer<UnsafeMutableRawPointer?>?
    ) -> OSStatus
    private typealias GetEventParameterFn = @convention(c) (
        UnsafeMutableRawPointer?,
        UInt32,
        UInt32,
        UnsafeMutablePointer<UInt32>?,
        Int,
        UnsafeMutablePointer<Int>?,
        UnsafeMutableRawPointer?
    ) -> OSStatus

    private static let kEventClassKeyboard: UInt32 = 0x6B657962 // 'keyb'
    private static let kEventHotKeyPressed: UInt32 = 5
    private static let kEventParamDirectObject: UInt32 = 0x2D2D2D2D // '----'
    private static let typeEventHotKeyID: UInt32 = 0x686B6964 // 'hkid'
    private static let signatureRGTA: UInt32 = 0x52475441 // 'RGTA'

    private static let kVKSpace: UInt32 = 0x31
    private static let cmdMod: UInt32 = 0x0100
    private static let shiftMod: UInt32 = 0x0200
    private static let optionMod: UInt32 = 0x0800
    private static let controlMod: UInt32 = 0x1000

    private static var getEventParamFn: GetEventParameterFn?
    private static weak var activeManager: HotkeyManager?

    private struct SheetBinding {
        let modifiers: NSEvent.ModifierFlags
        let key: String
        let name: String
    }

    private let onToggle: () -> Void
    private let onSearch: () -> Void
    private let sheetBindings: [SheetBinding]
    private var localKeyMonitor: Any?
    private var hotKeyRefs: [UnsafeMutableRawPointer?] = []
    private var searchHotKeyId: UInt32 = 0
    private var handlerRef: UnsafeMutableRawPointer?

    init(
        hotkeys: RustBridge.HotkeyConfig,
        sheetKeys: [(String, String)],
        onToggle: @escaping () -> Void,
        onSearch: @escaping () -> Void
    ) {
        self.onToggle = onToggle
        self.onSearch = onSearch
        self.sheetBindings = sheetKeys.compactMap { Self.parseSheetBinding(accel: $0.0, name: $0.1) }
        Self.activeManager = self
        registerGlobalHotkeys(config: hotkeys)
        installLocalKeyMonitor()
    }

    deinit {
        if let m = localKeyMonitor {
            NSEvent.removeMonitor(m)
        }
    }

    // MARK: - Global Hotkeys (dynamic HIToolbox, zero Carbon.framework link)

    private func registerGlobalHotkeys(config: RustBridge.HotkeyConfig) {
        let hitoolboxPath = "/System/Library/Frameworks/Carbon.framework/Versions/A/Frameworks/HIToolbox.framework/HIToolbox"
        guard let handle = dlopen(hitoolboxPath, RTLD_LAZY) else {
            fputs("seamux-app: failed to dlopen HIToolbox for global hotkeys\n", stderr)
            return
        }
        guard let pTarget = dlsym(handle, "GetApplicationEventTarget"),
              let pInstall = dlsym(handle, "InstallEventHandler"),
              let pRegister = dlsym(handle, "RegisterEventHotKey"),
              let pGetParam = dlsym(handle, "GetEventParameter") else {
            fputs("seamux-app: missing HIToolbox hotkey symbols\n", stderr)
            return
        }
        let getTarget = unsafeBitCast(pTarget, to: GetAppEventTargetFn.self)
        let installHandler = unsafeBitCast(pInstall, to: InstallEventHandlerFn.self)
        let registerHotKey = unsafeBitCast(pRegister, to: RegisterEventHotKeyFn.self)
        Self.getEventParamFn = unsafeBitCast(pGetParam, to: GetEventParameterFn.self)

        guard let target = getTarget() else { return }

        var spec = SeamuxEventTypeSpec(
            eventClass: Self.kEventClassKeyboard,
            eventKind: Self.kEventHotKeyPressed
        )
        let callback: EventHandlerProc = { _, event, _ in
            guard let event, let getParam = HotkeyManager.getEventParamFn else { return 0 }
            var hkId = SeamuxEventHotKeyID(signature: 0, id: 0)
            let status = getParam(
                event,
                HotkeyManager.kEventParamDirectObject,
                HotkeyManager.typeEventHotKeyID,
                nil,
                MemoryLayout<SeamuxEventHotKeyID>.size,
                nil,
                &hkId
            )
            if status == 0 && hkId.signature == HotkeyManager.signatureRGTA {
                let id = hkId.id
                DispatchQueue.main.async {
                    guard let mgr = HotkeyManager.activeManager else { return }
                    if id == mgr.searchHotKeyId {
                        mgr.onSearch()
                    } else {
                        mgr.onToggle()
                    }
                }
            }
            return 0
        }

        _ = installHandler(target, callback, 1, &spec, nil, &handlerRef)

        var nextId: UInt32 = 1
        for entry in config.toggle {
            guard let (keyCode, mods) = Self.parseGlobalAccel(entry.accel) else { continue }
            var ref: UnsafeMutableRawPointer?
            let hk = SeamuxEventHotKeyID(signature: Self.signatureRGTA, id: nextId)
            if registerHotKey(keyCode, mods, hk, target, 0, &ref) == 0 {
                hotKeyRefs.append(ref)
            }
            nextId += 1
        }
        if let (keyCode, mods) = Self.parseGlobalAccel(config.search.accel) {
            searchHotKeyId = nextId
            var ref: UnsafeMutableRawPointer?
            let hk = SeamuxEventHotKeyID(signature: Self.signatureRGTA, id: nextId)
            if registerHotKey(keyCode, mods, hk, target, 0, &ref) == 0 {
                hotKeyRefs.append(ref)
            }
        }
    }

    private static func parseGlobalAccel(_ accel: String) -> (UInt32, UInt32)? {
        let parts = accel.split(separator: "+").map { String($0) }
        guard let rawKey = parts.last else { return nil }
        var mods: UInt32 = 0
        for token in parts.dropLast() {
            switch token.lowercased() {
            case "cmd", "command", "super", "commandorcontrol", "cmdorctrl":
                mods |= cmdMod
            case "shift":
                mods |= shiftMod
            case "alt", "option":
                mods |= optionMod
            case "ctrl", "control":
                mods |= controlMod
            default:
                break
            }
        }
        let keyCode: UInt32
        switch rawKey.lowercased() {
        case "space": keyCode = kVKSpace
        default: return nil
        }
        return (keyCode, mods)
    }

    // MARK: - In-Window Sheet Shortcuts (NSEvent local monitor)

    private func installLocalKeyMonitor() {
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            let mods = event.modifierFlags.intersection([.command, .shift, .option, .control])
            guard !mods.isEmpty else { return event }
            let key = Self.normalizedEventKey(event)
            for binding in self.sheetBindings {
                if binding.modifiers == mods && binding.key == key {
                    let payload = "\"\(binding.name)\""
                    RustBridge.shared.emit(event: "sheet:key", payloadJson: payload)
                    return nil
                }
            }
            return event
        }
    }

    private static func normalizedEventKey(_ event: NSEvent) -> String {
        switch event.keyCode {
        case 33: return "["
        case 30: return "]"
        case 42: return "\\"
        case 50: return "`"
        case 43: return ","
        case 44: return "/"
        case 47: return "."
        case 27: return "-"
        case 24: return "="
        case 36: return "enter"
        case 53: return "escape"
        case 48: return "tab"
        case 49: return "space"
        case 123: return "arrowleft"
        case 124: return "arrowright"
        case 125: return "arrowdown"
        case 126: return "arrowup"
        default:
            return (event.charactersIgnoringModifiers ?? "").lowercased()
        }
    }

    private static func parseSheetBinding(accel: String, name: String) -> SheetBinding? {
        let parts = accel.split(separator: "+").map { String($0) }
        guard let rawKey = parts.last else { return nil }
        var mods: NSEvent.ModifierFlags = []
        for token in parts.dropLast() {
            switch token.lowercased() {
            case "cmd", "command", "super", "commandorcontrol", "cmdorctrl":
                mods.insert(.command)
            case "shift":
                mods.insert(.shift)
            case "alt", "option":
                mods.insert(.option)
            case "ctrl", "control":
                mods.insert(.control)
            default:
                break
            }
        }
        let lower = rawKey.lowercased()
        let key: String
        switch lower {
        case "bracketleft": key = "["
        case "bracketright": key = "]"
        case "backslash": key = "\\"
        case "backquote": key = "`"
        case "comma": key = ","
        case "slash": key = "/"
        case "period": key = "."
        case "minus": key = "-"
        case "equal": key = "="
        default:
            if lower.hasPrefix("key") && lower.count == 4 {
                key = String(lower.dropFirst(3))
            } else if lower.hasPrefix("digit") && lower.count == 6 {
                key = String(lower.dropFirst(5))
            } else {
                key = lower
            }
        }
        return SheetBinding(modifiers: mods, key: key, name: name)
    }
}
