//! The overlay shell's policy half: the intent server's origin and health, the
//! login PATH, the focus-guard verdicts, and the window's seen/focused state.
//! The window itself (NSPanel, hotkeys, tray, notifications) is the native
//! Swift/AppKit host in app/macos; it reaches this file through ffi.rs.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;

use crate::rt::AppHandle;
use seamux_ipc::Emitter;

/// The chat sheet's keys while the window has focus: ⌘E shows the Wake (or
/// goes back), ⌘⇧E goes from the Dock's side column to a full-screen Wake, to
/// the column hidden, and round, ⌘⇧P, ⌘⇧L, ⌘⇧A and ⌘⇧O
/// jump to its plan, review, ask and other tabs (sheetgroups.ts; again
/// steps through that group), ⌃Tab and ⌃⇧Tab step through its tabs, ⌘[ and
/// ⌘] go back and forward in the Dock's column or the Lookout tab, ⌘. moves to the next
/// workspace that needs you (DockView.nextAttention), ⌘K opens session search
/// (palette.ts), ⌘B drops the Bosun down over any view (bosun.ts), ⌘/ shows the keys
/// sheet (keys.ts, which lists every one of these). A page in a frame keeps
/// keys from the shell, so the native host catches them with a local key
/// monitor while its panel is key. (⌘J is a native pane's own: its companion shell.)
pub fn sheet_keys() -> Vec<(&'static str, &'static str)> {
    vec![
        ("CmdOrCtrl+KeyE", "wake"), ("CmdOrCtrl+BracketRight", "forward"), ("CmdOrCtrl+BracketLeft", "back"),
        ("Control+Tab", "next"), ("Control+Shift+Tab", "prev"),
        ("CmdOrCtrl+Period", "attention"), ("CmdOrCtrl+KeyK", "search"), ("CmdOrCtrl+Shift+KeyE", "hide"),
        ("CmdOrCtrl+Shift+KeyP", "group:plan"), ("CmdOrCtrl+Shift+KeyL", "group:review"),
        ("CmdOrCtrl+Shift+KeyA", "group:ask"), ("CmdOrCtrl+Shift+KeyO", "group:other"),
        ("CmdOrCtrl+KeyB", "bosun"), ("CmdOrCtrl+Slash", "keys"),
    ]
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
    match crew_board::server::spawn_server_disclaimed(&crate::pane_app::seamux_cli(), takeover, Some(kind)) {
        Ok(_pid) => {
            // A server on the other backend holds the lock for its life and
            // lets go only when it starts its own successor (an upgrade).
            // Ask it to leave: the successor waits up to 15s for the lock.
            if let Some(old) = takeover.filter(|&p| p > 1 && p != std::process::id()) {
                // SAFETY: a signal to the pid the server named on /health.
                unsafe { libc::kill(old as i32, libc::SIGTERM) };
            }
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
#[seamux_ipc::command]
pub fn scenarios_key(slug: String) -> Result<String, String> {
    crew_board::scenarios::page_key(&slug)
}

#[seamux_ipc::command]
pub async fn intent_server() -> IntentServer {
    seamux_ipc::async_runtime::spawn_blocking(intent_now)
        .await
        .unwrap_or(IntentServer { origin: None, up: false, reason: Some("check failed".into()) })
}

/// The intent server as it stands, started and waited for when it is down.
pub fn intent_now() -> IntentServer {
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
}

/// Whether the intent server serves `path` (a tab asks before it frames a page
/// an older server may not have, such as /usage).
#[seamux_ipc::command]
pub async fn intent_page(path: String) -> Result<u16, String> {
    if !path.starts_with('/') || path.contains(char::is_whitespace) {
        return Err(format!("not a path: {path:?}"));
    }
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let text = port_file().and_then(|p| std::fs::read_to_string(p).ok()).ok_or("no port file")?;
        let port = parse_port(&text).ok_or("bad port file")?;
        http_status(port, &path, PAGE_WAIT)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[seamux_ipc::command]
pub fn hide_overlay(app: AppHandle) {
    hide(&app, "page");
}

/// The intent-server pages the app may open in the browser: a plan, a
/// review, an ask, a sub-agent's transcript, a run or the runs list, by a plain path
/// (no `..`, no `//`, no scheme, nothing to escape) and an optional query of
/// plain `key=value` pairs (lookout's `?t=`, the runs page's `?back=`).
pub fn away_path_ok(path: &str) -> bool {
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

/// Open an intent-server page in the browser, then hide the app.
#[seamux_ipc::command]
pub async fn open_away(app: AppHandle, path: String) -> Result<(), String> {
    if !away_path_ok(&path) {
        return Err(format!("not a page the app opens from here: {path:?}"));
    }
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let text = port_file().and_then(|p| std::fs::read_to_string(p).ok()).ok_or("no port file: the intent server has not started")?;
        let port = parse_port(&text).ok_or("bad port file")?;
        let url = format!("http://127.0.0.1:{port}{path}");
        crew_board::companion::open_in_browser(&url).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())??;
    hide(&app, "open_away");
    Ok(())
}

// ---- the window keeps the front --------------------------------------------
// The app is where the person works. Another app can bring itself to the
// front without the person going there (a dialog, an updater, Finder when
// nothing else is open). While the window is up, such an app is sent back:
// the window takes the front again.

/// Until when (ms since the epoch) another app may keep the focus: the app's
/// own handoffs (a page or link opened in the browser, VS Code, the board's PR and checks links) open this for a moment.
static AWAY_ALLOWED_UNTIL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The person asked to go elsewhere (the browser, VS Code): let the app
/// that comes forward keep the focus for the next 3 s.
pub fn allow_focus_away() {
    AWAY_ALLOWED_UNTIL.store(now_ms() + 3000, std::sync::atomic::Ordering::Relaxed);
}

/// The page opened something outside the app that the app did not open
/// itself (the board's server opens its PR, checks and VS Code links).
#[seamux_ipc::command]
pub fn focus_away() {
    allow_focus_away();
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
/// anything.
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

/// Evaluate the focus-loss policy from what AppKit saw a moment after the
/// panel lost key status, log the verdict, and say whether the panel should
/// take the focus back.
pub fn evaluate_focus_loss(
    front: Option<String>,
    ours: bool,
    visible: bool,
    pointer_over: bool,
    clicked_elsewhere: bool,
    modifier: bool,
) -> bool {
    let now = now_ms();
    let seen = Seen {
        taken_lately: front.as_deref().map_or(0, |a| taken_from(a, now, false)),
        front,
        ours,
        visible,
        pointer_over,
        clicked_elsewhere,
        modifier,
        allowed: now < AWAY_ALLOWED_UNTIL.load(std::sync::atomic::Ordering::Relaxed),
    };
    let verdict = take_back(&seen);
    crate::focus_log::lost(&seen, verdict);
    if verdict == Verdict::TakeBack {
        if let Some(a) = &seen.front {
            taken_from(a, now, true);
        }
        true
    } else {
        false
    }
}

/// Order the host's panel out.
fn hide(app: &AppHandle, by: &str) {
    if cfg!(feature = "bridge") {
        return;
    }
    crate::focus_log::hid(by);
    set_activity(app, false, false);
    let _ = app.host_op("hide", &serde_json::json!({ "by": by }).to_string());
}

/// Bring the window forward from any thread, as the hotkey does, and never
/// hide it. A notification click is not a key press, so nothing activates
/// the app unless this asks.
pub fn summon(app: &AppHandle) {
    if cfg!(feature = "bridge") {
        return;
    }
    let _ = app.host_op("bring_forward", "{}");
}

/// Whether any of the window can be seen: unknown counts as seen, so a window
/// whose state was never read is never the one that shows old views.
static SEEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);
/// Whether the window currently holds keyboard focus.
static FOCUSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Whether someone can see the app now: its window, or a phone that has it
/// open (hub_app.rs builds the views only then).
pub fn window_shows() -> bool {
    SEEN.load(std::sync::atomic::Ordering::Relaxed) || crate::phone_app::looking()
}

fn emit_activity(to: &AppHandle) {
    let seen = SEEN.load(std::sync::atomic::Ordering::Relaxed);
    let focused = FOCUSED.load(std::sync::atomic::Ordering::Relaxed);
    let state = if !seen {
        "hidden"
    } else if focused {
        "active"
    } else {
        "inactive"
    };
    let _ = to.emit("app:activity", state);
}

/// The host reports whether the window can be seen and has the keyboard.
/// A change emits `app:activity` and wakes the hub: coming back, the views and
/// board it held back; going, banners it held back because you were looking.
pub fn set_activity(app: &AppHandle, seen: bool, focused: bool) {
    let seen_changed = SEEN.swap(seen, std::sync::atomic::Ordering::Relaxed) != seen;
    let focus_changed = FOCUSED.swap(focused, std::sync::atomic::Ordering::Relaxed) != focused;
    if seen_changed || focus_changed {
        emit_activity(app);
    }
    if seen_changed {
        crate::hub_app::wake("seen");
        if seen {
            crate::pr_watch::shown();
        }
    }
    if focus_changed {
        crate::hub_app::wake("focus");
    }
}

/// Ask the host whether the window can be seen now; a host that cannot say
/// leaves the state as it was.
pub fn look(app: &AppHandle) {
    if cfg!(feature = "bridge") {
        return;
    }
    let Some(ans) = app.host_op("look", "{}") else { return };
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&ans) {
        let seen = v["seen"].as_bool().unwrap_or(true);
        let focused = v["focused"].as_bool().unwrap_or(FOCUSED.load(std::sync::atomic::Ordering::Relaxed));
        set_activity(app, seen, focused);
    }
}

/// Whether the window is the one in front: visible, focused, its app
/// macOS's frontmost, and some of it on screen. False when the host does
/// not answer.
pub fn in_front(app: &AppHandle) -> bool {
    if cfg!(feature = "bridge") {
        return false;
    }
    app.host_op("in_front", "{}").is_some_and(|s| s == "true")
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
    fn leaves_it_where_the_person_went() {
        let s = unasked("com.apple.Safari");
        assert_eq!(take_back(&Seen { pointer_over: false, ..s.clone() }), Verdict::PointerAway);
        assert_eq!(take_back(&Seen { clicked_elsewhere: true, ..s.clone() }), Verdict::ClickedElsewhere);
        assert_eq!(take_back(&Seen { modifier: true, ..s.clone() }), Verdict::Modifier);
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

    use super::*;

    #[test]
    fn sheet_keys_all_parse() {
        let names: Vec<&str> = sheet_keys().iter().map(|(_, n)| *n).collect();
        assert_eq!(names, ["wake", "forward", "back", "next", "prev", "attention", "search", "hide", "group:plan", "group:review", "group:ask", "group:other", "bosun", "keys"]);
    }

    #[test]
    fn the_keys_sheet_is_cmd_slash_and_no_other_key_is() {
        let keys: Vec<_> = sheet_keys().into_iter().filter(|(k, _)| *k == "CmdOrCtrl+Slash").collect();
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].1, "keys");
        assert!(HOTKEYS.iter().all(|(k, _)| *k != "CmdOrCtrl+Slash"));
        assert_ne!(SEARCH_HOTKEY.0, "CmdOrCtrl+Slash");
    }

    #[test]
    fn the_search_hotkey_parses_and_is_none_of_the_others() {
        assert!(!SEARCH_HOTKEY.0.is_empty());
        assert!(HOTKEYS.iter().all(|(k, _)| *k != SEARCH_HOTKEY.0));
        assert!(sheet_keys().iter().all(|(k, _)| *k != SEARCH_HOTKEY.0));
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
    fn every_seamux_page_opens_away_and_nothing_else() {
        assert!(away_path_ok("/plan/seamux-views"));
        assert!(away_path_ok("/review/seamux-views-inc1"));
        assert!(away_path_ok("/ask/a1b2"));
        assert!(away_path_ok("/agent/3f6c1e2a-8b4d/a91c"));
        assert!(away_path_ok("/run/3f6c1e2a-8b4d/b2"));
        assert!(away_path_ok("/runs/3f6c1e2a-8b4d"));
        // lookout serve's token, and the runs page's way back.
        assert!(away_path_ok("/review/rv-1?t=ab12CD"));
        assert!(away_path_ok("/agent/s/a?back=%2Fruns%2Fs"));
        assert!(!away_path_ok("/plan/"));
        assert!(!away_path_ok("/usage"));
        assert!(!away_path_ok("/plan/../../etc"));
        assert!(!away_path_ok("/plan/x?back=../../etc"));
        assert!(!away_path_ok("/plan//evil.example"));
        assert!(!away_path_ok("/plan/x?u=//evil.example"));
        assert!(!away_path_ok("/runs/s?back=%2F%2Fevil.example"));
        assert!(!away_path_ok("/plan/x?back=%2e%2e%2Fetc"));
        assert!(!away_path_ok("/plan/x?u=https%3A%2F%2Fevil.example"));
        assert!(!away_path_ok("/plan/x y"));
        assert!(!away_path_ok("/plan/x?t=a b"));
        assert!(!away_path_ok("/plan/x#frag"));
        assert!(!away_path_ok("http://evil/plan/x"));
    }

    #[test]
    fn hotkeys_parse() {
        for (k, label) in HOTKEYS {
            assert!(!k.is_empty() && !label.is_empty());
        }
    }
}
