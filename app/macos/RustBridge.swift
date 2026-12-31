import Foundation

/// Swift wrapper around the C-ABI exported by `libseamux_app.a` (`seamux_ffi.h`).
///
/// Designed so both the existing `WKWebView` shell (`WebShell`) and future
/// native SwiftUI/AppKit views (Chat, Dock) can invoke Rust commands and
/// subscribe to live Rust events over the same bridge.
final class RustBridge: @unchecked Sendable {
    static let shared = RustBridge()

    struct SchemeReply {
        let status: UInt16
        let contentType: String
        let headers: [(String, String)]
        let body: Data
    }

    struct HotkeyEntry {
        let accel: String
        let label: String
    }

    struct HotkeyConfig {
        let toggle: [HotkeyEntry]
        let search: HotkeyEntry
    }

    private let lock = NSLock()
    private var nextReqId: UInt64 = 1
    private var pendingInvokes: [UInt64: (Bool, String) -> Void] = [:]
    private var pendingSchemes: [UInt64: (SchemeReply) -> Void] = [:]
    private var eventSubscribers: [UUID: (String, String) -> Void] = [:]
    private var channelHandler: ((UInt64, Bool, Data) -> Bool)?
    private var channelEndHandler: ((UInt64) -> Void)?
    private var hostOpHandler: ((String, String) -> String?)?
    private var started = false

    private init() {}

    func setChannelHandler(_ handler: @escaping (UInt64, Bool, Data) -> Bool) {
        lock.lock()
        channelHandler = handler
        lock.unlock()
    }

    func setChannelEndHandler(_ handler: @escaping (UInt64) -> Void) {
        lock.lock()
        channelEndHandler = handler
        lock.unlock()
    }

    func setHostOpHandler(_ handler: @escaping (String, String) -> String?) {
        lock.lock()
        hostOpHandler = handler
        lock.unlock()
    }

    @discardableResult
    func subscribeEvents(_ handler: @escaping (String, String) -> Void) -> UUID {
        let id = UUID()
        lock.lock()
        eventSubscribers[id] = handler
        lock.unlock()
        return id
    }

    func unsubscribeEvents(_ id: UUID) {
        lock.lock()
        eventSubscribers.removeValue(forKey: id)
        lock.unlock()
    }

    func start() {
        lock.lock()
        if started {
            lock.unlock()
            return
        }
        started = true
        lock.unlock()

        let callbacks = SeamuxCallbacks(
            on_event: { eventPtr, payloadPtr in
                let event = eventPtr.map { String(cString: $0) } ?? ""
                let payload = payloadPtr.map { String(cString: $0) } ?? "null"
                RustBridge.shared.dispatchEvent(event: event, payloadJson: payload)
            },
            on_channel: { channelId, isBinary, dataPtr, len in
                let data: Data
                if let ptr = dataPtr, len > 0 {
                    data = Data(bytes: ptr, count: len)
                } else {
                    data = Data()
                }
                return RustBridge.shared.dispatchChannel(id: channelId, isBinary: isBinary, data: data)
            },
            on_channel_end: { channelId in
                RustBridge.shared.dispatchChannelEnd(id: channelId)
            },
            on_invoke_reply: { reqId, ok, jsonPtr in
                let json = jsonPtr.map { String(cString: $0) } ?? "null"
                RustBridge.shared.completeInvoke(reqId: reqId, ok: ok, json: json)
            },
            on_scheme_reply: { reqId, status, contentTypePtr, headersJsonPtr, bodyPtr, bodyLen in
                let ct = contentTypePtr.map { String(cString: $0) } ?? "application/octet-stream"
                let hdrJson = headersJsonPtr.map { String(cString: $0) } ?? "[]"
                var headers: [(String, String)] = []
                if let hdrData = hdrJson.data(using: .utf8),
                   let raw = try? JSONSerialization.jsonObject(with: hdrData) as? [[String]] {
                    headers = raw.compactMap { pair in
                        pair.count >= 2 ? (pair[0], pair[1]) : nil
                    }
                }
                let body: Data
                if let ptr = bodyPtr, bodyLen > 0 {
                    body = Data(bytes: ptr, count: bodyLen)
                } else {
                    body = Data()
                }
                RustBridge.shared.completeScheme(
                    reqId: reqId,
                    reply: SchemeReply(status: status, contentType: ct, headers: headers, body: body)
                )
            },
            on_host_op: { opPtr, argPtr in
                let op = opPtr.map { String(cString: $0) } ?? ""
                let arg = argPtr.map { String(cString: $0) } ?? "{}"
                guard let result = RustBridge.shared.dispatchHostOp(op: op, argJson: arg) else {
                    return nil
                }
                return strdup(result)
            }
        )
        seamux_start(callbacks)
    }

    func invoke(cmd: String, argsJson: String, completion: @escaping (Bool, String) -> Void) {
        lock.lock()
        let reqId = nextReqId
        nextReqId &+= 1
        pendingInvokes[reqId] = completion
        lock.unlock()

        cmd.withCString { cCmd in
            argsJson.withCString { cArgs in
                seamux_invoke(reqId, cCmd, cArgs)
            }
        }
    }

