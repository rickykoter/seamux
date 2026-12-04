//! The overlay shell: one frameless, always-on-top window that a global hotkey
//! shows and hides on every Space, a tray icon, and where the unported pages
//! live (crew-board-intent's own origin, read from its port file).

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// The chat sheet's keys while the window has focus: ⌘E shows the Wake (or
/// goes back), ⌘⇧E goes from the Dock's side column to a full-screen Wake, to
/// the column hidden, and round, ⌘⇧P, ⌘⇧L, ⌘⇧A and ⌘⇧O
/// jump to its plan, review, ask and other tabs (sheetgroups.ts; again
/// steps through that group), ⌃Tab and ⌃⇧Tab step through its tabs, ⌘[ and
/// ⌘] go back and forward in the Dock's column or the Lookout tab, ⌘. moves to the next
/// workspace that needs you (DockView.nextAttention), ⌘K opens session search
/// (palette.ts), ⌘B drops the Bosun down over any view (bosun.ts). A page in a frame keeps
/// keys from the shell, so they are shortcuts rather than key listeners.
/// (⌘J is a native pane's own: its companion shell.)
fn sheet_keys() -> Vec<(Shortcut, &'static str)> {
    [("CmdOrCtrl+KeyE", "wake"), ("CmdOrCtrl+BracketRight", "forward"), ("CmdOrCtrl+BracketLeft", "back"),
     ("Control+Tab", "next"), ("Control+Shift+Tab", "prev"),
     ("CmdOrCtrl+Period", "attention"), ("CmdOrCtrl+KeyK", "search"), ("CmdOrCtrl+Shift+KeyE", "hide"),
     ("CmdOrCtrl+Shift+KeyP", "group:plan"), ("CmdOrCtrl+Shift+KeyL", "group:review"),
     ("CmdOrCtrl+Shift+KeyA", "group:ask"), ("CmdOrCtrl+Shift+KeyO", "group:other"),
     ("CmdOrCtrl+KeyB", "bosun")]
        .iter()
        .filter_map(|(k, n)| k.parse::<Shortcut>().ok().map(|s| (s, *n)))
        .collect()
}

/// The hotkeys, as the global-shortcut plugin spells them and as the tray
/// shows them: Option-Space, the easy one, and Control-Option-Space for when
/// another app (a launcher, a chat app) already holds Option-Space.
pub const HOTKEYS: [(&str, &str); 2] = [("Alt+Space", "⌥Space"), ("Control+Alt+Space", "⌃⌥Space")];

/// The hotkey that brings the app up straight into session search, from any
/// app (palette.ts listens for search:open).
pub const SEARCH_HOTKEY: (&str, &str) = ("Alt+Shift+Space", "⌥⇧Space");

/// Where crew-board-intent writes its port (crew/board/crew-board-intent:60).
fn port_file() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join(".cache/cmux-crew/board-intent.port"))
}

/// The intent server's origin, and whether it answered /health just now.
#[derive(Debug, Serialize, PartialEq)]
pub struct IntentServer {
    pub origin: Option<String>,
    pub up: bool,
    /// Why it is down, for the tab to say.
    pub reason: Option<String>,
}

pub fn parse_port(text: &str) -> Option<u16> {
    text.trim().parse::<u16>().ok().filter(|p| *p > 0)
}

/// A response's status line and Server header, from GET `path` on loopback.
#[derive(Debug, PartialEq)]
pub struct Head {
    pub code: u16,
    pub server: String,
}

/// How long /health may take: it answers at once when the server is up.
pub const HEALTH_WAIT: Duration = Duration::from_millis(800);
/// How long a page may take to start answering: /usage runs ccusage first
/// (about 1.3 s here), so a page gets far longer than /health.
pub const PAGE_WAIT: Duration = Duration::from_secs(20);

/// GET `path` on loopback, waiting at most `wait` for an answer, reading until
/// the headers end (or 8 KB), so a status line split across reads still parses.
pub fn http_head(port: u16, path: &str, wait: Duration) -> Result<Head, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_millis(400)).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(wait)).ok();
    // One write: write! on a stream sends each formatted piece separately.
    let req = format!("GET {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\n\r\n");
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 8192 {
        match s.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            // A read that timed out reports WouldBlock (os error 35 on macOS).
            Err(e) if buf.is_empty() && matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                return Err(format!("no answer within {} s", wait.as_secs_f32()));
            }
            Err(e) if buf.is_empty() => return Err(e.to_string()),
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.split("\r\n");
    let status = lines.next().unwrap_or("");
    let code = status
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse::<u16>().ok())
        .ok_or_else(|| format!("answered {status:?}"))?;
    let server = lines
        .take_while(|l| !l.is_empty())
        .find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("server")).map(|(_, v)| v.trim().to_string()))
        .unwrap_or_default();
    Ok(Head { code, server })
}

/// Both servers (the Python crew-board-intent and port-board's Rust one) name
/// themselves this way; anything else on the port is not the intent server.
pub fn is_intent_server(head: &Head) -> bool {
    head.server.starts_with("crew-board-intent")
}

/// A page's status, but only from the intent server itself.
pub fn http_status(port: u16, path: &str, wait: Duration) -> Result<u16, String> {
    let head = http_head(port, path, wait)?;
    if !is_intent_server(&head) {
        return Err(format!("port {port} is held by {:?}, not crew-board-intent", head.server));
    }
    Ok(head.code)
}

/// /health answering 200 means up.
pub fn health(port: u16) -> Result<(), String> {
    match http_status(port, "/health", HEALTH_WAIT)? {
        200 => Ok(()),
        code => Err(format!("/health answered {code}")),
    }
}

pub fn intent_server_at(port_text: Option<String>) -> IntentServer {
    let Some(text) = port_text else {
        return IntentServer { origin: None, up: false, reason: Some("no port file: crew-board-intent has not started".into()) };
    };
    let Some(port) = parse_port(&text) else {
        return IntentServer { origin: None, up: false, reason: Some(format!("port file holds {:?}", text.trim())) };
    };
    let origin = Some(format!("http://127.0.0.1:{port}"));
    match health(port) {
        Ok(()) => IntentServer { origin, up: true, reason: None },
        Err(e) => IntentServer { origin, up: false, reason: Some(format!("not answering on {port}: {e}")) },
    }
}

/// The intent server on this app's backend, on either backend: started when
/// nothing answers, replaced (a takeover) when what answers reads another
/// backend. At most one start every 15 seconds. True when it started one.
pub fn ensure_intent() -> bool {
    static LAST: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|p| p.into_inner());
    if last.is_some_and(|t| t.elapsed() < Duration::from_secs(15)) {
        return false;
    }
    let kind = seamux_app::backend::kind().name();
    let port = port_file().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| parse_port(&t));
    let takeover = match port.map(|p| (p, health(p))) {
        Some((p, Ok(()))) => match crew_board::server::running_backend(p) {
            Some((_, b)) if b == kind => return false,
            Some((pid, _)) => Some(pid),
            None => return false,
        },
        _ => None,
    };
    *last = Some(std::time::Instant::now());
    match crew_board::server::spawn_server_with(&crate::pane_app::seamux_cli(), takeover, Some(kind)) {
        Ok(mut child) => {
            // A server on the other backend holds the lock for its life and
            // lets go only when it starts its own successor (an upgrade).
            // Ask it to leave: the successor waits up to 15s for the lock.
            if let Some(old) = takeover.filter(|&p| p > 1 && p != std::process::id()) {
                // SAFETY: a signal to the pid the server named on /health.
                unsafe { libc::kill(old as i32, libc::SIGTERM) };
            }
            // Reaped when it exits (it outlives the app as a rule: setsid).
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            true
        }
        Err(e) => {
            eprintln!("seamux: crew-board-intent did not start: {e}");
            false
        }
    }
}

