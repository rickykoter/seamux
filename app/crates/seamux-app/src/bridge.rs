//! The bridge (dev only, the `bridge` feature): the app's real commands and
//! watches on tauri's MockRuntime, answering a browser over 127.0.0.1
//! instead of a window. The scenarios judge's app-real harness serves the
//! pages with vite and points their Tauri calls here (docs/demo/app/bridge.js),
//! so a judge drives the UI against the real backend, on a temp HOME.
//!
//!   POST /invoke   {"cmd": "landing_get", "args": {...}} → the command's
//!                  answer (200), or its error (400). Same handler list as
//!                  the shipped app (main.rs, handlers!).
//!   GET  /events   server-sent events: each event the pages listen to, as
//!                  {"event": name, "payload": ...}.
//!   GET  /health   "ok", for a harness's ready poll.
//!
//! SEAMUX_BRIDGE_PORT picks the port (0, the default, picks a free one; the
//! line `seamux-bridge listening on http://127.0.0.1:PORT` says which).
//! SEAMUX_BRIDGE_DIR is where banners go: each one the app would show is a
//! line in banners.jsonl there, and nothing is shown. The window does
//! nothing: hide, summon and look return at once (shell.rs).
//!
//! Anything on this machine can call these commands while the bridge runs.
//! It is never in the shipped build, and the harness runs it on a temp HOME.
//! A POST must say Content-Type: application/json, so a page on another
//! origin cannot send one without a preflight the bridge never answers, and
//! every request must name 127.0.0.1 or localhost as its Host, so a page
//! that rebinds its own name to 127.0.0.1 is refused too.
//!
//! A command that streams through a tauri Channel (new_ws_create) is
//! refused: the bridge carries answers and events, not channels.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY};
use tauri::{Listener, WebviewWindow};

/// The events the pages listen for (app/ui), passed on to /events.
pub const EVENTS: &[&str] = &[
    "app:summoned", "app:seen", "app:activity", "notify:jump", "notify:review", "notify:bosun", "notify:voyage", "sheet:key", "search:open",
    "wall:frame", "views:frame", "review:frame", "voyage:session",
];

/// The biggest request body read: commands take small arguments.
const BODY_MAX: usize = 4 << 20;

pub(crate) fn dir() -> &'static PathBuf {
    static D: OnceLock<PathBuf> = OnceLock::new();
    D.get_or_init(|| {
        let d = std::env::var_os("SEAMUX_BRIDGE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join(format!("seamux-bridge-{}", std::process::id())));
        let _ = std::fs::create_dir_all(&d);
        d
    })
}

/// A banner the app would have shown, as a line in banners.jsonl.
pub fn banner(kind: &str, title: &str, body: &str, extra: Value) {
    let mut line = json!({
        "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0),
        "kind": kind, "title": title, "body": body,
    });
    if let (Some(l), Value::Object(e)) = (line.as_object_mut(), extra) {
        for (k, v) in e {
            l.entry(k).or_insert(v);
        }
    }
    // One write of the whole line, one banner at a time: the watches post
    // from threads of their own, and a reader takes the file a line at a time.
    static ONE: Mutex<()> = Mutex::new(());
    let _held = ONE.lock().unwrap_or_else(|p| p.into_inner());
    let f = std::fs::OpenOptions::new().create(true).append(true).open(dir().join("banners.jsonl"));
    match f {
        Ok(mut f) => {
            if let Err(e) = f.write_all(format!("{line}\n").as_bytes()) {
                eprintln!("seamux-bridge: banner not written: {e}");
            }
        }
        Err(e) => eprintln!("seamux-bridge: banner not written: {e}"),
    }
}

/// Who is listening on /events: one sender per open stream.
#[derive(Clone, Default)]
pub struct Subscribers(Arc<Mutex<Vec<std::sync::mpsc::Sender<String>>>>);

impl Subscribers {
    fn send(&self, line: String) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).retain(|tx| tx.send(line.clone()).is_ok());
    }
    fn join(&self) -> std::sync::mpsc::Receiver<String> {
        let (tx, rx) = std::sync::mpsc::channel();
        self.0.lock().unwrap_or_else(|p| p.into_inner()).push(tx);
        rx
    }
}

