import AppKit

@main
struct RegattaMain {
    static func main() {
        // Match Rust's subcommand guard: running `seamux-app <subcommand>` fails fast.
        if CommandLine.arguments.count > 1 {
            let arg1 = CommandLine.arguments[1]
            if !arg1.hasPrefix("-") {
                fputs("seamux-app: \"\(arg1)\" is a seamux CLI command; the app does not run it\n", stderr)
                exit(2)
            }
        }

        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var panelController: PanelController?
    private var notificationManager = NotificationManager()
    private var hotkeyManager: HotkeyManager?
    private var statusItem: NSStatusItem?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        installEditMenu()

        let controller = PanelController()
        panelController = controller

        RustBridge.shared.setHostOpHandler { [weak self] op, argJson in
            self?.handleHostOp(op: op, argJson: argJson)
        }

        RustBridge.shared.start()
        controller.start()

        let hotkeys = RustBridge.shared.hotkeys()
        hotkeyManager = HotkeyManager(
            hotkeys: hotkeys,
            sheetKeys: RustBridge.shared.sheetKeys(),
            onToggle: { [weak controller] in
                controller?.toggle(openSearch: false)
            },
            onSearch: { [weak controller] in
                controller?.toggle(openSearch: true)
            }
        )

        installStatusItem(hotkeys: hotkeys)
        controller.show(emitSummoned: true, openSearch: false)

        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleDidWake),
            name: NSWorkspace.didWakeNotification,
            object: nil
        )
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            RustBridge.shared.openUrl(url.absoluteString)
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        panelController?.show(emitSummoned: true, openSearch: false)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        RustBridge.shared.shutdown()
    }

    // MARK: - Host operations called synchronously from Rust

    private func handleHostOp(op: String, argJson: String) -> String? {
        switch op {
        case "hide":
            var by = "app"
            if let data = argJson.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let b = obj["by"] as? String {
                by = b
            }
            DispatchQueue.main.async { [weak self] in
                self?.panelController?.hide(by: by, logFocus: false)
            }
            return nil

        case "bring_forward":
            DispatchQueue.main.async { [weak self] in
                self?.panelController?.show(emitSummoned: true, openSearch: false)
            }
            return nil

        case "look":
            return panelController?.snapshot.lookJson()

        case "in_front":
            return (panelController?.snapshot.isInFront() ?? false) ? "true" : "false"

        case "notify_setup":
            DispatchQueue.main.async { [weak self] in
                self?.notificationManager.setup()
            }
            return nil

        case "notify":
            DispatchQueue.main.async { [weak self] in
                self?.notificationManager.post(argJson: argJson)
            }
            return nil

        default:
            return nil
        }
    }

    // MARK: - Menu bar & Edit menu

    private func installStatusItem(hotkeys: RustBridge.HotkeyConfig) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let btn = item.button {
            if let img = NSImage(systemSymbolName: "sailboat.fill", accessibilityDescription: "Regatta") {
                img.isTemplate = true
                btn.image = img
            } else {
                btn.title = "R"
            }
        }
        let menu = NSMenu()
        let toggleLabel = hotkeys.toggle.first?.label ?? "⌥Space"
        let showItem = NSMenuItem(title: "Show Regatta (\(toggleLabel))", action: #selector(menuShow), keyEquivalent: "")
        showItem.target = self
        menu.addItem(showItem)

        let findItem = NSMenuItem(title: "Find (\(hotkeys.search.label))", action: #selector(menuFind), keyEquivalent: "")
        findItem.target = self
        menu.addItem(findItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "Quit Regatta", action: #selector(menuQuit), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        item.menu = menu
        statusItem = item
    }

    /// Standard Edit menu so ⌘C / ⌘V / ⌘X / ⌘A / ⌘Z route into WKWebView inputs.
    private func installEditMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit Regatta", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    @objc private func menuShow() {
        panelController?.toggle(openSearch: false)
    }

    @objc private func menuFind() {
        panelController?.show(emitSummoned: true, openSearch: true)
    }

    @objc private func menuQuit() {
        NSApp.terminate(nil)
    }

    @objc private func handleDidWake() {
        RustBridge.shared.didWake()
    }
}