/// The PATH the app's background tools run with: a landing's recipes (cargo
/// for install.sh --app, gh, jq), lookout's listeners and crew-sync. The
/// person's login shell's first, then the app's: an app opened from Finder
/// has launchd's PATH plus node's folder (main.rs adopt_login_path), where
/// none of those live. Only a lookup that worked is kept. A failed one is
/// logged once per reason and asked again after LOGIN_RETRY; until one works,
/// the app's PATH plus the toolchain folders that exist stands in.
pub fn login_path() -> String {
    use std::sync::{Mutex, OnceLock};
    use std::time::Instant;
    #[derive(Default)]
    struct Cache {
        found: Option<String>,
        tried: Option<Instant>,
        told: Option<String>,
    }
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    let cache = CACHE.get_or_init(Mutex::default);
    let app = std::env::var("PATH").unwrap_or_default();
    let ask = {
        let mut c = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(found) = &c.found {
            return found.clone();
        }
        let now = Instant::now();
        let ask = login_due(c.tried, now);
        if ask {
            // Stamped before asking, so a caller meanwhile takes the fallback
            // instead of starting a second shell.
            c.tried = Some(now);
        }
        ask
    };
    if ask {
        let shell = crew_core::py::env_or("SHELL").unwrap_or_else(|| "/bin/zsh".into());
        // An interactive login shell, since asdf and nvm hook in from .zshrc.
        let answer = crew_core::py::run(&shell, &["-ilc", "printf '%s' \"$PATH\""], LOGIN_WAIT);
        let mut c = cache.lock().unwrap_or_else(|e| e.into_inner());
        match read_login(answer) {
            Ok(login) => {
                if c.told.is_some() {
                    eprintln!("seamux: the login shell's PATH answered at last; using it");
                }
                let path = crate::land_watch::join_path(&login, &app);
                c.found = Some(path.clone());
                return path;
            }
            Err(why) => {
                if c.told.as_deref() != Some(why.as_str()) {
                    eprintln!("seamux: no PATH from the login shell {shell} ({why}); using the app's PATH and the usual tool folders, asking again in {}s", LOGIN_RETRY.as_secs());
                    c.told = Some(why);
                }
            }
        }
    }
    fallback_path(&app, &crew_core::py::home(), |d| d.is_dir())
}

/// How long one login shell may take to print its PATH.
const LOGIN_WAIT: Duration = Duration::from_secs(5);
/// How long after a failed lookup the next is asked.
const LOGIN_RETRY: Duration = Duration::from_secs(60);
/// Where the tools a landing needs live when the login shell does not say:
/// rustup's cargo, asdf, Homebrew on either arch, and pip/pipx.
const TOOL_DIRS: [&str; 5] = ["~/.cargo/bin", "~/.asdf/shims", "/opt/homebrew/bin", "/usr/local/bin", "~/.local/bin"];

/// Whether to ask the login shell now: never asked, or the last failed
/// lookup was LOGIN_RETRY ago.
fn login_due(tried: Option<std::time::Instant>, now: std::time::Instant) -> bool {
    tried.is_none_or(|t| now.saturating_duration_since(t) >= LOGIN_RETRY)
}

/// The login shell's PATH from its answer (py::run's: None when it timed out
/// or did not start), or why there is none. The last line, since a shell may
/// print a banner before it.
fn read_login(answer: Option<(i32, String, String)>) -> Result<String, String> {
    match answer {
        None => Err(format!("no answer in {}s", LOGIN_WAIT.as_secs())),
        Some((code, _, err)) if code != 0 => Err(match err.lines().rev().map(str::trim).find(|l| !l.is_empty()) {
            Some(last) => format!("exit {code}: {last}"),
            None => format!("exit {code}"),
        }),
        Some((_, out, _)) => out.lines().last().map(str::trim).filter(|l| !l.is_empty()).map(String::from).ok_or_else(|| "no output".to_string()),
    }
}

/// The PATH while the login shell gives none: the app's, then each of
/// TOOL_DIRS that is a folder (`~/` read as `home`).
fn fallback_path(app: &str, home: &std::path::Path, is_dir: impl Fn(&std::path::Path) -> bool) -> String {
    let dirs: Vec<String> = TOOL_DIRS
        .iter()
        .map(|d| d.strip_prefix("~/").map(|r| home.join(r)).unwrap_or_else(|| PathBuf::from(d)))
        .filter(|d| is_dir(d))
        .map(|d| d.to_string_lossy().into_owned())
        .collect();
    crate::land_watch::join_path(app, &dirs.join(":"))
}

/// The key a plan's scenarios page asks for, to the app's own webview only
/// (the Sheet appends it to a /scenarios/ tab). The building session never
/// gets it: crew's intent server, which any local caller reaches, does not
/// hand it out (crew_board::scenarios).
#[tauri::command]
pub fn scenarios_key(slug: String) -> Result<String, String> {
    crew_board::scenarios::page_key(&slug)
}

#[tauri::command]
pub async fn intent_server() -> IntentServer {
    tauri::async_runtime::spawn_blocking(|| {
        let read = || intent_server_at(port_file().and_then(|p| std::fs::read_to_string(p).ok()));
        let s = read();
        if s.up || !ensure_intent() {
            return s;
        }
        // Started just now: give it a moment to bind and write its port.
        let end = std::time::Instant::now() + Duration::from_secs(4);
        loop {
            std::thread::sleep(Duration::from_millis(250));
            let s = read();
            if s.up || std::time::Instant::now() > end {
                return s;
            }
        }
    })
    .await
    .unwrap_or(IntentServer { origin: None, up: false, reason: Some("check failed".into()) })
}

/// Whether the intent server serves `path` (a tab asks before it frames a page
/// that may not exist yet, such as /board before port-board lands it).
#[tauri::command]
pub async fn intent_page(path: String) -> Result<u16, String> {
    if !path.starts_with('/') || path.contains(char::is_whitespace) {
        return Err(format!("not a path: {path:?}"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let text = port_file().and_then(|p| std::fs::read_to_string(p).ok()).ok_or("no port file")?;
        let port = parse_port(&text).ok_or("bad port file")?;
        http_status(port, &path, PAGE_WAIT)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn hide_overlay<R: Runtime>(window: WebviewWindow<R>) {
    hide(&window, "page");
}

/// A page's companion tab key: plan-<slug>, review-<id> or ask-<id>.
pub fn companion_key(path: &str) -> String {
    // One tab per page: the query (a lookout token) is not part of it.
    let path = path.split(['?', '#']).next().unwrap_or(path);
    let rest = path.trim_start_matches('/');
    let (kind, id) = rest.split_once('/').unwrap_or(("page", rest));
    format!("{kind}-{id}").to_ascii_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '-' }).take(96).collect()
}

/// The intent-server pages the app may hand to cmux: a plan, a review, an
/// ask, a sub-agent's transcript, a run or the runs list, by a plain path
/// (no `..`, no `//`, no scheme, nothing to escape) and an optional query of
/// plain `key=value` pairs (lookout's `?t=`, the runs page's `?back=`).
pub fn cmux_path_ok(path: &str) -> bool {
    let (p, q) = path.split_once('?').unwrap_or((path, ""));
    ["/plan/", "/review/", "/ask/", "/agent/", "/run/", "/runs/"].iter().any(|k| p.starts_with(k) && p.len() > k.len())
        && !p.contains("..")
        && !p.contains("//")
        && p.chars().all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c))
        && q.chars().all(|c| c.is_ascii_alphanumeric() || "-_.=&%/".contains(c))
        && {
            // Checked as the page will read it: %2e%2e is '..', %2F%2F is '//'.
            let d = percent_decoded(q);
            !d.contains("..") && !d.contains("//") && !d.contains("://")
        }
}