/// The mock app with the shipped handler list, and its one webview, which
/// every invoke goes through. `watches` starts what the app runs beside its
/// window (main.rs, start_watches); the tests leave them off.
pub fn build(watches: bool) -> (tauri::App<MockRuntime>, WebviewWindow<MockRuntime>, Subscribers) {
    let app = mock_builder()
        .channel_interceptor(|_, id, index, body| crate::phone_app::stream(id, index, body))
        .invoke_handler(handlers!())
        .setup(move |app| {
            if watches {
                crate::start_watches(app.handle());
            }
            Ok(())
        })
        .build(mock_context(noop_assets()))
        .expect("seamux-bridge: the mock app did not build");
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("seamux-bridge: no mock webview");
    let subs = Subscribers::default();
    for &name in EVENTS {
        let s = subs.clone();
        app.listen_any(name, move |e| {
            let payload: Value = serde_json::from_str(e.payload()).unwrap_or(Value::Null);
            s.send(json!({"event": name, "payload": payload}).to_string());
        });
    }
    (app, webview, subs)
}

/// Whether a Host header names this machine by loopback: 127.0.0.1, [::1]
/// or localhost, on any port (vite's proxy passes the page's own).
fn loopback_host(h: &str) -> bool {
    let name = if let Some(rest) = h.strip_prefix('[') { rest.split(']').next().unwrap_or("") } else { h.rsplit_once(':').map_or(h, |(n, _)| n) };
    matches!(name.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost" | "::1")
}

/// Whether the arguments hand the command a Channel, which the bridge
/// cannot carry: the page's invoke sends one as "__CHANNEL__:<id>".
fn wants_channel(args: &Value) -> bool {
    match args {
        Value::String(s) => s.starts_with("__CHANNEL__:"),
        Value::Array(a) => a.iter().any(wants_channel),
        Value::Object(o) => o.values().any(wants_channel),
        _ => false,
    }
}

/// Commands that act on the person's own desktop, outside the bridge's temp
/// HOME and fake tools: they run /usr/bin/open or pbcopy by absolute path,
/// so a judge driving the page would open apps, links and folders on the
/// real Mac or overwrite its clipboard. The bridge refuses them.
pub const DESKTOP: &[&str] = &["open_url", "copy_text", "open_in_editor", "open_in_vscode", "open_in_finder", "open_away", "wake_open"];

/// One command through the webview's IPC, as the page's invoke would send it.
pub fn invoke(webview: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    if DESKTOP.contains(&cmd) {
        return Err(json!(format!("{cmd} acts on the person's desktop, which the bridge does not reach")));
    }
    let req = tauri::webview::InvokeRequest {
        cmd: cmd.into(),
        callback: tauri::ipc::CallbackFn(0),
        error: tauri::ipc::CallbackFn(1),
        url: "tauri://localhost".parse().expect("a fixed url"),
        body: tauri::ipc::InvokeBody::Json(if args.is_null() { json!({}) } else { args }),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_string(),
    };
    match tauri::test::get_ipc_response(webview, req) {
        Ok(tauri::ipc::InvokeResponseBody::Json(s)) => Ok(serde_json::from_str(&s).unwrap_or(Value::String(s))),
        Ok(tauri::ipc::InvokeResponseBody::Raw(b)) => Ok(Value::Array(b.into_iter().map(Value::from).collect())),
        Err(e) => Err(e),
    }
}

/// Serve on 127.0.0.1:port (0 picks one). Returns the port; each connection
/// gets a thread, so a long command or an open stream holds up no other.
pub fn serve(webview: WebviewWindow<MockRuntime>, subs: Subscribers, port: u16) -> std::io::Result<u16> {
    let l = TcpListener::bind(("127.0.0.1", port))?;
    let port = l.local_addr()?.port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let (w, subs) = (webview.clone(), subs.clone());
            std::thread::spawn(move || {
                if let Err(e) = handle(s, &w, &subs) {
                    eprintln!("seamux-bridge: {e}");
                }
            });
        }
    });
    Ok(port)
}

