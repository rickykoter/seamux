import AppKit
import WebKit

/// Custom `WKWebView` subclass that intercepts file drags and forwards them as
/// Tauri drag-drop events (`tauri://drag-enter/over/drop/leave`) while passing
/// non-file drags through to WebKit untouched.
final class RegattaWebView: WKWebView {
    weak var shell: WebShell?

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        registerForDraggedTypes([.fileURL])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not supported")
    }

    private func filePaths(from info: NSDraggingInfo) -> [String] {
        guard let urls = info.draggingPasteboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL] else {
            return []
        }
        return urls.filter(\.isFileURL).map(\.path)
    }

    private func physicalPoint(from info: NSDraggingInfo) -> [String: Double] {
        let local = convert(info.draggingLocation, from: nil)
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        let x = Double(local.x * scale)
        // AppKit view coordinates are bottom-left (unless flipped); DOM is top-left.
        let y = isFlipped ? Double(local.y * scale) : Double((bounds.height - local.y) * scale)
        return ["x": x, "y": y]
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        let paths = filePaths(from: sender)
        if !paths.isEmpty {
            shell?.emitDragEvent("tauri://drag-enter", payload: [
                "paths": paths,
                "position": physicalPoint(from: sender),
            ])
            return .copy
        }
        return super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        let paths = filePaths(from: sender)
        if !paths.isEmpty {
            shell?.emitDragEvent("tauri://drag-over", payload: [
                "position": physicalPoint(from: sender),
            ])
            return .copy
        }
        return super.draggingUpdated(sender)
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        shell?.emitDragEvent("tauri://drag-leave", payload: [:])
        super.draggingExited(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let paths = filePaths(from: sender)
        if !paths.isEmpty {
            shell?.emitDragEvent("tauri://drag-drop", payload: [
                "paths": paths,
                "position": physicalPoint(from: sender),
            ])
            return true
        }
        return super.performDragOperation(sender)
    }
}

/// Forwarding proxy registered on `WKWebViewConfiguration` BEFORE `WKWebView`
/// copies its configuration at init time.
private final class WebShellRouter: NSObject, WKURLSchemeHandler, WKScriptMessageHandler {
    weak var shell: WebShell?

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        shell?.webView(webView, start: urlSchemeTask)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        shell?.webView(webView, stop: urlSchemeTask)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        shell?.userContentController(userContentController, didReceive: message)
    }
}

/// Hosts the Regatta UI inside `WKWebView` over `WKURLSchemeHandler` +
/// `WKScriptMessageHandler`, implementing the exact `window.__TAURI_INTERNALS__`
/// contract consumed by `@tauri-apps/api` so all 35 frontend TS modules work
/// unchanged while eliminating Tauri/tao/wry.
final class WebShell: NSObject, WKURLSchemeHandler, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate {
    let webView: RegattaWebView
    weak var panelController: PanelController?

    private let router = WebShellRouter()
    private let taskLock = NSLock()
    private var activeTasks: [ObjectIdentifier: Bool] = [:]
    private var eventSubId: UUID?

    // Hidden-window IPC gating (all accessed exclusively on main queue).
    // While the overlay panel is hidden/occluded, coalesceable snapshot events
    // and ordered channel payloads are buffered in Swift memory instead of
    // handing them to the page and waking `WebKit.WebContent` out of App Nap.
    private var isSuspended = false
    private var pendingEvents: [String: String] = [:]
    private var pendingEventOrder: [String] = []
    private enum PendingChannelOp {
        case data(id: UInt64, isBinary: Bool, payload: Data)
        case end(id: UInt64)
    }
    private var pendingChannelOps: [PendingChannelOp] = []
    private var pendingChannelBytes: Int = 0
    private static let maxPendingChannelBytes = 4 * 1024 * 1024
    private static let immediateEventPrefixes = ["notify:", "tauri://"]
    private static let immediateEvents: Set<String> = [
        "app:activity",
        "app:summoned",
        "search:open",
        "sheet:key",
    ]

    override init() {
        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.mediaTypesRequiringUserActionForPlayback = []

        let ucc = WKUserContentController()
        let shimScript = WKUserScript(
            source: Self.ipcShimJS,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        ucc.addUserScript(shimScript)
        ucc.add(router, name: "regatta")
        config.userContentController = ucc

        for scheme in ["tauri", "regatta", "wakefile", "linkmedia", "regattavisual"] {
            config.setURLSchemeHandler(router, forURLScheme: scheme)
        }

        webView = RegattaWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 720), configuration: config)
        super.init()