/// `s` with each %XX decoded (an invalid escape is kept as written).
fn percent_decoded(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Open an intent-server page in cmux, in `workspace`'s tab group when one
/// is given (the workspace is brought to the front), then hide the app.
#[tauri::command]
pub async fn open_in_cmux<R: Runtime>(window: WebviewWindow<R>, path: String, workspace: Option<String>) -> Result<(), String> {
    if !cmux_path_ok(&path) {
        return Err(format!("not a page cmux opens from here: {path:?}"));
    }
    let ws = workspace.filter(|w| !w.is_empty());
    if let Some(w) = &ws {
        if !cmux::is_uuid(w) {
            return Err(format!("not a workspace UUID: {w:?}"));
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let text = port_file().and_then(|p| std::fs::read_to_string(p).ok()).ok_or("no port file: the intent server has not started")?;
        let port = parse_port(&text).ok_or("bad port file")?;
        let url = format!("http://127.0.0.1:{port}{path}");
        // On the app's tmux there is no cmux: a ⌘-click opens the page in
        // the browser instead.
        if seamux_app::backend::kind() == crew_core::backend::Kind::Tmux {
            return crew_board::companion::open_in_browser(&url).map(|_| ());
        }
        let c = cmux::Cmux::connect().map_err(|e| e.to_string())?;
        // The workspace comes forward first, so its companion is on screen
        // and sized; then the page opens there, focused: the person asked.
        // The person asked for cmux here: it may come forward.
        allow_focus_away();
        if let Some(w) = &ws {
            c.workspace_select(w).map_err(|e| e.to_string())?;
        }
        crew_board::companion::open(&url, &companion_key(&path), ws.as_deref().unwrap_or(""), "", true)?;
        // Counted from when cmux has been asked, however long that took.
        allow_focus_away();
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    hide(&window, "open_in_cmux");
    Ok(())
}

/// Make the window a non-activating panel that joins every Space, including
/// another app's full-screen one. An ordinary NSWindow from an accessory app
/// stays off a full-screen Space even with FullScreenAuxiliary set (seen with
/// cmux full screen: isOnActiveSpace stayed false after orderFrontRegardless);
/// Spotlight-style overlays are NSPanels with the non-activating style.
#[cfg(target_os = "macos")]
fn join_full_screen_spaces<R: Runtime>(w: &WebviewWindow<R>) {
    use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
    use objc2::{sel, ClassType};
    use objc2_app_kit::{NSPanel, NSWindow, NSWindowCollectionBehavior, NSWindowStyleMask};

    /// Like tao's TaoWindow: key and main status follow its `focusable` ivar,
    /// so tao's set_focusable keeps working after the swap.
    extern "C-unwind" fn focusable(this: &AnyObject, _: Sel) -> Bool {
        let cls = this.class();
        match cls.instance_variable(c"focusable") {
            // SAFETY: the ivar is declared Bool on this class.
            Some(ivar) => unsafe { *ivar.load::<Bool>(this) },
            None => Bool::YES,
        }
    }

    /// NSPanel, but carrying TaoWindow's `focusable` ivar at the same offset
    /// (tao reads and writes it by name) and able to take keyboard focus
    /// without a title bar, which the wall's reply box needs.
    fn panel_class() -> &'static AnyClass {
        static CLASS: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
        let ptr = *CLASS.get_or_init(|| {
            let name = c"SeamuxOverlayPanel";
            let cls = AnyClass::get(name).unwrap_or_else(|| {
                let mut b = ClassBuilder::new(name, NSPanel::class()).expect("class name is free");
                b.add_ivar::<Bool>(c"focusable");
                // SAFETY: the signatures match canBecomeKeyWindow/MainWindow.
                unsafe {
                    b.add_method(sel!(canBecomeKeyWindow), focusable as extern "C-unwind" fn(_, _) -> _);
                    b.add_method(sel!(canBecomeMainWindow), focusable as extern "C-unwind" fn(_, _) -> _);
                }
                b.register()
            });
            cls as *const AnyClass as usize
        });
        // SAFETY: a registered class lives for the whole process.
        unsafe { &*(ptr as *const AnyClass) }
    }

    /// The swap is sound only if the instance's storage fits the new class:
    /// same size, and `focusable` at the same offset as on the current class.
    fn layout_matches(current: &AnyClass, panel: &AnyClass) -> bool {
        let off = |c: &AnyClass| c.instance_variable(c"focusable").map(|i| i.offset());
        current.instance_size() == panel.instance_size() && off(current).is_some() && off(current) == off(panel)
    }

    let Some(ptr) = ns_window(w) else { return };
    // SAFETY: Tauri hands back this window's live NSWindow, and setup runs on
    // the main thread.
    let obj: &AnyObject = unsafe { &*(ptr as *const AnyObject) };
    let panel = panel_class();
    if layout_matches(obj.class(), panel) {
        // The content view (the web view in it) comes out for the swap.
        // WebKit observes the window that its view is in, and those
        // observers cannot be removed once the window's class has changed:
        // a video going full screen then aborted the app.
        // SAFETY: the window is live and this is the main thread, as above.
        let win: &NSWindow = unsafe { &*(ptr as *const NSWindow) };
        let content = win.contentView();
        let focused = win.firstResponder();
        win.setContentView(None);
        // SAFETY: checked above that the instance's layout is the panel
        // class's, so tao's ivar stays where tao reads it. This is the
        // swap tauri-nspanel does.
        unsafe {
            objc2::ffi::object_setClass(ptr as *mut AnyObject, panel);
        }
        win.setContentView(content.as_deref());
        // Taking the view out took the keyboard focus off the web view.
        win.makeFirstResponder(focused.as_deref());
    } else {
        eprintln!("seamux: window class layout differs from the panel's; staying a plain window (no full-screen Spaces)");
    }
    let win: &NSWindow = unsafe { &*(ptr as *const NSWindow) };
    win.setStyleMask(win.styleMask() | NSWindowStyleMask::NonactivatingPanel);
    win.setCollectionBehavior(
        win.collectionBehavior()
            | NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary,
    );
}

/// Whether some of the window is on screen: on the Space in front and not
/// covered by other windows. A visible window can sit on another Space (the
/// desktop, while a full-screen app is in front), and a notification click
/// activates the app without raising its window, so focus and "app in front"
/// alone can name a window the person cannot see. The hotkey must bring such
/// a window here, not hide it.
fn seen<R: Runtime>(w: &WebviewWindow<R>) -> bool {
    on_active_space(w) && uncovered(w)
}

/// The window's NSWindow. None under the bridge: MockRuntime hands back a
/// dangling pointer there, and there is no window to act on.
#[cfg(target_os = "macos")]
fn ns_window<R: Runtime>(w: &WebviewWindow<R>) -> Option<*mut std::ffi::c_void> {
    if cfg!(feature = "bridge") {
        return None;
    }
    w.ns_window().ok()
}

/// Whether the window is on the Space in front.
#[cfg(target_os = "macos")]
fn on_active_space<R: Runtime>(w: &WebviewWindow<R>) -> bool {
    let Some(ptr) = ns_window(w) else { return true };
    // SAFETY: as in join_full_screen_spaces; callers run on the main thread.
    let win: &objc2_app_kit::NSWindow = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
    win.isOnActiveSpace()
}

/// Whether some of the window is not covered by other windows.
#[cfg(target_os = "macos")]
fn uncovered<R: Runtime>(w: &WebviewWindow<R>) -> bool {
    let Some(ptr) = ns_window(w) else { return true };
    // SAFETY: as in join_full_screen_spaces; callers run on the main thread.
    let win: &objc2_app_kit::NSWindow = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
    win.occlusionState().contains(objc2_app_kit::NSWindowOcclusionState::Visible)
}

#[cfg(not(target_os = "macos"))]
fn on_active_space<R: Runtime>(_: &WebviewWindow<R>) -> bool {
    true
}

#[cfg(not(target_os = "macos"))]
fn uncovered<R: Runtime>(_: &WebviewWindow<R>) -> bool {
    true
}

/// Whether the window is on the screen the pointer is on.
fn here<R: Runtime>(w: &WebviewWindow<R>) -> bool {
    match (monitor_under_pointer(w), w.current_monitor().ok().flatten()) {
        (Some(p), Some(c)) => p.position() == c.position(),
        _ => true,
    }
}

/// Bring the window forward and make the app the active one. Ordering the
/// window out and in is what makes macOS place it again on the Space and
/// screen in front, but it blinks, so it is done only when the window is
/// hidden or elsewhere. A window that is merely covered is raised in place.
fn bring_forward<R: Runtime>(w: &WebviewWindow<R>) {
    let visible = w.is_visible().unwrap_or(false);
    if !(visible && here(w) && on_active_space(w)) {
        if visible {
            hide(w, "re-place");
        }
        fill_screen(w);
    }
    show(w);
    #[cfg(target_os = "macos")]
    front::activate();
}

fn toggle<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let visible = w.is_visible().unwrap_or(false);
        // The window is not kept above other apps, so a visible one can sit
        // behind them: the hotkey hides it only when it is in front. A panel
        // keeps its key status after another app is clicked, so "in front"
        // also asks macOS which app is.
        let in_front = w.is_focused().unwrap_or(false) && app_in_front();
        // On another screen than the pointer's, it comes here instead.
        if visible && in_front && here(&w) && seen(&w) {
            hide(&w, "hotkey");
        } else {
            bring_forward(&w);
        }
    }
}