fn reply(s: &mut TcpStream, code: u16, ty: &str, body: &[u8]) -> std::io::Result<()> {
    let what = match code {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        _ => "Error",
    };
    write!(s, "HTTP/1.1 {code} {what}\r\nContent-Type: {ty}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", body.len())?;
    s.write_all(body)
}

/// One request or header line, refused past 8 KiB so a client that never
/// sends a newline can't grow it without bound.
fn read_head_line(r: &mut BufReader<TcpStream>, buf: &mut String) -> std::io::Result<usize> {
    const MAX: u64 = 8 * 1024;
    let n = r.by_ref().take(MAX).read_line(buf)?;
    if n as u64 == MAX && !buf.ends_with('\n') {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "header line over 8 KiB"));
    }
    Ok(n)
}

fn handle(mut s: TcpStream, w: &WebviewWindow<MockRuntime>, subs: &Subscribers) -> std::io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(30)))?;
    let mut r = BufReader::new(s.try_clone()?);
    let mut first = String::new();
    read_head_line(&mut r, &mut first)?;
    let mut parts = first.split_whitespace();
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let path = target.split('?').next().unwrap_or("");
    let (mut len, mut json_body, mut host) = (0usize, false, String::new());
    for count in 0.. {
        if count == 100 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "over 100 header lines"));
        }
        let mut h = String::new();
        if read_head_line(&mut r, &mut h)? == 0 || h == "\r\n" || h == "\n" {
            break;
        }
        let Some((k, v)) = h.split_once(':') else { continue };
        let (k, v) = (k.trim().to_ascii_lowercase(), v.trim());
        if k == "content-length" {
            len = v.parse().unwrap_or(0);
        } else if k == "content-type" {
            json_body = v.to_ascii_lowercase().starts_with("application/json");
        } else if k == "host" {
            host = v.to_string();
        }
    }
    if !loopback_host(&host) {
        return reply(&mut s, 403, "text/plain", b"the bridge answers only 127.0.0.1 or localhost");
    }
    match (method, path) {
        ("GET", "/health") => reply(&mut s, 200, "text/plain", b"ok"),
        ("GET", "/events") => stream(s, subs),
        ("POST", "/invoke") => {
            if !json_body {
                return reply(&mut s, 415, "text/plain", b"a POST is Content-Type: application/json");
            }
            if len > BODY_MAX {
                return reply(&mut s, 413, "text/plain", b"too big");
            }
            let mut body = vec![0; len];
            r.read_exact(&mut body)?;
            let v: Value = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(e) => return reply(&mut s, 400, "application/json", json!({"error": e.to_string()}).to_string().as_bytes()),
            };
            let Some(cmd) = v.get("cmd").and_then(Value::as_str) else {
                return reply(&mut s, 400, "application/json", br#"{"error":"no cmd"}"#);
            };
            let args = v.get("args").cloned().unwrap_or(Value::Null);
            if wants_channel(&args) {
                return reply(&mut s, 400, "application/json",
                    json!({"error": format!("{cmd} streams through a channel, which the bridge does not carry")}).to_string().as_bytes());
            }
            match invoke(w, cmd, args) {
                Ok(v) => reply(&mut s, 200, "application/json", v.to_string().as_bytes()),
                Err(e) => reply(&mut s, 400, "application/json", json!({"error": e}).to_string().as_bytes()),
            }
        }
        _ => reply(&mut s, 404, "text/plain", b"no such route"),
    }
}

/// An /events stream: each event as it comes, and a comment every 15 s so a
/// closed stream is noticed and dropped.
fn stream(mut s: TcpStream, subs: &Subscribers) -> std::io::Result<()> {
    let rx = subs.join();
    write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n\r\n: open\n\n")?;
    s.flush()?;
    loop {
        match rx.recv_timeout(Duration::from_secs(15)) {
            Ok(line) => write!(s, "data: {line}\n\n")?,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => write!(s, ": tick\n\n")?,
            Err(_) => return Ok(()),
        }
        s.flush()?;
    }
}