    func scheme(scheme: String, url: String, rangeHeader: String?, completion: @escaping (SchemeReply) -> Void) {
        lock.lock()
        let reqId = nextReqId
        nextReqId &+= 1
        pendingSchemes[reqId] = completion
        lock.unlock()

        scheme.withCString { cScheme in
            url.withCString { cUrl in
                (rangeHeader ?? "").withCString { cRange in
                    seamux_scheme(reqId, cScheme, cUrl, cRange)
                }
            }
        }
    }

    func emit(event: String, payloadJson: String = "null") {
        event.withCString { cEv in
            payloadJson.withCString { cPl in
                seamux_emit(cEv, cPl)
            }
        }
    }

    func setActivity(seen: Bool, focused: Bool) {
        seamux_set_activity(seen, focused)
    }

    func openUrl(_ url: String) {
        url.withCString { seamux_open_url($0) }
    }

    func notifyAction(id: Int32?, action: String) {
        action.withCString { cAct in
            seamux_notify_action(id ?? 0, id != nil, cAct)
        }
    }

    func focusCheck(
        frontBundleId: String?,
        ours: Bool,
        visible: Bool,
        pointerOver: Bool,
        clickedElsewhere: Bool,
        modifier: Bool
    ) -> Bool {
        (frontBundleId ?? "").withCString { cFront in
            seamux_focus_check(cFront, ours, visible, pointerOver, clickedElsewhere, modifier)
        }
    }

    func focusLogHid(by: String) {
        by.withCString { seamux_focus_log_hid($0) }
    }

    func allowFocusAway() {
        seamux_allow_focus_away()
    }

    func hotkeys() -> HotkeyConfig {
        let fallback = HotkeyConfig(
            toggle: [
                HotkeyEntry(accel: "Alt+Space", label: "⌥Space"),
                HotkeyEntry(accel: "Control+Alt+Space", label: "⌃⌥Space"),
            ],
            search: HotkeyEntry(accel: "Alt+Shift+Space", label: "⌥⇧Space")
        )
        guard let ptr = seamux_hotkeys_json() else { return fallback }
        defer { seamux_free_string(ptr) }
        let json = String(cString: ptr)
        guard let data = json.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return fallback
        }
        let toggles: [HotkeyEntry] = (obj["toggle"] as? [[String: Any]] ?? []).compactMap { item in
            guard let accel = item["accel"] as? String,
                  let label = item["label"] as? String else { return nil }
            return HotkeyEntry(accel: accel, label: label)
        }
        let searchObj = obj["search"] as? [String: Any]
        let search: HotkeyEntry
        if let accel = searchObj?["accel"] as? String,
           let label = searchObj?["label"] as? String {
            search = HotkeyEntry(accel: accel, label: label)
        } else {
            search = fallback.search
        }
        return HotkeyConfig(toggle: toggles.isEmpty ? fallback.toggle : toggles, search: search)
    }

    func sheetKeys() -> [(String, String)] {
        guard let ptr = seamux_sheet_keys_json() else { return [] }
        defer { seamux_free_string(ptr) }
        let json = String(cString: ptr)
        guard let data = json.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [[String]] else {
            return []
        }
        return raw.compactMap { pair in
            pair.count >= 2 ? (pair[0], pair[1]) : nil
        }
    }

    func isInspector() -> Bool {
        seamux_is_inspector()
    }

    func didWake() {
        seamux_did_wake()
    }

    func shutdown() {
        seamux_shutdown()
    }

    // MARK: - Internal dispatch from C callbacks

    private func dispatchEvent(event: String, payloadJson: String) {
        lock.lock()
        let subs = Array(eventSubscribers.values)
        lock.unlock()
        for sub in subs {
            sub(event, payloadJson)
        }
    }

    private func dispatchChannel(id: UInt64, isBinary: Bool, data: Data) -> Bool {
        lock.lock()
        let handler = channelHandler
        lock.unlock()
        return handler?(id, isBinary, data) ?? false
    }

    private func dispatchChannelEnd(id: UInt64) {
        lock.lock()
        let handler = channelEndHandler
        lock.unlock()
        handler?(id)
    }

    private func completeInvoke(reqId: UInt64, ok: Bool, json: String) {
        lock.lock()
        let cb = pendingInvokes.removeValue(forKey: reqId)
        lock.unlock()
        cb?(ok, json)
    }

    private func completeScheme(reqId: UInt64, reply: SchemeReply) {
        lock.lock()
        let cb = pendingSchemes.removeValue(forKey: reqId)
        lock.unlock()
        cb?(reply)
    }

    private func dispatchHostOp(op: String, argJson: String) -> String? {
        lock.lock()
        let handler = hostOpHandler
        lock.unlock()
        return handler?(op, argJson)
    }
}