/// The monitor the pointer is on. Each monitor's frame is physical, as the
/// pointer is.
fn monitor_under_pointer<R: Runtime>(w: &WebviewWindow<R>) -> Option<tauri::Monitor> {
    let at = w.cursor_position().ok()?;
    w.available_monitors().ok()?.into_iter().find(|m| {
        let (p, s) = (m.position(), m.size());
        at.x >= p.x as f64 && at.y >= p.y as f64 && at.x < p.x as f64 + s.width as f64 && at.y < p.y as f64 + s.height as f64
    })
}

/// Whether this app is the one in front (not only its panel the key window).
fn app_in_front() -> bool {
    #[cfg(target_os = "macos")]
    return front::we_are_front();
    #[cfg(not(target_os = "macos"))]
    true
}

/// The hotkey brings the window up filling the screen under the pointer
/// (its work area: the menu bar and the Dock stay clear). Escape hides it.
fn fill_screen<R: Runtime>(w: &WebviewWindow<R>) {
    let Some(m) = monitor_under_pointer(w).or_else(|| w.current_monitor().ok().flatten()) else { return };
    let area = m.work_area();
    let _ = w.set_position(tauri::Position::Physical(area.position));
    let _ = w.set_size(tauri::Size::Physical(area.size));
}

// ---- cmux stays the backend ---------------------------------------------
// cmux runs the terminals; the app is where the person works. cmux brings
// itself to the front for some of what it is asked (selecting a workspace,
// a browser surface, a notification), from the app or from crew's own
// processes. While the window is up, a cmux that comes forward without the
// person going there is sent back: the window takes the front again.

/// Until when (ms since the epoch) another app may keep the focus: the app's
/// own handoffs (Open in cmux, the Wall's jump, a link opened in the browser
/// or VS Code, the board's PR and checks links) open this for a moment.
static AWAY_ALLOWED_UNTIL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The person asked to go elsewhere (cmux, the browser, VS Code): let the app
/// that comes forward keep the focus for the next 3 s.
pub fn allow_focus_away() {
    AWAY_ALLOWED_UNTIL.store(now_ms() + 3000, std::sync::atomic::Ordering::Relaxed);
}

/// The page opened something outside the app that the app did not open
/// itself (the board's server opens its PR, checks and VS Code links).
#[tauri::command]
pub fn focus_away() {
    allow_focus_away();
}

/// cmux's bundle ids: the release and the nightly.
pub fn is_cmux_bundle(id: &str) -> bool {
    id == "com.cmuxterm.app" || id.starts_with("com.cmuxterm.app.")
}

#[cfg(target_os = "macos")]
mod front {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(source: i32, event_type: u32) -> f64;
    }
    /// kCGEventSourceStateCombinedSessionState, kCGEventFlagsChanged, and
    /// kCGEventLeftMouseDown / kCGEventRightMouseDown.
    const COMBINED: i32 = 0;
    const FLAGS_CHANGED: u32 = 12;
    const LEFT_DOWN: u32 = 1;
    const RIGHT_DOWN: u32 = 3;

    /// When (ms since the epoch) this app last got a mouse click: in its own
    /// page or in a page it frames, as AppKit hands them all to the window.
    static OWN_CLICK_AT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    /// Note every click this app gets. Once, on the main thread, at setup.
    pub fn watch_own_clicks() {
        use objc2_app_kit::{NSEvent, NSEventMask};
        let block = block2::RcBlock::new(|e: std::ptr::NonNull<NSEvent>| -> *mut NSEvent {
            OWN_CLICK_AT.store(super::now_ms(), std::sync::atomic::Ordering::Relaxed);
            e.as_ptr()
        });
        // SAFETY: the handler returns the event it was given, unchanged.
        let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown, &block) };
        // It watches for the whole life of the app.
        std::mem::forget(monitor);
    }

    /// The last click anywhere was this recent, and it was not this app's:
    /// the person clicked another app (cmux, its notification, the Dock).
    pub fn clicked_elsewhere_within(secs: f64) -> bool {
        // SAFETY: CoreGraphics queries with constant arguments.
        let ago = unsafe { CGEventSourceSecondsSinceLastEventType(COMBINED, LEFT_DOWN).min(CGEventSourceSecondsSinceLastEventType(COMBINED, RIGHT_DOWN)) };
        if ago >= secs {
            return false;
        }
        let own_ago_ms = super::now_ms().saturating_sub(OWN_CLICK_AT.load(std::sync::atomic::Ordering::Relaxed));
        // Ours if this app saw a click at about the same moment.
        own_ago_ms as f64 > ago * 1000.0 + 150.0
    }

    /// Make this app the active one, its windows in front.
    pub fn activate() {
        use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
        NSRunningApplication::currentApplication().activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows);
    }

    /// Whether this process is the app in front.
    pub fn we_are_front() -> bool {
        let ws = objc2_app_kit::NSWorkspace::sharedWorkspace();
        ws.frontmostApplication().is_some_and(|a| a.processIdentifier() as u32 == std::process::id())
    }

    /// The frontmost app's bundle id.
    pub fn frontmost() -> Option<String> {
        let ws = objc2_app_kit::NSWorkspace::sharedWorkspace();
        let app = ws.frontmostApplication()?;
        app.bundleIdentifier().map(|s| s.to_string())
    }

    /// A modifier key (Cmd, for Cmd-Tab) went down or up this recently: the
    /// person switched apps by keyboard.
    pub fn modifier_within(secs: f64) -> bool {
        // SAFETY: a CoreGraphics query with constant arguments.
        unsafe { CGEventSourceSecondsSinceLastEventType(COMBINED, FLAGS_CHANGED) < secs }
    }

    /// Whether the pointer is over `win`. The window fills its screen's work
    /// area, so with the pointer on it the person cannot have clicked cmux.
    pub fn pointer_over(win: &objc2_app_kit::NSWindow) -> bool {
        let p = objc2_app_kit::NSEvent::mouseLocation();
        let f = win.frame();
        p.x >= f.origin.x && p.x <= f.origin.x + f.size.width && p.y >= f.origin.y && p.y <= f.origin.y + f.size.height
    }
}