/// The bridge's main: the mock app with its watches, served until killed.
pub fn run() -> ! {
    // Before any thread: no command, watch or board action opens anything
    // on the person's desktop (crew_core::focus::desktop_off).
    std::env::set_var("SEAMUX_NO_DESKTOP", "1");
    let port: u16 = std::env::var("SEAMUX_BRIDGE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(0);
    let (app, webview, subs) = build(true);
    let port = match serve(webview, subs, port) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("seamux-bridge: could not listen: {e}");
            std::process::exit(1);
        }
    };
    println!("seamux-bridge listening on http://127.0.0.1:{port} (banners in {})", dir().join("banners.jsonl").display());
    let _ = std::io::stdout().flush();
    app.run(|_, _| {});
    std::process::exit(0);
}

#[cfg(test)]
#[path = "../tests/phone_client/mod.rs"]
mod phone_client;

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::Emitter;

    /// The stores the app would open, under a temp folder (L10): set once,
    /// before any test builds the app.
    fn temp_home() {
        static ONCE: OnceLock<PathBuf> = OnceLock::new();
        ONCE.get_or_init(|| {
            let t = std::env::temp_dir().join(format!("seamux-bridge-test-{}", std::process::id()));
            for d in ["home", "cache", "crew", "bridge"] {
                std::fs::create_dir_all(t.join(d)).unwrap();
            }
            std::env::set_var("HOME", t.join("home"));
            std::env::set_var("XDG_CACHE_HOME", t.join("cache"));
            // A chat's socket is under here, and a socket's path must be short.
            let state = PathBuf::from(format!("/tmp/seamux-bridge-test-{}", std::process::id()));
            std::fs::create_dir_all(&state).unwrap();
            std::env::set_var("XDG_STATE_HOME", state);
            std::env::set_var("CREW_DURABLE_DIR", t.join("crew"));
            std::env::set_var("SEAMUX_BRIDGE_DIR", t.join("bridge"));
            t
        });
    }

    fn post(port: u16, body: &str, ty: &str) -> (u16, String) {
        post_as(port, body, ty, "127.0.0.1")
    }

    fn post_as(port: u16, body: &str, ty: &str, host: &str) -> (u16, String) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(s, "POST /invoke HTTP/1.1\r\nHost: {host}\r\nContent-Type: {ty}\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        let code = out.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
        (code, out.split("\r\n\r\n").nth(1).unwrap_or("").to_string())
    }

    use super::phone_client::{hear_json, say, soon, Client, Tls};

    /// Read the phone's socket until `f` finds what it wants.
    fn until(s: &mut Tls, what: &str, mut f: impl FnMut(&Value) -> bool) {
        for _ in 0..400 {
            if f(&hear_json(s)) {
                return;
            }
        }
        panic!("{what}");
    }

    /// The app's own start, a phone paired over TLS, and a chat it follows
    /// while the Mac's page loads again (plan phone-access, ADR 0162).
    #[test]
    fn bridge_a_phone_runs_the_apps_commands_and_keeps_its_chat_when_the_macs_page_reloads() {
        use crew_core::deliver::{testkit, to_chat, Message};
        temp_home();
        let (relay, sock) = testkit::fake_chat("bridge-phone");
        let at = crew_core::chat::relay::socket_path("PHONECHAT");
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        let _ = std::fs::remove_file(&at);
        std::os::unix::fs::symlink(&sock, &at).unwrap();
        crew_core::status::write(&crew_core::status::pane_dir(), &crew_core::status::Pane { view: Some("chat".into()), session: "S1".into(), ..crew_core::status::Pane::new("W", "PHONECHAT") });
        let tell = |t: &str| to_chat(&sock, &Message::Text { text: t.into(), sender: None }).unwrap();

        let (app, webview, _) = build(false);
        crate::phone_app::start(app.handle().clone());
        let p = crate::phone_app::phone();
        p.set_on(true).unwrap();
        assert_eq!(p.view().status, "on", "{}", p.view().message);
        p.setup(true);
        let mut c = Client::new(p);
        c.pair(p, "Pixel 9");
        assert!(!crate::phone_app::looking());
        let (mut s, _) = c.socket(&c.origin());
        assert_eq!(hear_json(&mut s)["t"], "hello");
        soon("a connected phone counts as someone looking", crate::phone_app::looking);

        // The app's own answer, its error, and its refusal.
        say(&mut s, json!({"t": "call", "n": 1, "cmd": "home_dir"}));
        until(&mut s, "home_dir", |v| v["n"] == 1 && v["v"] == json!(crew_core::py::home().to_string_lossy()));
        say(&mut s, json!({"t": "call", "n": 2, "cmd": "pty_scroll", "args": {"id": 999}}));
        until(&mut s, "a command's error", |v| v["n"] == 2 && v["t"] == "err" && v["v"] == "no terminal 999");
        say(&mut s, json!({"t": "call", "n": 3, "cmd": "phone_state"}));
        until(&mut s, "a refusal", |v| v["n"] == 3 && v["t"] == "err");
        app.handle().emit("review:frame", json!({"n": 7})).unwrap();
        until(&mut s, "an event", |v| *v == json!({"t": "event", "event": "review:frame", "payload": {"n": 7}}));

        // The Mac's page and the phone follow one chat.
        invoke(&webview, "chat_attach", json!({"surfaceId": "PHONECHAT", "onEvent": "__CHANNEL__:9"})).unwrap();
        say(&mut s, json!({"t": "call", "n": 4, "cmd": "chat_attach", "args": {"surfaceId": "PHONECHAT", "onEvent": "__CHANNEL__:9"}}));
        let mut seqs = vec![];
        let mut follow = |s: &mut Tls, want: &str| until(s, want, |v| {
            let lines = if v["m"].is_array() { v["m"].as_array().unwrap().clone() } else { vec![v["m"].clone()] };
            assert!(v["c"].is_null() || v["c"] == 9, "in the page's own name: {v}");
            seqs.extend(lines.iter().filter_map(|l| l["event"]["seq"].as_u64()));
            lines.iter().any(|l| l["event"]["kind"] == "text" && l["event"]["text"] == want)
        });
        tell("first");
        follow(&mut s, "echo: first");
        invoke(&webview, "chat_reset", Value::Null).unwrap();
        invoke(&webview, "pty_reset", Value::Null).unwrap();
        tell("second");
        follow(&mut s, "echo: second");
        assert!(seqs.windows(2).all(|w| w[0] < w[1]), "in order, once each: {seqs:?}");
        // A replay leaves out what a later line replaced, so it may have less.
        let mut direct = crew_core::deliver::Conn::open_after(&sock, "t", None, false).unwrap();
        let mut same = 0;
        loop {
            let Some(q) = direct.line().unwrap()["event"]["seq"].as_u64() else { continue };
            assert!(seqs.contains(&q), "line {q} never came: {seqs:?}");
            same += 1;
            if q >= *seqs.last().unwrap() {
                break;
            }
        }
        assert!(same > 10, "both turns were compared: {same}");
        say(&mut s, json!({"t": "call", "n": 5, "cmd": "pty_reset"}));
        until(&mut s, "a reset", |v| v["n"] == 5 && v["t"] == "ok");
        assert_eq!(crate::chat_app::attached_to_phones(), 1, "the Mac's went, the phone's stayed, also after it reset its terminals");
        assert!(!crate::phone_app::stream(tauri::ipc::CallbackFn(9), 0, &tauri::ipc::InvokeResponseBody::Json("1".into())), "the Mac page's own stream is left to it");

        drop(s);
        soon("the phone's attachment ends with its socket", || crate::chat_app::attached_to_phones() == 0);
        soon("and nobody looks", || !crate::phone_app::looking());
        p.quit();
        relay.stop();
    }

    #[test]
    fn bridge_banners_from_many_threads_stay_whole_lines() {
        temp_home();
        let long = "x".repeat(20_000);
        let hs: Vec<_> = (0..8).map(|i| { let l = long.clone(); std::thread::spawn(move || {
            for _ in 0..20 { banner("t", &format!("thread {i}"), &l, Value::Null); }
        }) }).collect();
        for h in hs { h.join().unwrap(); }
        let log = std::fs::read_to_string(dir().join("banners.jsonl")).unwrap();
        let ours = log.lines().filter(|l| l.contains("\"kind\":\"t\"")).count();
        assert!(log.lines().all(|l| serde_json::from_str::<Value>(l).is_ok()), "every line is whole JSON");
        assert_eq!(ours, 160);
    }

    #[test]
    fn bridge_answers_an_async_command_streams_an_emit_and_logs_a_banner() {
        temp_home();
        let (app, webview, subs) = build(false);
        let port = serve(webview, subs, 0).unwrap();

        // An async command with arguments, through POST /invoke: a landing
        // for a folder that is no worktree is none.
        let (code, body) = post(port, r#"{"cmd":"landing_get","args":{"cwd":"/nonexistent/seamux-bridge","merge":"abc"}}"#, "application/json");
        assert_eq!((code, body.as_str()), (200, "null"), "landing_get over the bridge");
        let (code, body) = post(port, r#"{"cmd":"home_dir"}"#, "application/json");
        assert_eq!(code, 200, "a plain command: {body}");
        assert!(body.starts_with('"') && body.ends_with('"'), "home_dir is a string: {body}");
        // An unknown command is an error, not a hang; a text POST is refused.
        // A command that would act on the real desktop is refused, never run.
        let (code, body) = post(port, r#"{"cmd":"open_url","args":{"url":"https://example.com/"}}"#, "application/json");
        assert_eq!(code, 400, "{body}");
        assert!(body.contains("does not reach"), "{body}");
        let (code, _) = post(port, r#"{"cmd":"no_such_command"}"#, "application/json");
        assert_eq!(code, 400);
        let (code, _) = post(port, r#"{"cmd":"home_dir"}"#, "text/plain");
        assert_eq!(code, 415);
        // A rebound name is refused; the page's own localhost port is not.
        let (code, _) = post_as(port, r#"{"cmd":"home_dir"}"#, "application/json", "evil.example:80");
        assert_eq!(code, 403);
        let (code, _) = post_as(port, r#"{"cmd":"home_dir"}"#, "application/json", "localhost:5173");
        assert_eq!(code, 200);
        // A command handed a channel is refused at once, not left waiting.
        let (code, body) = post(port, r#"{"cmd":"new_ws_create","args":{"form":{},"onStep":"__CHANNEL__:9"}}"#, "application/json");
        assert!(code == 400 && body.contains("channel"), "{code} {body}");

        // An emit reaches an open /events stream.
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        write!(s, "GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
        let mut r = BufReader::new(s);
        let mut seen = String::new();
        // Past the headers and the opening comment, so the stream has joined.
        while !seen.contains(": open") {
            r.read_line(&mut seen).unwrap();
        }
        app.handle().emit("review:frame", json!({"n": 7})).unwrap();
        let mut line = String::new();
        while !line.starts_with("data:") {
            line.clear();
            r.read_line(&mut line).unwrap();
        }
        let v: Value = serde_json::from_str(line.trim_start_matches("data:").trim()).unwrap();
        assert_eq!(v, json!({"event": "review:frame", "payload": {"n": 7}}));

        // A banner the app would show lands in banners.jsonl instead.
        // Found by its own title: the other test writes the same log at once.
        assert!(crate::rt::bridged_banner("landing", "the async test's banner", "a body", json!({"ws": "W1"})));
        let log = std::fs::read_to_string(dir().join("banners.jsonl")).unwrap();
        let mine: Value = log.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .find(|v| v["title"] == "the async test's banner").expect("its banner is in the log");
        assert_eq!((mine["kind"].as_str(), mine["ws"].as_str(), mine["body"].as_str()), (Some("landing"), Some("W1"), Some("a body")));
        assert!(dir().starts_with(std::env::temp_dir()), "the banner log is under the test's temp folder");
    }
}
