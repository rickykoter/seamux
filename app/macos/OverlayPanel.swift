import AppKit

/// Non-activating overlay panel that can still take keyboard focus and join
/// full-screen spaces — replacing the Objective-C runtime class swap used
/// under Tauri.
final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    init(contentRect: NSRect) {
        let style: NSWindow.StyleMask = [
            .titled,
            .closable,
            .miniaturizable,
            .resizable,
            .fullSizeContentView,
            .nonactivatingPanel,
        ]
        super.init(contentRect: contentRect, styleMask: style, backing: .buffered, defer: false)

        title = "Regatta"
        titleVisibility = .hidden
        titlebarAppearsTransparent = true
        isFloatingPanel = false
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        hasShadow = true
        minSize = NSSize(width: 520, height: 320)
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        isMovableByWindowBackground = false
        positionTrafficLights()
    }

    override func layoutIfNeeded() {
        super.layoutIfNeeded()
        positionTrafficLights()
    }

    /// Match the header's traffic-light offset (`x: 14, y: 23` in tauri.conf.json).
    func positionTrafficLights() {
        let buttons: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        let standard = buttons.compactMap { standardWindowButton($0) }
        guard let first = standard.first, let container = first.superview else { return }
        let spacing: CGFloat = 20
        let x0: CGFloat = 14
        let yFromTop: CGFloat = 23
        let y = container.bounds.height - yFromTop - (first.frame.height / 2)
        for (idx, btn) in standard.enumerated() {
            btn.setFrameOrigin(NSPoint(x: x0 + CGFloat(idx) * spacing, y: round(y)))
        }
    }
}

/// Thread-safe snapshot of panel visibility/focus so Rust's synchronous
/// `host_op("look")` and `host_op("in_front")` calls never block on main queue.
final class PanelActivitySnapshot: @unchecked Sendable {
    private let lock = NSLock()
    private var seen = false
    private var focused = false
    private var inFront = false

    func update(seen: Bool, focused: Bool, inFront: Bool) {
        lock.lock()
        self.seen = seen
        self.focused = focused
        self.inFront = inFront
        lock.unlock()
    }

    func lookJson() -> String {
        lock.lock()
        let s = seen
        let f = focused
        lock.unlock()
        return "{\"seen\":\(s ? "true" : "false"),\"focused\":\(f ? "true" : "false")}"
    }

    func isInFront() -> Bool {
        lock.lock()
        let v = inFront
        lock.unlock()
        return v
    }
}

/// Owns the `OverlayPanel`, manages show/hide/toggle, focus-loss policy,
/// display/occlusion notifications, and theme switching.
final class PanelController: NSObject, NSWindowDelegate {
    let panel: OverlayPanel
    let webShell: WebShell
    let snapshot = PanelActivitySnapshot()

    private var ownMouseMonitor: Any?
    private var globalMouseMonitor: Any?
    private var lastOwnClickTime: CFAbsoluteTime = 0
    private var lastOutsideClickTime: CFAbsoluteTime = 0
    private var focusCheckWork: DispatchWorkItem?
    private var hasPositionedOnce = false
    private var lastEmittedSeen: Bool?
    private var lastEmittedFocused: Bool?