/// What the guard saw a moment after the window lost focus.
// Gathered only on macOS (guard_focus); tested everywhere.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Default, Serialize)]
pub struct Seen {
    /// The frontmost app's bundle id.
    pub front: Option<String>,
    /// This app is the frontmost one (a menu, a sheet of its own).
    pub ours: bool,
    pub visible: bool,
    pub pointer_over: bool,
    pub clicked_elsewhere: bool,
    pub modifier: bool,
    /// The app opened something elsewhere within the last 3 s.
    pub allowed: bool,
    /// How often focus was taken back from this same app in the last 10 s.
    pub taken_lately: usize,
}

/// An app focus was taken back from this many times in TAKEN_WINDOW_MS
/// keeps it the next time: it is activating itself on purpose (a dialog,
/// an updater), and a fight helps no one.
const TAKEN_LIMIT: usize = 2;
const TAKEN_WINDOW_MS: u64 = 10_000;
/// The apps focus was taken back from lately: (bundle id, when).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
static TAKEN: std::sync::Mutex<Vec<(String, u64)>> = std::sync::Mutex::new(Vec::new());

/// How often focus was taken back from `app` lately; with `now_taken`, note
/// one more.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn taken_from(app: &str, now: u64, now_taken: bool) -> usize {
    let mut t = TAKEN.lock().unwrap_or_else(|e| e.into_inner());
    t.retain(|(_, at)| now.saturating_sub(*at) < TAKEN_WINDOW_MS);
    if now_taken {
        t.push((app.to_string(), now));
    }
    t.iter().filter(|(a, _)| a == app).count()
}

/// What the guard did about a lost focus, and why.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    TakeBack,
    Hidden,
    Allowed,
    NoApp,
    Ours,
    /// Taken back from this app TAKEN_LIMIT times already, just now.
    GaveUp,
    PointerAway,
    Modifier,
    ClickedElsewhere,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
/// Whether to take the focus back. Any app that came forward while the
/// pointer stayed on the window, with no click elsewhere and no modifier
/// key, came forward without the person: Finder when nothing else is open,
/// cmux, anything.
pub fn take_back(s: &Seen) -> Verdict {
    if !s.visible {
        return Verdict::Hidden;
    }
    if s.allowed {
        return Verdict::Allowed;
    }
    if s.ours {
        return Verdict::Ours;
    }
    if s.front.is_none() {
        return Verdict::NoApp;
    }
    if !s.pointer_over {
        return Verdict::PointerAway;
    }
    if s.modifier {
        return Verdict::Modifier;
    }
    if s.clicked_elsewhere {
        return Verdict::ClickedElsewhere;
    }
    if s.taken_lately >= TAKEN_LIMIT {
        return Verdict::GaveUp;
    }
    Verdict::TakeBack
}

/// The window lost the focus: if an app took it without being asked, take
/// it back (take_back), and log what was seen either way. Looked at a moment
/// later, once macOS has said who is in front.
fn guard_focus<R: Runtime>(w: &WebviewWindow<R>) {
    #[cfg(target_os = "macos")]
    {
        let w = w.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            let w2 = w.clone();
            let _ = w.run_on_main_thread(move || {
                let Some(ptr) = ns_window(&w2) else { return };
                // SAFETY: as in join_full_screen_spaces; this runs on the main thread.
                let win: &objc2_app_kit::NSWindow = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
                let app = front::frontmost();
                let now = now_ms();
                let seen = Seen {
                    taken_lately: app.as_deref().map_or(0, |a| taken_from(a, now, false)),
                    front: app,
                    ours: front::we_are_front(),
                    visible: w2.is_visible().unwrap_or(false),
                    pointer_over: front::pointer_over(win),
                    // A click on another app or screen, or Cmd-Tab: the person went there.
                    clicked_elsewhere: front::clicked_elsewhere_within(0.6),
                    modifier: front::modifier_within(0.6),
                    allowed: now < AWAY_ALLOWED_UNTIL.load(std::sync::atomic::Ordering::Relaxed),
                };
                let verdict = take_back(&seen);
                crate::focus_log::lost(&seen, verdict);
                if verdict == Verdict::TakeBack {
                    if let Some(a) = &seen.front {
                        taken_from(a, now, true);
                    }
                    win.orderFrontRegardless();
                    let _ = w2.set_focus();
                }
            });
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = w;
}

/// Tauri's hide does not take the window off screen once its class is the
/// panel subclass (seen: hide ran, the window stayed on screen), so order it
/// out directly as well. `by` names who asked, for the focus log.
fn hide<R: Runtime>(w: &WebviewWindow<R>, by: &str) {
    // Under the bridge there is no window to bring, look at or hide.
    if cfg!(feature = "bridge") {
        return;
    }
    crate::focus_log::hid(by);
    tell_seen(w, false);
    let _ = w.hide();
    #[cfg(target_os = "macos")]
    if let Some(ptr) = ns_window(w) {
        // SAFETY: as in join_full_screen_spaces; callers run on the main thread.
        let win: &objc2_app_kit::NSWindow = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
        win.orderOut(None);
    }
}

fn show<R: Runtime>(w: &WebviewWindow<R>) {
    // First, so the feeds are already reading when the page is drawn.
    tell_seen(w, true);
    // Every summon lands on Desk: the page switches when it hears this.
    let _ = w.emit("app:summoned", ());
    // Minimized with the yellow button: showing alone would leave it in the Dock.
    if w.is_minimized().unwrap_or(false) {
        let _ = w.unminimize();
    }
    let _ = w.show();
    #[cfg(target_os = "macos")]
    if let Some(ptr) = ns_window(w) {
        // SAFETY: as in join_full_screen_spaces; callers run on the main thread.
        let win: &objc2_app_kit::NSWindow = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
        // An accessory app is not active when the hotkey fires; this places
        // the window in front on the Space in front anyway.
        win.orderFrontRegardless();
    }
    let _ = w.set_focus();
}

/// Bring the window forward from any thread, as the hotkey does, and never
/// hide it. A notification click is not a key press, so nothing activates
/// the app unless this asks.
pub fn summon<R: Runtime>(app: &AppHandle<R>) {
    // Under the bridge there is no window to bring, look at or hide.
    if cfg!(feature = "bridge") {
        return;
    }
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = a.get_webview_window("main") {
            bring_forward(&w);
        }
    });
}