        router.shell = self
        webView.shell = self
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 13.3, *) {
            webView.isInspectable = RustBridge.shared.isInspector()
        }

        eventSubId = RustBridge.shared.subscribeEvents { [weak self] name, payloadJson in
            self?.deliverEvent(name: name, payloadJson: payloadJson)
        }

        RustBridge.shared.setChannelHandler { [weak self] id, isBinary, data in
            guard let self else { return false }
            self.deliverChannel(id: id, isBinary: isBinary, data: data)
            return true
        }

        RustBridge.shared.setChannelEndHandler { [weak self] id in
            self?.deliverChannelEnd(id: id)
        }
    }

    deinit {
        if let id = eventSubId {
            RustBridge.shared.unsubscribeEvents(id)
        }
    }

    func loadApp() {
        // Load on `tauri://localhost/` so existing framed plan/review HTML
        // pages (`ancestorOrigins` check), crew-board CSP `frame-ancestors`,
        // and existing WebKit localStorage seamlessly carry over.
        if let url = URL(string: "tauri://localhost/") {
            webView.load(URLRequest(url: url))
        }
    }

    func setSuspended(_ suspended: Bool) {
        let apply = { [weak self] in
            guard let self else { return }
            let wasSuspended = self.isSuspended
            self.isSuspended = suspended
            if #available(macOS 12.0, *) {
                self.webView.setAllMediaPlaybackSuspended(suspended, completionHandler: nil)
            }
            if wasSuspended && !suspended {
                self.flushPendingDeliveries()
            }
        }
        if Thread.isMainThread {
            apply()
        } else {
            DispatchQueue.main.async(execute: apply)
        }
    }

    // MARK: - Event & Channel delivery to JS

    private static func isImmediateEvent(_ name: String) -> Bool {
        if immediateEvents.contains(name) { return true }
        for prefix in immediateEventPrefixes where name.hasPrefix(prefix) {
            return true
        }
        return false
    }

    func deliverEvent(name: String, payloadJson: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.isSuspended && !Self.isImmediateEvent(name) {
                if self.pendingEvents[name] == nil {
                    self.pendingEventOrder.append(name)
                }
                self.pendingEvents[name] = payloadJson
                return
            }
            self.hand([.event(name: name, json: payloadJson)])
        }
    }

    func emitDragEvent(_ name: String, payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        deliverEvent(name: name, payloadJson: json)
    }

    private func deliverChannel(id: UInt64, isBinary: Bool, data: Data) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.isSuspended {
                self.enqueueChannelOp(.data(id: id, isBinary: isBinary, payload: data), byteCount: data.count)
                return
            }
            self.hand([.channel(id: id, isBinary: isBinary, data: data)])
        }
    }

    private func deliverChannelEnd(id: UInt64) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.isSuspended {
                self.enqueueChannelOp(.end(id: id), byteCount: 0)
                return
            }
            self.hand([.channelEnd(id: id)])
        }
    }

    private func enqueueChannelOp(_ op: PendingChannelOp, byteCount: Int) {
        pendingChannelOps.append(op)
        pendingChannelBytes += byteCount
        // Never drop ordered JSON events or channel-end signals; if buffered
        // channel traffic exceeds the memory cap while hidden, drain one
        // lossless batch to keep memory bounded and preserve sequence order.
        if pendingChannelBytes > Self.maxPendingChannelBytes {
            flushPendingChannelOps()
        }
    }

    private func flushPendingDeliveries() {
        var messages: [PageMessage] = []
        for name in pendingEventOrder {
            if let payloadJson = pendingEvents[name] {
                messages.append(.event(name: name, json: payloadJson))
            }
        }
        pendingEvents.removeAll(keepingCapacity: true)
        pendingEventOrder.removeAll(keepingCapacity: true)
        messages += drainPendingChannelOps()
        hand(messages)
    }

    private func flushPendingChannelOps() {
        hand(drainPendingChannelOps())
    }

    private func drainPendingChannelOps() -> [PageMessage] {
        let messages = pendingChannelOps.map { op -> PageMessage in
            switch op {
            case .data(let id, let isBinary, let data):
                return .channel(id: id, isBinary: isBinary, data: data)
            case .end(let id):
                return .channelEnd(id: id)
            }
        }
        pendingChannelOps.removeAll(keepingCapacity: true)
        pendingChannelBytes = 0
        return messages
    }

    /// One thing for the page: what `__REGATTA_TAKE__` in the shim reads, by place.
    private enum PageMessage {
        case reply(id: Int64, ok: Bool, json: String)
        case event(name: String, json: String)
        case channel(id: UInt64, isBinary: Bool, data: Data)
        case channelEnd(id: UInt64)

        var size: Int {
            switch self {
            case .reply(_, _, let json), .event(_, let json): return json.utf8.count
            case .channel(_, _, let data): return data.count
            case .channelEnd: return 0
            }
        }

        var argument: [Any] {
            switch self {
            case .reply(let id, let ok, let json):
                return ["reply", NSNumber(value: id), ok, json]
            case .event(let name, let json):
                return ["event", name, json]
            case .channel(let id, true, let data):
                return ["binary", NSNumber(value: id), data.base64EncodedString()]
            case .channel(let id, false, let data):
                return ["json", NSNumber(value: id), String(data: data, encoding: .utf8) ?? "null"]
            case .channelEnd(let id):
                return ["end", NSNumber(value: id)]
            }
        }
    }

    /// Hand messages to the page, in order, as data for one fixed script. A
    /// payload is never written into the script itself: WebKit keeps the text
    /// of every script it runs, so a chat's history sent that way stayed in
    /// memory long after the chat was left (docs/PERF.md). Main queue only.
    private func hand(_ messages: [PageMessage]) {
        var batch: [[Any]] = []
        var size = 0
        let send = {
            guard !batch.isEmpty else { return }
            self.webView.callAsyncJavaScript(
                "window.__REGATTA_TAKE__ && window.__REGATTA_TAKE__(messages)",
                arguments: ["messages": batch],
                in: nil,
                in: .page,
                completionHandler: nil
            )
            batch = []
            size = 0
        }
        for message in messages {
            // Bounded batches (~256 KB), so the page stays responsive on wake.
            if size + message.size > 262_144 { send() }
            batch.append(message.argument)
            size += message.size
        }
        send()
    }

    private func resolveInvoke(jsId: Int64, ok: Bool, json: String) {
        DispatchQueue.main.async { [weak self] in
            self?.hand([.reply(id: jsId, ok: ok, json: json)])
        }
    }

    // MARK: - WKScriptMessageHandler (JS -> Swift/Rust)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        // Security boundary: only the trusted main app frame on tauri://localhost
        // (or regatta://localhost) may invoke privileged Rust commands; sandboxed
        // visual/plan/review iframes are strictly rejected.
        guard message.frameInfo.isMainFrame,
              let frameUrl = message.frameInfo.request.url,
              let scheme = frameUrl.scheme?.lowercased(),
              (scheme == "tauri" || scheme == "regatta"),
              frameUrl.host?.lowercased() == "localhost" else {
            return
        }
        guard let body = message.body as? [String: Any],
              let cmd = body["cmd"] as? String else {
            return
        }
        let jsId = (body["id"] as? NSNumber)?.int64Value ?? 0
        let argsJson = (body["args"] as? String) ?? "{}"

        // Handle minimal window-plugin commands directly in AppKit.
        if cmd.hasPrefix("plugin:window|") {
            handleWindowPlugin(jsId: jsId, cmd: cmd, argsJson: argsJson)
            return
        }

        RustBridge.shared.invoke(cmd: cmd, argsJson: argsJson) { [weak self] ok, replyJson in
            self?.resolveInvoke(jsId: jsId, ok: ok, json: replyJson)
        }
    }

    private func handleWindowPlugin(jsId: Int64, cmd: String, argsJson: String) {
        switch cmd {
        case "plugin:window|set_theme":
            var theme: String? = nil
            if let data = argsJson.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                theme = obj["value"] as? String ?? obj["theme"] as? String
            }
            panelController?.setTheme(theme)
            resolveInvoke(jsId: jsId, ok: true, json: "null")

        case "plugin:window|current_monitor":
            let json = panelController?.currentMonitorJSON() ?? "null"
            resolveInvoke(jsId: jsId, ok: true, json: json)

        case "plugin:window|start_dragging":
            panelController?.startDragging()
            resolveInvoke(jsId: jsId, ok: true, json: "null")

        case "plugin:window|toggle_maximize":
            panelController?.toggleMaximize()
            resolveInvoke(jsId: jsId, ok: true, json: "null")

        case "plugin:window|hide":
            panelController?.hide(by: "js")
            resolveInvoke(jsId: jsId, ok: true, json: "null")

        case "plugin:window|show":
            panelController?.show(emitSummoned: false, openSearch: false)
            resolveInvoke(jsId: jsId, ok: true, json: "null")

        default:
            resolveInvoke(jsId: jsId, ok: true, json: "null")
        }
    }

    // MARK: - WKURLSchemeHandler

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url, let scheme = url.scheme else {
            urlSchemeTask.didFailWithError(NSError(domain: NSURLErrorDomain, code: NSURLErrorBadURL))
            return
        }
        let taskKey = ObjectIdentifier(urlSchemeTask as AnyObject)
        taskLock.lock()
        activeTasks[taskKey] = true
        taskLock.unlock()

        let rangeHeader = urlSchemeTask.request.value(forHTTPHeaderField: "Range")
        RustBridge.shared.scheme(scheme: scheme, url: url.absoluteString, rangeHeader: rangeHeader) { [weak self] reply in
            DispatchQueue.main.async {
                guard let self else { return }
                self.taskLock.lock()
                let stillActive = self.activeTasks.removeValue(forKey: taskKey) ?? false
                self.taskLock.unlock()
                guard stillActive else { return }

                var headerMap: [String: String] = [:]
                for (k, v) in reply.headers {
                    headerMap[k] = v
                }
                if headerMap["Content-Type"] == nil && headerMap["content-type"] == nil {
                    headerMap["Content-Type"] = reply.contentType
                }
                if headerMap["Content-Length"] == nil && headerMap["content-length"] == nil {
                    headerMap["Content-Length"] = String(reply.body.count)
                }

                let response = HTTPURLResponse(
                    url: url,
                    statusCode: Int(reply.status),
                    httpVersion: "HTTP/1.1",
                    headerFields: headerMap
                ) ?? URLResponse(
                    url: url,
                    mimeType: reply.contentType,
                    expectedContentLength: reply.body.count,
                    textEncodingName: nil
                )
                urlSchemeTask.didReceive(response)
                if !reply.body.isEmpty {
                    urlSchemeTask.didReceive(reply.body)
                }
                urlSchemeTask.didFinish()
            }
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        let taskKey = ObjectIdentifier(urlSchemeTask as AnyObject)
        taskLock.lock()
        activeTasks.removeValue(forKey: taskKey)
        taskLock.unlock()
    }

    // MARK: - WKUIDelegate (replaces dialogs_app.rs)

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Regatta"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.runModal()
        completionHandler()
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Regatta"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Regatta"
        alert.informativeText = prompt
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        if alert.runModal() == .alertFirstButtonReturn {
            completionHandler(input.stringValue)
        } else {
            completionHandler(nil)
        }
    }

    /// Open an external http/https URL in the user's browser while granting a
    /// brief focus-away window so the focus guard does not pull focus back.
    private func openExternalURL(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return
        }
        RustBridge.shared.allowFocusAway()
        NSWorkspace.shared.open(url)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            openExternalURL(url)
        }
        return nil
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = (url.scheme ?? "").lowercased()
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if !isMainFrame {
            decisionHandler(.allow)
            return
        }
        if ["tauri", "regatta", "about", "data", "blob", "wakefile", "linkmedia", "regattavisual"].contains(scheme) {
            decisionHandler(.allow)
            return
        }
        if (scheme == "http" || scheme == "https"),
           let host = url.host?.lowercased(),
           (host == "127.0.0.1" || host == "localhost") {
            decisionHandler(.allow)
            return
        }
        openExternalURL(url)
        decisionHandler(.cancel)
    }

    // MARK: - Helpers

    /// Injected at document start so `@tauri-apps/api` (core, event, window,
    /// webview) runs directly over `window.webkit.messageHandlers.regatta`.
    private static let ipcShimJS: String = """
    (function() {
      if (window.__TAURI_INTERNALS__) return;

      let nextCbId = 1;
      const callbacks = new Map();
      let nextReqId = 1;
      const pending = new Map();
      let nextEventId = 1;
      const listeners = new Map(); // event -> Map<eventId, cbId>
      const channelSeq = new Map(); // channelCbId -> next monotonic index

      function transformCallback(cb, once) {
        const id = nextCbId++;
        callbacks.set(id, { cb: cb || function() {}, once: !!once });
        return id;
      }

      function unregisterCallback(id) {
        callbacks.delete(id);
        channelSeq.delete(id);
      }

      function runCallback(id, data) {
        const entry = callbacks.get(id);
        if (!entry) return;
        if (entry.once) callbacks.delete(id);
        try {
          entry.cb(data);
        } catch (err) {
          queueMicrotask(() => { throw err; });
        }
      }

      function serializeArgs(value) {
        return JSON.stringify(value ?? {}, function(_k, v) {
          if (v && typeof v === 'object' && typeof v.__TAURI_TO_IPC_KEY__ === 'function') {
            return v.__TAURI_TO_IPC_KEY__();
          }
          return v;
        });
      }

      function b64ToArrayBuffer(b64) {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes.buffer;
      }

      function takeReply(reqId, ok, payload) {
        const p = pending.get(reqId);
        if (!p) return;
        pending.delete(reqId);
        if (ok) p.resolve(payload);
        else p.reject(payload);
      }

      function takeEvent(name, payload) {
        const map = listeners.get(name);
        if (!map) return;
        for (const [eventId, cbId] of Array.from(map.entries())) {
          runCallback(cbId, { event: name, id: eventId, payload: payload });
        }
      }

      function takeChannel(channelId, message) {
        const idx = channelSeq.get(channelId) || 0;
        channelSeq.set(channelId, idx + 1);
        runCallback(channelId, { index: idx, message: message });
      }

      function takeChannelEnd(channelId) {
        const idx = channelSeq.get(channelId) || 0;
        channelSeq.delete(channelId);
        runCallback(channelId, { index: idx, end: true });
      }

      // What WebShell.hand sends. One message that cannot be read does not
      // lose the ones after it, and a reply that cannot fails its call.
      window.__REGATTA_TAKE__ = function(messages) {
        for (const m of messages) {
          try {
            if (m[0] === 'reply') {
              let payload;
              try {
                payload = JSON.parse(m[3]);
              } catch (err) {
                takeReply(m[1], false, 'Regatta sent a reply that is not JSON: ' + err);
                continue;
              }
              takeReply(m[1], m[2], payload);
            } else if (m[0] === 'event') takeEvent(m[1], JSON.parse(m[2]));
            else if (m[0] === 'json') takeChannel(m[1], JSON.parse(m[2]));
            else if (m[0] === 'binary') takeChannel(m[1], b64ToArrayBuffer(m[2]));
            else if (m[0] === 'end') takeChannelEnd(m[1]);
          } catch (err) {
            queueMicrotask(() => { throw err; });
          }
        }
      };

      function invoke(cmd, args) {
        if (cmd === 'plugin:event|listen') {
          const event = args && args.event;
          const handler = args && args.handler;
          const eventId = nextEventId++;
          if (event && handler != null) {
            let map = listeners.get(event);
            if (!map) { map = new Map(); listeners.set(event, map); }
            map.set(eventId, handler);
          }
          return Promise.resolve(eventId);
        }
        if (cmd === 'plugin:event|unlisten') {
          const event = args && args.event;
          const eventId = args && args.eventId;
          const map = event && listeners.get(event);
          if (map) {
            const cbId = map.get(eventId);
            map.delete(eventId);
            if (cbId != null) unregisterCallback(cbId);
          }
          return Promise.resolve(null);
        }
        if (cmd === 'plugin:event|emit' || cmd === 'plugin:event|emit_to') {
          if (args && args.event) {
            takeEvent(args.event, args.payload);
          }
          return Promise.resolve(null);
        }
        return new Promise((resolve, reject) => {
          const id = nextReqId++;
          pending.set(id, { resolve, reject });
          try {
            window.webkit.messageHandlers.regatta.postMessage({
              id: id,
              cmd: cmd,
              args: serializeArgs(args),
            });
          } catch (err) {
            pending.delete(id);
            reject(String(err));
          }
        });
      }

      function convertFileSrc(filePath, protocol) {
        const proto = protocol || 'asset';
        return proto + '://localhost/' + encodeURIComponent(filePath || '');
      }

      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: function(event, eventId) {
          const map = listeners.get(event);
          if (!map) return;
          const cbId = map.get(eventId);
          map.delete(eventId);
          if (cbId != null) unregisterCallback(cbId);
        }
      };

      window.__TAURI_INTERNALS__ = {
        invoke: invoke,
        transformCallback: transformCallback,
        unregisterCallback: unregisterCallback,
        runCallback: runCallback,
        convertFileSrc: convertFileSrc,
        metadata: {
          currentWindow: { label: 'main' },
          currentWebview: { windowLabel: 'main', label: 'main' }
        }
      };

      // Support `data-tauri-drag-region` on the window header bar.
      document.addEventListener('mousedown', function(e) {
        if (e.button !== 0 || !(e.target instanceof Element)) return;
        if (!e.target.hasAttribute('data-tauri-drag-region')) return;
        if (e.detail === 2) invoke('plugin:window|toggle_maximize');
        else invoke('plugin:window|start_dragging');
      });
    })();
    """
}