    override init() {
        let initialRect = NSRect(x: 0, y: 0, width: 1100, height: 720)
        panel = OverlayPanel(contentRect: initialRect)
        webShell = WebShell()
        super.init()

        panel.delegate = self
        panel.contentView = webShell.webView
        webShell.panelController = self

        installMouseMonitors()
        centerOnScreen(screenUnderPointer())
        hasPositionedOnce = true

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appDidBecomeActive),
            name: NSApplication.didBecomeActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appDidResignActive),
            name: NSApplication.didResignActiveNotification,
            object: nil
        )
    }

    /// Load the UI and emit initial activity after `RustBridge.shared.start()`
    /// has initialized Rust's runtime state.
    func start() {
        webShell.loadApp()
        syncActivity(forceEmit: true)
    }

    deinit {
        if let m = ownMouseMonitor { NSEvent.removeMonitor(m) }
        if let m = globalMouseMonitor { NSEvent.removeMonitor(m) }
    }

    // MARK: - Show / Hide / Toggle

    func toggle(openSearch: Bool = false) {
        if !openSearch && panel.isVisible && panel.isKeyWindow && NSApp.isActive {
            hide(by: "hotkey")
        } else {
            show(emitSummoned: true, openSearch: openSearch)
        }
    }

    func show(emitSummoned: Bool = true, openSearch: Bool = false) {
        focusCheckWork?.cancel()
        focusCheckWork = nil

        let targetScreen = screenUnderPointer()
        if !hasPositionedOnce {
            centerOnScreen(targetScreen)
            hasPositionedOnce = true
        } else if let current = panel.screen, current != targetScreen {
            movePanel(to: targetScreen)
        } else if !panel.isVisible {
            // Keep size/relative placement, clamp onto current pointer screen if off-screen.
            ensureOnScreen(targetScreen)
        }

        webShell.setSuspended(false)
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(webShell.webView)
        panel.positionTrafficLights()

        syncActivity(forceEmit: true)
        if emitSummoned {
            RustBridge.shared.emit(event: "app:summoned", payloadJson: "null")
        }
        if openSearch {
            RustBridge.shared.emit(event: "search:open", payloadJson: "null")
        }
    }

    func hide(by reason: String, logFocus: Bool = true) {
        focusCheckWork?.cancel()
        focusCheckWork = nil
        if logFocus {
            RustBridge.shared.focusLogHid(by: reason)
        }
        panel.orderOut(nil)
        webShell.setSuspended(true)
        snapshot.update(seen: false, focused: false, inFront: false)
        lastEmittedSeen = false
        lastEmittedFocused = false
        RustBridge.shared.setActivity(seen: false, focused: false)
    }

    func setTheme(_ theme: String?) {
        switch theme {
        case "light":
            panel.appearance = NSAppearance(named: .aqua)
        case "dark":
            panel.appearance = NSAppearance(named: .darkAqua)
        default:
            panel.appearance = nil
        }
    }

    func startDragging() {
        if let ev = NSApp.currentEvent {
            panel.performDrag(with: ev)
        }
    }

    func toggleMaximize() {
        panel.zoom(nil)
    }

    func currentMonitorJSON() -> String {
        guard let screen = panel.screen ?? screenUnderPointer() ?? NSScreen.main else {
            return "null"
        }
        let scale = screen.backingScaleFactor
        let f = screen.frame
        let v = screen.visibleFrame
        let obj: [String: Any] = [
            "name": screen.localizedName,
            "scaleFactor": Double(scale),
            "position": ["x": Int((f.origin.x * scale).rounded()), "y": Int((f.origin.y * scale).rounded())],
            "size": ["width": Int((f.size.width * scale).rounded()), "height": Int((f.size.height * scale).rounded())],
            "workArea": [
                "position": ["x": Int((v.origin.x * scale).rounded()), "y": Int((v.origin.y * scale).rounded())],
                "size": ["width": Int((v.size.width * scale).rounded()), "height": Int((v.size.height * scale).rounded())],
            ],
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let str = String(data: data, encoding: .utf8) else {
            return "null"
        }
        return str
    }

    // MARK: - Screen placement

    private func screenUnderPointer() -> NSScreen? {
        let loc = NSEvent.mouseLocation
        return NSScreen.screens.first { NSMouseInRect(loc, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens.first
    }

    private func centerOnScreen(_ screen: NSScreen?) {
        guard let screen else { return }
        let vf = screen.visibleFrame
        let w = min(panel.frame.width, vf.width)
        let h = min(panel.frame.height, vf.height)
        let x = vf.origin.x + (vf.width - w) / 2
        let y = vf.origin.y + (vf.height - h) / 2
        panel.setFrame(NSRect(x: round(x), y: round(y), width: round(w), height: round(h)), display: false)
    }

    private func movePanel(to screen: NSScreen?) {
        guard let screen else { return }
        let vf = screen.visibleFrame
        let w = min(panel.frame.width, vf.width)
        let h = min(panel.frame.height, vf.height)
        let x = vf.origin.x + (vf.width - w) / 2
        let y = vf.origin.y + (vf.height - h) / 2
        panel.setFrame(NSRect(x: round(x), y: round(y), width: round(w), height: round(h)), display: true)
    }

    private func ensureOnScreen(_ screen: NSScreen?) {
        guard let screen else { return }
        let vf = screen.visibleFrame
        if !vf.intersects(panel.frame) {
            movePanel(to: screen)
        }
    }

    // MARK: - Focus-guard & activity

    private func installMouseMonitors() {
        ownMouseMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] ev in
            self?.lastOwnClickTime = CFAbsoluteTimeGetCurrent()
            return ev
        }
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            self?.lastOutsideClickTime = CFAbsoluteTimeGetCurrent()
        }
    }

    private func syncActivity(forceEmit: Bool = false) {
        let visible = panel.isVisible && panel.occlusionState.contains(.visible)
        let focused = visible && panel.isKeyWindow && NSApp.isActive
        let inFront = focused
        snapshot.update(seen: visible, focused: focused, inFront: inFront)
        if forceEmit || lastEmittedSeen != visible || lastEmittedFocused != focused {
            let hadSeen = lastEmittedSeen != nil
            let seenChanged = lastEmittedSeen != visible
            lastEmittedSeen = visible
            lastEmittedFocused = focused
            if hadSeen && seenChanged {
                webShell.setSuspended(!visible)
            }
            RustBridge.shared.setActivity(seen: visible, focused: focused)
        }
    }

    private func scheduleFocusGuard() {
        focusCheckWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.evaluateFocusLoss()
        }
        focusCheckWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(150), execute: work)
    }

    private func evaluateFocusLoss() {
        let visible = panel.isVisible && panel.occlusionState.contains(.visible)
        guard visible, !panel.isKeyWindow else { return }
        let frontApp = NSWorkspace.shared.frontmostApplication
        let frontBundle = frontApp?.bundleIdentifier
        let ours = frontApp?.processIdentifier == ProcessInfo.processInfo.processIdentifier
        let pointerOver = NSMouseInRect(NSEvent.mouseLocation, panel.frame, false)
        let now = CFAbsoluteTimeGetCurrent()
        let clickedElsewhere = (now - lastOutsideClickTime) < 0.6 && (now - lastOwnClickTime) > 0.25
        let mods = NSEvent.modifierFlags
        let modifierHeld = mods.contains(.command) || mods.contains(.option) || mods.contains(.control)

        let shouldTakeBack = RustBridge.shared.focusCheck(
            frontBundleId: frontBundle,
            ours: ours,
            visible: visible,
            pointerOver: pointerOver,
            clickedElsewhere: clickedElsewhere,
            modifier: modifierHeld
        )
        if shouldTakeBack {
            NSApp.activate(ignoringOtherApps: true)
            panel.makeKeyAndOrderFront(nil)
            syncActivity()
        }
    }

    // MARK: - NSWindowDelegate & App Notifications

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        hide(by: "close")
        return false
    }

    func windowDidBecomeKey(_ notification: Notification) {
        focusCheckWork?.cancel()
        focusCheckWork = nil
        panel.positionTrafficLights()
        syncActivity()
        webShell.deliverEvent(name: "tauri://focus", payloadJson: "null")
    }

    func windowDidResignKey(_ notification: Notification) {
        syncActivity()
        webShell.deliverEvent(name: "tauri://blur", payloadJson: "null")
        scheduleFocusGuard()
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        syncActivity()
    }

    func windowDidMove(_ notification: Notification) {
        let scale = panel.backingScaleFactor
        let x = Int((panel.frame.origin.x * scale).rounded())
        let y = Int((panel.frame.origin.y * scale).rounded())
        webShell.deliverEvent(name: "tauri://move", payloadJson: "{\"x\":\(x),\"y\":\(y)}")
    }

    func windowDidResize(_ notification: Notification) {
        panel.positionTrafficLights()
    }

    func windowDidChangeBackingProperties(_ notification: Notification) {
        let scale = panel.backingScaleFactor
        let w = Int((panel.frame.size.width * scale).rounded())
        let h = Int((panel.frame.size.height * scale).rounded())
        let payload = "{\"scaleFactor\":\(Double(scale)),\"size\":{\"width\":\(w),\"height\":\(h)}}"
        webShell.deliverEvent(name: "tauri://scale-change", payloadJson: payload)
    }

    @objc private func appDidBecomeActive() {
        syncActivity()
    }

    @objc private func appDidResignActive() {
        syncActivity()
        scheduleFocusGuard()
    }
}