/// Whether any of the window can be seen: unknown counts as seen, so a window
/// whose state was never read is never the one that shows old views.
static SEEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Whether the window can be seen now (hub_app.rs builds the views only then).
pub fn window_shows() -> bool {
    SEEN.load(std::sync::atomic::Ordering::Relaxed)
}

/// Note whether the window can be seen, and on a change wake the hub: coming
/// back, the views and board it held back; going, banners it held back
/// because you were looking.
fn tell_seen<R: Runtime>(_to: &impl Emitter<R>, seen: bool) {
    if SEEN.swap(seen, std::sync::atomic::Ordering::Relaxed) != seen {
        crate::hub_app::wake("seen");
        if seen {
            crate::pr_watch::shown();
        }
    }
}

/// Note from whether any of the window can be seen
/// now. Asked on the main thread; a window it cannot read counts as seen.
pub fn look<R: Runtime>(app: &AppHandle<R>) {
    // Under the bridge there is no window to bring, look at or hide.
    if cfg!(feature = "bridge") {
        return;
    }
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        let seen = a.get_webview_window("main").is_none_or(|w| w.is_visible().unwrap_or(true) && uncovered(&w));
        tell_seen(&a, seen);
    });
}

/// Look again whenever macOS covers or uncovers a window of ours (another
/// window over it, another Space, the screen locked).
#[cfg(target_os = "macos")]
fn watch_occlusion<R: Runtime>(app: &AppHandle<R>) {
    let a = app.clone();
    let block = block2::RcBlock::new(move |_: std::ptr::NonNull<objc2_foundation::NSNotification>| look(&a));
    // SAFETY: the block takes the notification it is given and only asks the
    // main thread to look; the name is AppKit's own constant.
    let token = unsafe {
        objc2_foundation::NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(objc2_app_kit::NSWindowDidChangeOcclusionStateNotification), None, None, &block)
    };
    // It watches for the whole life of the app.
    std::mem::forget(token);
    // A Mac waking from sleep: timers stood still through it, so the hub
    // reads everything again now rather than at its next sweep.
    let block = block2::RcBlock::new(|_: std::ptr::NonNull<objc2_foundation::NSNotification>| crate::hub_app::ask());
    // SAFETY: as above; the center is NSWorkspace's, where AppKit posts it.
    let token = unsafe {
        objc2_app_kit::NSWorkspace::sharedWorkspace().notificationCenter().addObserverForName_object_queue_usingBlock(
            Some(objc2_app_kit::NSWorkspaceDidWakeNotification), None, None, &block)
    };
    std::mem::forget(token);
}

/// Whether the window is the one in front: it has focus, its app is
/// macOS's frontmost (a panel keeps focus after another app is clicked),
/// and some of it is on screen (`seen`).
/// Asked on the main thread, where the window's state is read; false when
/// the main thread does not answer within 200 ms.
pub fn in_front<R: Runtime>(app: &AppHandle<R>) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    let a = app.clone();
    let asked = app.run_on_main_thread(move || {
        let yes = a.get_webview_window("main").is_some_and(|w| {
            w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) && app_in_front() && seen(&w)
        });
        let _ = tx.send(yes);
    });
    asked.is_ok() && rx.recv_timeout(Duration::from_millis(200)).unwrap_or(false)
}

/// Window behaviour, the hotkey and the tray. Called once from setup.
pub fn install<R: Runtime>(app: &mut tauri::App<R>) -> tauri::Result<()> {
    // An accessory app has no Dock icon and may draw over other apps'
    // full-screen Spaces, which a regular app's window cannot.
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);

    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_visible_on_all_workspaces(true);
        // Not always on top: clicking another app brings that app in front.
        // The hotkey and the tray bring this window back.
        #[cfg(target_os = "macos")]
        join_full_screen_spaces(&w);
        // A framed page's confirm() and alert() show (wry answers neither).
        crate::dialogs_app::install(&w);
        // Clicks this app gets, to tell them from a click on cmux.
        #[cfg(target_os = "macos")]
        front::watch_own_clicks();
        #[cfg(target_os = "macos")]
        watch_occlusion(app.handle());
        // The window starts hidden (tauri.conf.json) so its first placement
        // already carries the Space flags; macOS reads them only on placement.
        show(&w);
    }

    let shortcuts: Vec<(Shortcut, &str)> =
        HOTKEYS.iter().map(|(k, label)| (k.parse::<Shortcut>().expect("HOTKEYS parse"), *label)).collect();
    let toggles: Vec<Shortcut> = shortcuts.iter().map(|(s, _)| *s).collect();
    let search_key = SEARCH_HOTKEY.0.parse::<Shortcut>().expect("SEARCH_HOTKEY parse");
    let sheet_keys = sheet_keys();
    let in_handler = sheet_keys.clone();
    app.handle().plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(move |app, s, event| {
                if event.state() != ShortcutState::Pressed {
                    return;
                }
                if toggles.contains(s) {
                    toggle(app);
                } else if *s == search_key {
                    // Up and in front, then the page opens its search.
                    if let Some(w) = app.get_webview_window("main") {
                        bring_forward(&w);
                    }
                    let _ = app.emit("search:open", ());
                } else if let Some((_, name)) = in_handler.iter().find(|(k, _)| k == s) {
                    let _ = app.emit("sheet:key", *name);
                }
            })
            .build(),
    )?;
    // Each on its own: one another app holds leaves the other working.
    let mut live = Vec::new();
    for (s, label) in &shortcuts {
        match app.global_shortcut().register(*s) {
            Ok(()) => live.push(*label),
            Err(e) => eprintln!("seamux: could not register {label}: {e}"),
        }
    }
    let search_label = match app.global_shortcut().register(search_key) {
        Ok(()) => format!("Search: {}", SEARCH_HOTKEY.1),
        Err(e) => {
            eprintln!("seamux: could not register {}: {e}", SEARCH_HOTKEY.1);
            format!("Search hotkey {} is taken by another app", SEARCH_HOTKEY.1)
        }
    };
    let hotkey_label = if live.is_empty() {
        // Every hotkey is taken; the tray is then the way back in, and says so.
        format!("Hotkeys {} are taken by other apps", HOTKEYS.map(|(_, l)| l).join(" and "))
    } else {
        format!("Hotkey: {}", live.join(" or "))
    };

    let show_item = MenuItemBuilder::with_id("show", "Show seamux").build(app)?;
    let key_item = MenuItemBuilder::with_id("hotkey", hotkey_label).enabled(false).build(app)?;
    let search_item = MenuItemBuilder::with_id("search-hotkey", search_label).enabled(false).build(app)?;
    let quit_item = MenuItemBuilder::with_id("quit", "Quit seamux").build(app)?;
    let menu = MenuBuilder::new(app).items(&[&show_item, &key_item, &search_item]).separator().item(&quit_item).build()?;
    // Closing the window (Cmd+W, or a close from the system) hides it: the
    // app lives in the tray, and the hotkey needs the window to exist.
    if let Some(w) = app.get_webview_window("main") {
        let w2 = w.clone();
        let handle = app.handle().clone();
        w.on_window_event(move |e| match e {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                hide(&w2, "close");
            }
            // The sheet's keys work wherever focus is, a framed page
            // included, but only while this window has it.
            tauri::WindowEvent::Focused(on) => {
                if !*on {
                    guard_focus(&w2);
                }
                // A banner held back while you looked at its pane goes out
                // once this app is not the one in front (notify_app's in_front).
                crate::hub_app::wake("focus");
                let gs = handle.global_shortcut();
                for (k, _) in &sheet_keys {
                    let _ = if *on { gs.register(*k) } else { gs.unregister(*k) };
                }
            }
            _ => {}
        });
    }
    let mut tray = TrayIconBuilder::with_id("seamux").tooltip("seamux").menu(&menu).on_menu_event(|app, e| {
        match e.id().as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("main") {
                    show(&w);
                }
            }
            "quit" => {
                app.exit(0)
            }
            _ => {}
        }
    });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{take_back, Seen, Verdict};

    /// The window is up, the pointer is on it, and nothing was clicked or
    /// pressed: whatever came forward came without the person.
    fn unasked(front: &str) -> Seen {
        Seen { front: Some(front.into()), visible: true, pointer_over: true, ..Seen::default() }
    }

    #[test]
    fn takes_focus_back_from_finder() {
        assert_eq!(take_back(&unasked("com.apple.finder")), Verdict::TakeBack);
    }

    #[test]
    fn takes_focus_back_from_cmux_as_before() {
        assert_eq!(take_back(&unasked("com.cmuxterm.app")), Verdict::TakeBack);
    }

    #[test]
    fn leaves_it_where_the_person_went() {
        let s = unasked("com.apple.Safari");
        assert_eq!(take_back(&Seen { pointer_over: false, ..s.clone() }), Verdict::PointerAway);
        assert_eq!(take_back(&Seen { clicked_elsewhere: true, ..s.clone() }), Verdict::ClickedElsewhere);
        assert_eq!(take_back(&Seen { modifier: true, ..s.clone() }), Verdict::Modifier);
        assert_eq!(take_back(&Seen { allowed: true, ..unasked("com.cmuxterm.app") }), Verdict::Allowed);
        // A link the app opened in the browser or VS Code: that app keeps it.
        assert_eq!(take_back(&Seen { allowed: true, ..unasked("com.apple.Safari") }), Verdict::Allowed);
        assert_eq!(take_back(&Seen { allowed: true, ..unasked("com.microsoft.VSCode") }), Verdict::Allowed);
    }

    #[test]
    fn leaves_a_hidden_window_and_its_own_app_alone() {
        assert_eq!(take_back(&Seen { visible: false, ..unasked("com.apple.finder") }), Verdict::Hidden);
        assert_eq!(take_back(&Seen { ours: true, ..unasked("dev.seamux.app") }), Verdict::Ours);
        assert_eq!(take_back(&Seen { front: None, ..unasked("") }), Verdict::NoApp);
    }

    #[test]
    fn gives_up_on_an_app_that_keeps_coming_back() {
        assert_eq!(take_back(&Seen { taken_lately: 1, ..unasked("com.apple.finder") }), Verdict::TakeBack);
        assert_eq!(take_back(&Seen { taken_lately: 2, ..unasked("com.apple.finder") }), Verdict::GaveUp);
        // The guards still come first: a click on the app is the person's.
        assert_eq!(take_back(&Seen { taken_lately: 2, clicked_elsewhere: true, ..unasked("com.apple.finder") }), Verdict::ClickedElsewhere);
    }

    #[test]
    fn takes_back_count_per_app_and_age_out() {
        let app = "test.taken.counts";
        assert_eq!(super::taken_from(app, 1_000, true), 1);
        assert_eq!(super::taken_from(app, 2_000, true), 2);
        assert_eq!(super::taken_from("test.taken.other", 2_000, false), 0);
        assert_eq!(super::taken_from(app, 12_500, false), 0);
    }

    #[test]
    fn an_open_elsewhere_allows_focus_away_for_a_moment() {
        super::allow_focus_away();
        let until = super::AWAY_ALLOWED_UNTIL.load(std::sync::atomic::Ordering::Relaxed);
        let now = super::now_ms();
        assert!(until > now && until <= now + 3000, "{until} vs {now}");
    }

    #[test]
    fn a_verdict_logs_as_a_word() {
        assert_eq!(serde_json::to_value(Verdict::TakeBack).unwrap(), "take_back");
        assert_eq!(serde_json::to_value(Verdict::ClickedElsewhere).unwrap(), "clicked_elsewhere");
    }

    #[test]
    fn login_due_asks_first_and_then_a_minute_after_a_failure() {
        let t0 = std::time::Instant::now();
        assert!(login_due(None, t0), "never asked: ask");
        assert!(!login_due(Some(t0), t0 + Duration::from_secs(59)), "failed under a minute ago: wait");
        assert!(login_due(Some(t0), t0 + Duration::from_secs(60)), "a minute on: ask again");
    }

    #[test]
    fn read_login_keeps_a_path_and_names_every_failure() {
        let ok = |out: &str| read_login(Some((0, out.into(), String::new())));
        assert_eq!(ok("/h/.cargo/bin:/usr/bin"), Ok("/h/.cargo/bin:/usr/bin".into()));
        assert_eq!(ok("Welcome!\n  /a:/b  \n"), Ok("/a:/b".into()), "the last line, trimmed, past a banner");
        assert_eq!(ok(""), Err("no output".into()));
        assert_eq!(ok("banner\n   "), Err("no output".into()), "a blank last line is no PATH");
        assert_eq!(read_login(None), Err("no answer in 5s".into()), "timed out or did not start");
        assert_eq!(read_login(Some((1, "/a".into(), "zsh: bad option\n\n".into()))), Err("exit 1: zsh: bad option".into()));
        assert_eq!(read_login(Some((127, String::new(), String::new()))), Err("exit 127".into()));
    }

    #[test]
    fn fallback_path_adds_the_tool_folders_that_exist_after_the_apps() {
        let home = std::path::Path::new("/h");
        let have = |d: &std::path::Path| ["/h/.cargo/bin", "/opt/homebrew/bin", "/usr/local/bin"].iter().any(|h| d == std::path::Path::new(h));
        assert_eq!(fallback_path("/usr/bin:/bin:/usr/local/bin", home, have), "/usr/bin:/bin:/usr/local/bin:/h/.cargo/bin:/opt/homebrew/bin");
        assert_eq!(fallback_path("", home, |_| false), "", "nothing anywhere: empty");
        assert_eq!(fallback_path("/usr/bin", home, |_| true), "/usr/bin:/h/.cargo/bin:/h/.asdf/shims:/opt/homebrew/bin:/usr/local/bin:/h/.local/bin");
    }

    #[test]
    fn cmux_is_known_by_its_bundle_ids() {
        assert!(super::is_cmux_bundle("com.cmuxterm.app"));
        assert!(super::is_cmux_bundle("com.cmuxterm.app.nightly"));
        assert!(!super::is_cmux_bundle("com.cmuxterm.apple"));
        assert!(!super::is_cmux_bundle("com.mitchellh.ghostty"));
    }

    use super::*;

    #[test]
    fn sheet_keys_all_parse() {
        let names: Vec<&str> = sheet_keys().iter().map(|(_, n)| *n).collect();
        assert_eq!(names, ["wake", "forward", "back", "next", "prev", "attention", "search", "hide", "group:plan", "group:review", "group:ask", "group:other", "bosun"]);
    }

    #[test]
    fn the_search_hotkey_parses_and_is_none_of_the_others() {
        let s = SEARCH_HOTKEY.0.parse::<Shortcut>().expect("SEARCH_HOTKEY parses");
        assert!(HOTKEYS.iter().all(|(k, _)| k.parse::<Shortcut>().unwrap() != s));
        assert!(sheet_keys().iter().all(|(k, _)| *k != s));
    }
    use std::net::TcpListener;

    #[test]
    fn port_file_text() {
        assert_eq!(parse_port("7345\n"), Some(7345));
        assert_eq!(parse_port(" 0 "), None);
        assert_eq!(parse_port("x"), None);
    }

    #[test]
    fn no_port_file_says_so() {
        let s = intent_server_at(None);
        assert!(!s.up && s.origin.is_none());
        assert!(s.reason.unwrap().contains("no port file"));
    }

    #[test]
    fn down_server_keeps_its_origin() {
        // Port 1 is privileged and unused on a dev machine, so the connect is
        // refused (a freed ephemeral port could be taken by a parallel test).
        let port = 1u16;
        let s = intent_server_at(Some(port.to_string()));
        assert_eq!(s.origin, Some(format!("http://127.0.0.1:{port}")));
        assert!(!s.up);
    }

    #[test]
    fn up_server_answers_health() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let mut buf = [0u8; 256];
            let n = c.read(&mut buf).unwrap();
            assert!(String::from_utf8_lossy(&buf[..n]).starts_with("GET /health "));
            c.write_all(b"HTTP/1.0 200 OK\r\nServer: crew-board-intent Python/3.14\r\n\r\nok").unwrap();
        });
        let s = intent_server_at(Some(format!("{port}\n")));
        t.join().unwrap();
        assert!(s.up, "{:?}", s.reason);
    }

    #[test]
    fn status_code_of_a_page() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let mut buf = [0u8; 256];
            let _ = c.read(&mut buf).unwrap();
            c.write_all(b"HTTP/1.0 404 Not Found\r\nServer: crew-board-intent\r\n\r\n").unwrap();
        });
        assert_eq!(http_status(port, "/board", PAGE_WAIT), Ok(404));
        t.join().unwrap();
    }

    fn serve_once(reply: Vec<&'static [u8]>) -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let mut buf = [0u8; 256];
            let _ = c.read(&mut buf);
            for part in reply {
                c.write_all(part).unwrap();
                c.flush().unwrap();
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        port
    }

    #[test]
    fn another_server_on_the_port_is_refused() {
        let port = serve_once(vec![b"HTTP/1.0 200 OK\r\nServer: SimpleHTTP/0.6\r\n\r\n"]);
        let err = http_status(port, "/health", HEALTH_WAIT).unwrap_err();
        assert!(err.contains("not crew-board-intent"), "{err}");
    }

    #[test]
    fn a_status_line_split_across_reads_parses() {
        let port = serve_once(vec![b"HTTP/1.0 ", b"200 OK\r\nServer: crew-board-intent\r\n\r\n"]);
        assert_eq!(http_status(port, "/health", HEALTH_WAIT), Ok(200));
    }

    /// /usage runs ccusage before it answers (about 1.3 s): a page gets the
    /// long wait, and a slow answer is reported as such, not as os error 35.
    #[test]
    fn a_slow_page_still_answers_and_a_timeout_says_so() {
        let slow = |delay: u64| {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = l.local_addr().unwrap().port();
            std::thread::spawn(move || {
                let (mut c, _) = l.accept().unwrap();
                let mut buf = [0u8; 256];
                let _ = c.read(&mut buf);
                std::thread::sleep(Duration::from_millis(delay));
                let _ = c.write_all(b"HTTP/1.0 200 OK\r\nServer: crew-board-intent\r\n\r\n");
            });
            port
        };
        assert_eq!(http_status(slow(1500), "/usage", PAGE_WAIT), Ok(200));
        let err = http_status(slow(1500), "/usage", Duration::from_millis(300)).unwrap_err();
        assert!(err.contains("no answer within"), "{err}");
    }

    #[test]
    fn a_page_names_its_companion_tab() {
        assert_eq!(companion_key("/plan/seamux-views"), "plan-seamux-views");
        assert_eq!(companion_key("/review/seamux-views-inc1"), "review-seamux-views-inc1");
        assert_eq!(companion_key("/ask/20261022-031500-AB12"), "ask-20261022-031500-ab12");
        // Every page open elsewhere can send makes a key cmux takes.
        for p in ["/agent/3f6c1e2a-8b4d/a91c", "/runs/3f6c", "/review/rv-1?t=ab12CD", "/agent/s/a?back=%2Fruns%2Fs"] {
            assert!(crew_board::companion::key_ok(&companion_key(p)), "{p} -> {}", companion_key(p));
        }
        // One tab per page, and no token in the key.
        assert_eq!(companion_key("/review/rv-1?t=AAA"), companion_key("/review/rv-1?t=BBB"));
        assert_eq!(companion_key("/review/rv-1?t=AAA"), "review-rv-1");
    }

    #[test]
    fn every_seamux_page_goes_to_cmux_and_nothing_else() {
        assert!(cmux_path_ok("/plan/seamux-views"));
        assert!(cmux_path_ok("/review/seamux-views-inc1"));
        assert!(cmux_path_ok("/ask/a1b2"));
        assert!(cmux_path_ok("/agent/3f6c1e2a-8b4d/a91c"));
        assert!(cmux_path_ok("/run/3f6c1e2a-8b4d/b2"));
        assert!(cmux_path_ok("/runs/3f6c1e2a-8b4d"));
        // lookout serve's token, and the runs page's way back.
        assert!(cmux_path_ok("/review/rv-1?t=ab12CD"));
        assert!(cmux_path_ok("/agent/s/a?back=%2Fruns%2Fs"));
        assert!(!cmux_path_ok("/plan/"));
        assert!(!cmux_path_ok("/usage"));
        assert!(!cmux_path_ok("/plan/../../etc"));
        assert!(!cmux_path_ok("/plan/x?back=../../etc"));
        assert!(!cmux_path_ok("/plan//evil.example"));
        assert!(!cmux_path_ok("/plan/x?u=//evil.example"));
        assert!(!cmux_path_ok("/runs/s?back=%2F%2Fevil.example"));
        assert!(!cmux_path_ok("/plan/x?back=%2e%2e%2Fetc"));
        assert!(!cmux_path_ok("/plan/x?u=https%3A%2F%2Fevil.example"));
        assert!(!cmux_path_ok("/plan/x y"));
        assert!(!cmux_path_ok("/plan/x?t=a b"));
        assert!(!cmux_path_ok("/plan/x#frag"));
        assert!(!cmux_path_ok("http://evil/plan/x"));
    }

    #[test]
    fn hotkeys_parse() {
        for (k, _) in HOTKEYS {
            let _: Shortcut = k.parse().unwrap();
        }
    }
}
