//! The share server over loopback, driven the way a guest's browser drives
//! it, against a real tmux on a temporary socket (skipped without tmux).
//! Nothing here opens the person's stores: the server reads none, and each
//! test's tmux lives under its own temp dir (lesson L10).

use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use seamux_app::pty::{tmux_bin, Pty, Target};
use seamux_app::share::server::{why, HISTORY_GAP};
use seamux_app::share::ws::{self, Message};
use seamux_app::share::{Level, Options, Share};
use serde_json::{json, Value};

fn have_tmux() -> bool {
    Command::new(tmux_bin()).arg("-V").output().is_ok()
}

fn tmux(sock: &str, args: &[&str]) -> String {
    let o = Command::new(tmux_bin()).arg("-S").arg(sock).args(args).output().unwrap();
    String::from_utf8_lossy(&o.stdout).trim().to_string()
}

/// A tmux server on a temp socket with one session `s` running sh, killed
/// (and its dir removed) when dropped.
struct Tmux {
    dir: std::path::PathBuf,
    sock: String,
}

impl Tmux {
    fn new(tag: &str) -> Tmux {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("seamux-share-{tag}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::create_dir_all(&dir);
        let sock = dir.join("s.sock").to_string_lossy().into_owned();
        tmux(&sock, &["-f", "/dev/null", "new-session", "-d", "-s", "s", "-x", "100", "-y", "30", "sh"]);
        Tmux { dir, sock }
    }
    fn target(&self) -> Target {
        Target { socket: self.sock.clone(), session: "s".into() }
    }
    fn pane(&self) -> String {
        tmux(&self.sock, &["capture-pane", "-p", "-t", "s"])
    }
    fn wait_pane(&self, needle: &str) -> bool {
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end {
            if self.pane().contains(needle) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        false
    }
}

impl Drop for Tmux {
    fn drop(&mut self) {
        tmux(&self.sock, &["kill-server"]);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn opts(t: &Tmux) -> Options {
    let mut o = Options::new(t.target());
    o.knock_wait = Duration::from_secs(5);
    o
}

/// A raw HTTP request; the status line back.
fn http(port: u16, req: &str) -> String {
    let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    c.write_all(req.as_bytes()).unwrap();
    let mut out = String::new();
    let _ = c.read_to_string(&mut out);
    out.lines().next().unwrap_or("").to_string()
}

/// A guest's socket, as a browser holds it.
struct Client {
    c: TcpStream,
    partial: Option<(u8, Vec<u8>)>,
}

impl Client {
    /// Open /ws with this Host and Origin; None when the server refused the
    /// upgrade (its status line is in the Err).
    fn open(port: u16, host: &str, origin: Option<&str>) -> Result<Client, String> {
        let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let origin = origin.map(|o| format!("Origin: {o}\r\n")).unwrap_or_default();
        let req = format!("GET /ws HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n{origin}\r\n");
        c.write_all(req.as_bytes()).unwrap();
        // Read the head byte by byte, so no frame after it is swallowed.
        let mut head = Vec::new();
        let mut b = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            if c.read(&mut b).unwrap_or(0) == 0 {
                break;
            }
            head.push(b[0]);
        }
        let head = String::from_utf8_lossy(&head).to_string();
        if !head.starts_with("HTTP/1.1 101") {
            return Err(head.lines().next().unwrap_or("").to_string());
        }
        assert!(head.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo="), "{head}");
        Ok(Client { c, partial: None })
    }
    fn local(port: u16) -> Client {
        Client::open(port, &format!("127.0.0.1:{port}"), Some(&format!("http://127.0.0.1:{port}"))).unwrap()
    }
    fn text(&mut self, v: Value) {
        ws::write_frame(&mut self.c, ws::OP_TEXT, v.to_string().as_bytes(), Some([3, 1, 4, 1])).unwrap();
    }
    fn keys(&mut self, b: &[u8]) {
        ws::write_frame(&mut self.c, ws::OP_BINARY, b, Some([2, 7, 1, 8])).unwrap();
    }
    fn knock(&mut self, name: &str, token: &str, cols: u16, rows: u16) {
        self.text(json!({"t": "knock", "name": name, "token": token, "cols": cols, "rows": rows}));
    }
    fn next(&mut self) -> Option<Message> {
        ws::read_message(&mut self.c, false, &mut self.partial).ok()
    }
    /// The next JSON message whose t is `t`, collecting terminal bytes seen
    /// on the way into `bytes`.
    fn until(&mut self, t: &str, bytes: &mut Vec<u8>) -> Option<Value> {
        loop {
            match self.next()? {
                Message::Text(s) => {
                    let v: Value = serde_json::from_str(&s).unwrap();
                    if v["t"] == t {
                        return Some(v);
                    }
                }
                Message::Binary(b) => bytes.extend(b),
                Message::Close(_) => return None,
                _ => {}
            }
        }
    }
    /// Terminal bytes until `needle` shows up, or 5 seconds.
    fn screen_until(&mut self, needle: &str) -> bool {
        let end = Instant::now() + Duration::from_secs(5);
        let mut seen = Vec::new();
        self.c.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
        while Instant::now() < end {
            if let Some(Message::Binary(b)) = self.next() {
                seen.extend(b);
                if String::from_utf8_lossy(&seen).contains(needle) {
                    return true;
                }
            }
        }
        false
    }
}

/// Claim the turn for raw keys and wait until this guest holds it.
fn take_turn(c: &mut Client, name: &str) {
    c.text(json!({"t": "turn", "take": true}));
    for _ in 0..20 {
        let v = c.until("turn", &mut Vec::new()).expect("a turn message");
        if v["holder"]["name"] == name {
            return;
        }
    }
    panic!("{name} never got the turn");
}

fn wait_knock(s: &Share) -> u64 {
    let end = Instant::now() + Duration::from_secs(5);
    while Instant::now() < end {
        if let Some(k) = s.state().knocks.first() {
            return k.id;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    panic!("no knock reached the host");
}

/// Knock with `token` and have the host allow it: the admitted message.
fn admit(s: &Share, port: u16, token: &str, name: &str) -> (Client, Value) {
    let mut c = Client::local(port);
    c.knock(name, token, 40, 10);
    assert_eq!(c.until("waiting", &mut Vec::new()).unwrap()["t"], "waiting");
    s.answer(wait_knock(s), true).unwrap();
    let v = c.until("admitted", &mut Vec::new()).expect("admitted");
    (c, v)
}

#[test]
fn refuses_unknown_hosts_foreign_origins_and_anything_but_get() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("refuse");
    let s = Share::start(opts(&t)).unwrap();
    let p = s.port();
    assert!(http(p, &format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\n\r\n")).contains("200"));
    assert!(http(p, "GET /health HTTP/1.1\r\nHost: evil.example\r\n\r\n").contains("403"), "a DNS-rebound Host");
    assert!(http(p, &format!("POST /ws HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\nContent-Length: 0\r\n\r\n")).contains("405"));
    assert!(http(p, &format!("GET /nope HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\n\r\n")).contains("404"));
    let foreign = Client::open(p, &format!("127.0.0.1:{p}"), Some("https://evil.example"));
    assert!(foreign.err().unwrap().contains("403"), "a page on another site opened the socket");
    // The tunnel's hostname is answered once the share is told it.
    assert!(http(p, "GET /health HTTP/1.1\r\nHost: abc.trycloudflare.com\r\n\r\n").contains("403"));
    s.allow_host("abc.trycloudflare.com");
    assert!(http(p, "GET /health HTTP/1.1\r\nHost: abc.trycloudflare.com\r\n\r\n").contains("200"));
    assert!(Client::open(p, "abc.trycloudflare.com", Some("https://abc.trycloudflare.com")).is_ok());
}

#[test]
fn a_bad_token_is_turned_away_before_the_host_hears_of_it() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("badtoken");
    let s = Share::start(opts(&t)).unwrap();
    let mut c = Client::local(s.port());
    c.knock("Mallory", "not-a-token", 80, 24);
    let v = c.until("denied", &mut Vec::new()).unwrap();
    assert_eq!(v["why"], "invite");
    assert!(s.state().knocks.is_empty() && s.state().guests.is_empty());
}

#[test]
fn an_allowed_read_write_guest_types_into_the_pane_and_shows_as_typing() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("rw");
    let changes = Arc::new(AtomicUsize::new(0));
    let mut o = opts(&t);
    let n = changes.clone();
    o.on_change = Arc::new(move || {
        n.fetch_add(1, Ordering::SeqCst);
    });
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let mut c = Client::local(s.port());
    c.knock("  Sam\t", &rw, 40, 10);
    c.until("waiting", &mut Vec::new()).unwrap();
    let st = s.state();
    assert_eq!(st.knocks.len(), 1);
    assert_eq!((st.knocks[0].name.as_str(), st.knocks[0].level), ("Sam", Level::ReadWrite));
    s.answer(st.knocks[0].id, true).unwrap();
    let v = c.until("admitted", &mut Vec::new()).unwrap();
    assert_eq!(v["level"], "read-write");
    assert!(s.state().knocks.is_empty());
    assert_eq!(s.state().guests.len(), 1);
    take_turn(&mut c, "Sam");
    c.keys(b"echo share-$((6*7))\r");
    assert!(t.wait_pane("share-42"), "the guest's keys never reached the pane");
    assert!(c.screen_until("share-42"), "the guest never saw its own output");
    assert!(s.state().guests[0].typing, "a guest who just typed shows as typing");
    std::thread::sleep(Duration::from_millis(2600));
    assert!(!s.state().guests[0].typing, "typing clears after a quiet spell");
    assert!(changes.load(Ordering::SeqCst) >= 4, "the host heard knock, answer, join and typing");
}

#[test]
fn a_denied_or_unanswered_knock_never_gets_in() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("deny");
    let mut o = opts(&t);
    o.knock_wait = Duration::from_millis(600);
    let s = Share::start(o).unwrap();
    let (rw, ro) = s.tokens();
    let mut c = Client::local(s.port());
    c.knock("Bo", &rw, 80, 24);
    c.until("waiting", &mut Vec::new()).unwrap();
    s.answer(wait_knock(&s), false).unwrap();
    assert_eq!(c.until("denied", &mut Vec::new()).unwrap()["why"], "host");
    let mut c = Client::local(s.port());
    c.knock("Al", &ro, 80, 24);
    c.until("waiting", &mut Vec::new()).unwrap();
    assert_eq!(c.until("denied", &mut Vec::new()).unwrap()["why"], "timeout");
    assert!(s.state().guests.is_empty() && s.state().knocks.is_empty());
    assert!(s.answer(999, true).is_err(), "an answer to a knock that is gone");
}

/// A temp folder for a share's prompt log, removed when dropped (L10: no
/// test writes to crew's real state folder).
struct TempDir(std::path::PathBuf);

impl TempDir {
    fn new(tag: &str) -> TempDir {
        static N: AtomicUsize = AtomicUsize::new(0);
        let d = std::env::temp_dir().join(format!("seamux-prompts-{tag}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&d);
        TempDir(d)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The next {t:"prompts"} message whose list has an item with `id` in
/// `state`.
fn prompts_until(c: &mut Client, id: u64, state: &str) -> Option<Value> {
    loop {
        let v = c.until("prompts", &mut Vec::new())?;
        if v["items"].as_array()?.iter().any(|p| p["id"] == id && p["state"] == state) {
            return Some(v);
        }
    }
}

#[test]
fn a_read_write_guests_prompt_reaches_the_pane_with_their_name_and_is_logged() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("prompt");
    let logs = TempDir::new("prompt");
    let mut o = opts(&t);
    o.prompt_log = Some(logs.0.clone());
    o.log_key = "PANE-1".into();
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Sam");
    c.text(json!({"t": "prompt", "text": "  echo sent-$((6*7))  ", "ref": 9}));
    let ok = c.until("prompt-ok", &mut Vec::new()).expect("the prompt was taken");
    assert_eq!(ok["ref"], 9, "the page's ref comes back");
    let id = ok["id"].as_u64().unwrap();
    assert!(t.wait_pane("[Sam] echo sent-$((6*7))"), "the prompt never reached the pane with its name: {}", t.pane());
    let v = prompts_until(&mut c, id, "sent").expect("the guest saw it sent");
    let item = v["items"].as_array().unwrap().iter().find(|p| p["id"] == id).unwrap().clone();
    assert_eq!((item["name"].as_str(), item["text"].as_str(), item["why"].as_str()), (Some("Sam"), Some("echo sent-$((6*7))"), Some("paste")));
    let st = s.state();
    assert_eq!(st.prompts.len(), 1, "the host sees it too");
    let path = s.prompt_log().expect("a log file");
    assert!(path.starts_with(&logs.0) && path.file_name().unwrap().to_string_lossy().starts_with("share-prompts-PANE-1-"), "{path:?}");
    let log = crew_core::share_log::read(&path);
    let ev: Vec<&str> = log.iter().map(|e| e.event.as_str()).collect();
    assert_eq!(ev, ["queued", "sending", "sent"], "on its way is logged before the paste, for crew's hook");
    assert_eq!((log[2].name.as_str(), log[2].via.as_deref(), log[2].guest), ("Sam", Some("paste"), item["guest"].as_u64().unwrap()));
}

#[test]
fn a_read_only_guests_prompt_is_refused_and_never_typed() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("prompt-ro");
    let s = Share::start(opts(&t)).unwrap();
    let (_, ro) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &ro, "Ana");
    c.text(json!({"t": "prompt", "text": "echo ro-prompt", "ref": 1}));
    let v = c.until("prompt-refused", &mut Vec::new()).expect("refused");
    assert_eq!((v["why"].as_str(), v["ref"].as_u64()), (Some("read-only"), Some(1)));
    std::thread::sleep(Duration::from_millis(600));
    assert!(!t.pane().contains("ro-prompt"), "a read-only guest's prompt was typed");
    assert!(s.state().prompts.is_empty());
}

#[test]
fn prompts_go_one_at_a_time_in_order_and_a_dropped_one_never_goes() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("prompt-order");
    let sent = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let gate = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut o = opts(&t);
    let (rec, open) = (sent.clone(), gate.clone());
    // A delivery that waits until the test opens the gate, so the queue
    // behind the first prompt stays put while the host drops one.
    o.deliver = Arc::new(move |from: &seamux_app::share::server::Sender, text: &str| {
        while !open.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(20));
        }
        rec.lock().unwrap().push(format!("{}: {text}", from.name));
        Ok("test".into())
    });
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let (mut sam, _) = admit(&s, s.port(), &rw, "Sam");
    let (mut rin, _) = admit(&s, s.port(), &rw, "Rin");
    sam.text(json!({"t": "prompt", "text": "one"}));
    sam.until("prompt-ok", &mut Vec::new()).unwrap();
    rin.text(json!({"t": "prompt", "text": "two"}));
    let two = rin.until("prompt-ok", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    sam.text(json!({"t": "prompt", "text": "three"}));
    sam.until("prompt-ok", &mut Vec::new()).unwrap();
    // Sam can't drop Rin's; the host can.
    sam.text(json!({"t": "drop", "id": two}));
    assert_eq!(sam.until("prompt-refused", &mut Vec::new()).unwrap()["why"], "not yours");
    s.drop_prompt(two).unwrap();
    assert!(s.drop_prompt(two).is_err(), "a drop of one already gone");
    gate.store(true, Ordering::SeqCst);
    let end = Instant::now() + Duration::from_secs(5);
    while sent.lock().unwrap().len() < 2 && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(*sent.lock().unwrap(), ["Sam: one", "Sam: three"]);
    let states: Vec<(String, String)> = s.state().prompts.iter().map(|p| (p.text.clone(), serde_json::to_value(&p.state).unwrap().as_str().unwrap().to_string())).collect();
    assert_eq!(states, [("one".into(), "sent".into()), ("two".into(), "dropped".into()), ("three".into(), "sent".into())]);
}

/// Review f1: a prompt reaches delivery with no carriage return or escape:
/// a CR would press Enter and an ESC could end the bracketed paste early.
/// What's left of a line break goes in as a paste, where Claude Code keeps
/// it inside the prompt (sh here doesn't ask for bracketed paste, so the
/// pane itself can't show that).
#[test]
fn a_prompt_reaches_delivery_without_control_characters() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("prompt-cr");
    let got = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let mut o = opts(&t);
    let rec = got.clone();
    o.deliver = Arc::new(move |_: &seamux_app::share::server::Sender, text: &str| {
        rec.lock().unwrap().push(text.to_string());
        Ok("test".into())
    });
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Sam");
    c.text(json!({"t": "prompt", "text": "x\recho smuggled\u{1b}[201~\u{3} end"}));
    let id = c.until("prompt-ok", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    assert!(prompts_until(&mut c, id, "sent").is_some());
    assert_eq!(*got.lock().unwrap(), ["x\necho smuggled[201~ end"]);
    assert_eq!(s.state().prompts[0].text, "x\necho smuggled[201~ end", "the log keeps what was delivered");
}

/// Review f4: a kicked guest's waiting prompts are dropped, not delivered.
#[test]
fn a_kicked_guests_waiting_prompts_are_dropped() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("prompt-kick");
    let gate = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let sent = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let mut o = opts(&t);
    let (open, rec) = (gate.clone(), sent.clone());
    o.deliver = Arc::new(move |_: &seamux_app::share::server::Sender, text: &str| {
        while !open.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(20));
        }
        rec.lock().unwrap().push(text.to_string());
        Ok("test".into())
    });
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let (mut sam, _) = admit(&s, s.port(), &rw, "Sam");
    for text in ["one", "two", "three"] {
        sam.text(json!({"t": "prompt", "text": text}));
        sam.until("prompt-ok", &mut Vec::new()).unwrap();
    }
    std::thread::sleep(Duration::from_millis(300));
    let gid = s.state().guests[0].id;
    s.kick(gid).unwrap();
    gate.store(true, Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(*sent.lock().unwrap(), ["one"], "only the prompt already on its way went");
    let st: Vec<(String, String)> = s.state().prompts.iter().map(|p| (serde_json::to_value(&p.state).unwrap().as_str().unwrap().to_string(), p.why.clone())).collect();
    assert_eq!(st, [("sent".into(), "test".into()), ("dropped".into(), "kicked".into()), ("dropped".into(), "kicked".into())]);
}

/// Increment 2: while the hold names a reason, prompts wait, held with that
/// reason for everyone to see; once it clears they go, in order.
#[test]
fn prompts_wait_while_the_hold_says_so_and_go_in_order_once_it_clears() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("prompt-hold");
    let why = Arc::new(std::sync::Mutex::new(String::from("asking")));
    let sent = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let mut o = opts(&t);
    let w = why.clone();
    o.hold = Some(Arc::new(move || w.lock().unwrap().clone()));
    let rec = sent.clone();
    o.deliver = Arc::new(move |_: &seamux_app::share::server::Sender, text: &str| {
        rec.lock().unwrap().push(text.to_string());
        Ok("test".into())
    });
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Sam");
    c.text(json!({"t": "prompt", "text": "one"}));
    let one = c.until("prompt-ok", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    let v = prompts_until(&mut c, one, "held").expect("the guest saw it held");
    assert_eq!(v["items"][0]["why"], "asking");
    c.text(json!({"t": "prompt", "text": "two"}));
    let two = c.until("prompt-ok", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    for reason in ["not-claude", "host-typing"] {
        *why.lock().unwrap() = reason.into();
        let end = Instant::now() + Duration::from_secs(3);
        while !s.state().prompts.iter().all(|p| p.why == reason) && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(s.state().prompts.iter().all(|p| p.why == reason), "every waiting prompt shows {reason}");
    }
    assert!(sent.lock().unwrap().is_empty(), "nothing went while held");
    why.lock().unwrap().clear();
    assert!(prompts_until(&mut c, two, "sent").is_some(), "both went once the hold cleared");
    assert_eq!(*sent.lock().unwrap(), ["one", "two"]);
}

/// Increment 4: once the pane's channel answers the probe, prompts go
/// through it with the sender as meta, ignoring the hold; when it closes,
/// they go by paste again.
#[test]
fn a_live_channel_carries_prompts_and_a_closed_one_falls_back_to_paste() {
    use std::io::{BufRead, BufReader, Write};
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("prompt-channel");
    let dir = TempDir::new("chan");
    std::fs::create_dir_all(&dir.0).unwrap();
    let sock = dir.0.join("ch.sock");
    let listener = std::os::unix::net::UnixListener::bind(&sock).unwrap();
    let pasted = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let mut o = opts(&t);
    o.channel = Some(sock.clone());
    // Claude is "asking": a paste would wait, a channel message doesn't.
    o.hold = Some(Arc::new(|| "asking".to_string()));
    let rec = pasted.clone();
    o.deliver = Arc::new(move |_: &seamux_app::share::server::Sender, text: &str| {
        rec.lock().unwrap().push(text.to_string());
        Ok("test".into())
    });
    let s = Share::start(o).unwrap();
    let (conn, _) = listener.accept().unwrap();
    let mut w = conn.try_clone().unwrap();
    let mut r = BufReader::new(conn);
    let mut line = String::new();
    r.read_line(&mut line).unwrap();
    let probe: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(probe["t"], "probe");
    assert_eq!(s.state().channel, "none", "not live before the reply");
    writeln!(w, "{}", json!({"t": "reply", "text": "something else"})).unwrap();
    writeln!(w, "{}", json!({"t": "reply", "text": probe["nonce"]})).unwrap();
    let end = Instant::now() + Duration::from_secs(5);
    while s.state().channel != "live" && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(s.state().channel, "live");
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Sam");
    c.text(json!({"t": "prompt", "text": "fix the header"}));
    let one = c.until("prompt-ok", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    line.clear();
    r.read_line(&mut line).unwrap();
    let m: Value = serde_json::from_str(&line).unwrap();
    assert_eq!((m["t"].as_str(), m["text"].as_str(), m["meta"]["sender"].as_str()), (Some("message"), Some("fix the header"), Some("Sam")));
    assert!(prompts_until(&mut c, one, "sent").is_some(), "sent by channel while the hold says asking");
    assert!(pasted.lock().unwrap().is_empty());
    // The channel closes (Claude exited) and a prompt comes at once: whether
    // its write fails or the link noticed first, it goes back to the paste
    // path and waits for the hold, never pasted into the bare shell.
    let _ = w.shutdown(std::net::Shutdown::Both);
    drop((w, r));
    c.text(json!({"t": "prompt", "text": "two"}));
    let two = c.until("prompt-ok", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    assert!(prompts_until(&mut c, two, "held").is_some(), "a paste waits for the hold (channel={}, prompts={:?})", s.state().channel, s.state().prompts);
    assert!(pasted.lock().unwrap().is_empty());
    assert_eq!(s.state().channel, "none");
    // The channel is still there: the share connects again and probes at
    // once, and the held prompt goes through it once Claude answers.
    let (conn, _) = listener.accept().unwrap();
    let mut w = conn.try_clone().unwrap();
    let mut r = BufReader::new(conn);
    line.clear();
    r.read_line(&mut line).unwrap();
    let probe: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(probe["t"], "probe", "a new connection is probed at once");
    writeln!(w, "{}", json!({"t": "reply", "text": probe["nonce"]})).unwrap();
    line.clear();
    r.read_line(&mut line).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["text"], "two");
    assert!(prompts_until(&mut c, two, "sent").is_some());
    assert!(pasted.lock().unwrap().is_empty());
}

/// Increment 5: one guest at a time holds the raw keys.
#[test]
fn raw_keys_need_the_turn_which_is_claimed_free_only_lapses_and_the_host_clears() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("turns");
    let s = Share::start(opts(&t)).unwrap();
    let (rw, ro) = s.tokens();
    let (mut a, _) = admit(&s, s.port(), &rw, "Sam");
    let (mut b, _) = admit(&s, s.port(), &rw, "Rin");
    // No turn: keys never reach the pane, and Sam hears nobody holds it.
    a.keys(b"echo noturn-$((6*7))\r");
    let v = a.until("turn-needed", &mut Vec::new()).expect("told they need the turn");
    assert_eq!(v["holder"], Value::Null);
    take_turn(&mut a, "Sam");
    assert_eq!(s.state().turn.map(|t| t.name), Some("Sam".into()));
    // Rin can't take a held turn, and Rin's keys don't land.
    b.text(json!({"t": "turn", "take": true}));
    let v = b.until("turn-refused", &mut Vec::new()).unwrap();
    assert_eq!((v["why"].as_str(), v["holder"]["name"].as_str()), (Some("held"), Some("Sam")));
    b.keys(b"echo rin-$((6*7))\r");
    a.keys(b"echo sam-$((6*7))\r");
    assert!(t.wait_pane("sam-42"), "the holder's keys land");
    std::thread::sleep(Duration::from_millis(300));
    let pane = t.pane();
    assert!(!pane.contains("noturn-42") && !pane.contains("rin-42"), "keys without the turn reached the pane:\n{pane}");
    // Release, then Rin takes it; the host clears it.
    a.text(json!({"t": "turn", "release": true}));
    let end = Instant::now() + Duration::from_secs(3);
    while s.state().turn.is_some() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(s.state().turn.is_none(), "released");
    take_turn(&mut b, "Rin");
    s.clear_turn();
    assert!(s.state().turn.is_none(), "the host cleared it");
    let v = b.until("turn", &mut Vec::new()).unwrap();
    assert_eq!((v["holder"].clone(), v["why"].as_str()), (Value::Null, Some("cleared")), "every guest hears the host took it back");
    // A read-only guest never gets it.
    let (mut r, _) = admit(&s, s.port(), &ro, "Lee");
    r.text(json!({"t": "turn", "take": true}));
    assert_eq!(r.until("turn-refused", &mut Vec::new()).unwrap()["why"], "read-only");
    // The holder leaving frees it.
    take_turn(&mut a, "Sam");
    drop(a);
    let end = Instant::now() + Duration::from_secs(5);
    while s.state().turn.is_some() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(s.state().turn.is_none(), "a holder who left frees the turn");
    assert_eq!(seamux_app::share::server::TURN_LAPSE, Duration::from_secs(20), "the lapse the plan names");
}

#[test]
fn a_turn_lapses_without_keys_and_a_key_keeps_it() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("lapse");
    let mut o = opts(&t);
    o.turn_lapse = Duration::from_millis(1200);
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let (mut a, _) = admit(&s, s.port(), &rw, "Sam");
    take_turn(&mut a, "Sam");
    // Keys every 400 ms keep it past the lapse.
    for _ in 0..5 {
        std::thread::sleep(Duration::from_millis(400));
        a.keys(b" ");
    }
    assert!(s.state().turn.is_some(), "a key keeps the turn");
    let v = loop {
        let v = a.until("turn", &mut Vec::new()).expect("told when it lapses");
        if v["holder"].is_null() {
            break v;
        }
    };
    assert!(v["holder"].is_null());
    assert_eq!(v["why"], "lapsed", "the guest hears why");
    assert!(s.state().turn.is_none(), "no key for the lapse frees it");
}

#[test]
fn a_failed_delivery_is_marked_and_the_next_prompt_still_goes() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("prompt-fail");
    let mut o = opts(&t);
    o.deliver = Arc::new(|_: &seamux_app::share::server::Sender, text: &str| if text == "bad" { Err("tmux said no".into()) } else { Ok("test".into()) });
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Sam");
    c.text(json!({"t": "prompt", "text": "bad"}));
    let bad = c.until("prompt-ok", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    c.text(json!({"t": "prompt", "text": "good"}));
    let good = c.until("prompt-ok", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    assert!(prompts_until(&mut c, good, "sent").is_some());
    let p = s.state().prompts.into_iter().find(|p| p.id == bad).unwrap();
    assert_eq!(serde_json::to_value(&p.state).unwrap(), "failed");
    assert_eq!(p.why, "tmux said no");
}

/// The server's own layer, which is the only one by default (tmux's
/// read-only flag is off): a read-only guest's keys never reach the pane.
/// The tmux layer alone is proved in pty.rs.
#[test]
fn the_server_drops_a_read_only_guests_keys_on_its_own() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("ro");
    let o = opts(&t);
    assert!(!o.tmux_read_only, "off by default");
    let s = Share::start(o).unwrap();
    let (_, ro) = s.tokens();
    let (mut c, v) = admit(&s, s.port(), &ro, "Ana");
    assert_eq!(v["level"], "read-only");
    c.keys(b"echo ro-$((6*7))\r");
    std::thread::sleep(Duration::from_millis(800));
    let pane = t.pane();
    assert!(!pane.contains("ro-42") && !pane.contains("echo ro-"), "a read-only guest typed: {pane}");
    assert!(!s.state().guests[0].typing);
}

#[test]
fn a_small_guest_leaves_the_hosts_window_its_size() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("size");
    let mut host = Pty::attach(&t.target(), 100, 30, true).unwrap();
    let mut hr = host.reader().unwrap();
    std::thread::spawn(move || {
        let mut b = [0u8; 4096];
        while matches!(hr.read(&mut b), Ok(n) if n > 0) {}
    });
    host.write(b"echo host-up\r").unwrap();
    assert!(t.wait_pane("host-up"));
    let size = || tmux(&t.sock, &["display-message", "-p", "-t", "s", "#{window_width}x#{window_height}"]);
    let before = size();
    let s = Share::start(opts(&t)).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Phone");
    c.text(json!({"t": "resize", "cols": 30, "rows": 12}));
    take_turn(&mut c, "Phone");
    c.keys(b"echo small-$((6*7))\r");
    assert!(t.wait_pane("small-42"));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(size(), before, "the guest resized the host's window");
}

#[test]
fn a_kicked_guest_is_told_and_its_client_goes() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("kick");
    let s = Share::start(opts(&t)).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, v) = admit(&s, s.port(), &rw, "Sam");
    let clients = || tmux(&t.sock, &["list-clients"]).lines().count();
    // The guest's client registers with tmux a moment after it starts.
    let end = Instant::now() + Duration::from_secs(5);
    while Instant::now() < end && clients() == 0 {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(clients(), 1);
    s.kick(v["id"].as_u64().unwrap()).unwrap();
    assert_eq!(c.until("ended", &mut Vec::new()).unwrap()["why"], why::KICKED);
    let end = Instant::now() + Duration::from_secs(5);
    while Instant::now() < end && (clients() > 0 || !s.state().guests.is_empty()) {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(clients(), 0, "the kicked guest's tmux client is still attached");
    assert!(s.state().guests.is_empty());
    assert!(s.kick(v["id"].as_u64().unwrap()).is_err());
}

#[test]
fn new_links_retire_the_old_tokens_and_keep_guests_in() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("renew");
    let s = Share::start(opts(&t)).unwrap();
    let (rw, _) = s.tokens();
    let (_c, _) = admit(&s, s.port(), &rw, "Sam");
    let (l_rw, l_ro) = s.links("https://abc.trycloudflare.com/");
    assert_eq!(l_rw, format!("https://abc.trycloudflare.com/#join={rw}"));
    assert!(l_ro.starts_with("https://abc.trycloudflare.com/#join="));
    s.new_links();
    assert_ne!(s.tokens().0, rw);
    let mut late = Client::local(s.port());
    late.knock("Late", &rw, 80, 24);
    assert_eq!(late.until("denied", &mut Vec::new()).unwrap()["why"], "invite");
    assert_eq!(s.state().guests.len(), 1, "a guest already in stays in");
}

#[test]
fn stop_and_expiry_end_every_guest_and_close_the_port() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("stop");
    let s = Share::start(opts(&t)).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Sam");
    let port = s.port();
    s.stop();
    assert_eq!(c.until("ended", &mut Vec::new()).unwrap()["why"], why::STOPPED);
    assert!(!s.state().live);
    std::thread::sleep(Duration::from_millis(300));
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err(), "the port is still open after stop");

    let mut o = opts(&t);
    o.ttl = Duration::from_millis(1500);
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Sam");
    assert_eq!(c.until("ended", &mut Vec::new()).unwrap()["why"], why::EXPIRED);
    assert_eq!(s.ended(), Some(why::EXPIRED));
}

/// A socket that pings but never knocks is closed at the hello deadline,
/// however often it pings (review f1): no slot is held without a token.
#[test]
fn a_socket_that_only_pings_is_closed_at_the_hello_deadline() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("pings");
    let mut o = opts(&t);
    o.hello_wait = Duration::from_millis(1200);
    let s = Share::start(o).unwrap();
    let mut c = Client::local(s.port());
    // Set once, while the socket is surely open: macOS refuses the call
    // (EINVAL) on a socket the server has already closed.
    c.c.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
    let start = Instant::now();
    let mut closed = false;
    while start.elapsed() < Duration::from_secs(5) {
        if ws::write_frame(&mut c.c, ws::OP_PING, b"x", Some([1, 2, 3, 4])).is_err() {
            closed = true;
            break;
        }
        match ws::read_message(&mut c.c, false, &mut c.partial) {
            Ok(Message::Close(_)) => {
                closed = true;
                break;
            }
            Err(e) if !matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                closed = true;
                break;
            }
            _ => {}
        }
    }
    assert!(closed, "a pinging socket outlived the hello deadline");
    assert!(start.elapsed() < Duration::from_secs(3), "closed only after {:?}", start.elapsed());
}

/// A guest who closes the tab while waiting leaves the host's list soon,
/// not when the knock's wait runs out (review f4).
#[test]
fn a_knock_whose_guest_left_drops_off_the_hosts_list() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("left");
    let mut o = opts(&t);
    o.knock_wait = Duration::from_secs(60);
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let mut c = Client::local(s.port());
    c.knock("Gone", &rw, 80, 24);
    c.until("waiting", &mut Vec::new()).unwrap();
    wait_knock(&s);
    // A browser closing its tab sends a Close frame first, and may keep the
    // connection a moment after: the knock must go on the frame alone.
    ws::write_frame(&mut c.c, ws::OP_CLOSE, &ws::close_payload(1001), Some([5, 6, 7, 8])).unwrap();
    let end = Instant::now() + Duration::from_secs(3);
    while Instant::now() < end && !s.state().knocks.is_empty() {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(s.state().knocks.is_empty(), "the knock of a guest who left is still listed");
    drop(c);
}

/// A knock trickled one byte at a time is cut off at the hello deadline,
/// not given the whole deadline again for every byte (review f8).
#[test]
fn a_knock_trickled_byte_by_byte_is_cut_off_at_the_deadline() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("trickle");
    let mut o = opts(&t);
    o.hello_wait = Duration::from_millis(1200);
    let s = Share::start(o).unwrap();
    let mut c = Client::local(s.port());
    let mut wire = Vec::new();
    ws::write_frame(&mut wire, ws::OP_TEXT, &[b' '; 2000], Some([1, 2, 3, 4])).unwrap();
    let start = Instant::now();
    let mut cut = false;
    for b in wire {
        if c.c.write_all(&[b]).is_err() {
            cut = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(400));
        if start.elapsed() > Duration::from_secs(4) {
            break;
        }
    }
    assert!(cut, "a trickled knock was still being read after {:?}", start.elapsed());
}

/// The whole raw response to a GET of `path` on 127.0.0.1.
fn get_all(port: u16, path: &str) -> String {
    let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    c.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes()).unwrap();
    let mut out = Vec::new();
    let _ = c.read_to_end(&mut out);
    String::from_utf8_lossy(&out).into_owned()
}

#[test]
fn the_guest_page_and_its_assets_are_served_and_nothing_else_of_the_bundle() {
    use seamux_app::share::server::{asset_name, assets_from_dir};
    if !have_tmux() {
        return;
    }
    // A built UI of its own: the real dist may be absent or stale.
    let dir = std::env::temp_dir().join(format!("seamux-share-dist-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(dir.join("guest.html"), "<!doctype html><title>guest</title><script type=module src=/assets/guest-abc.js></script>").unwrap();
    std::fs::write(dir.join("index.html"), "the host's own page").unwrap();
    std::fs::write(dir.join("assets/guest-abc.js"), "console.log(1)").unwrap();
    std::fs::write(dir.join("assets/guest-abc.css"), "body{}").unwrap();
    std::fs::write(dir.join("secret.txt"), "nope").unwrap();
    let t = Tmux::new("assets");
    let mut o = opts(&t);
    o.assets = Some(assets_from_dir(dir.clone()));
    o.title = "seamux · dev".into();
    let s = Share::start(o).unwrap();
    let port = s.port();

    let page = get_all(port, "/");
    assert!(page.starts_with("HTTP/1.1 200"), "{page}");
    assert!(page.contains("<title>guest</title>"));
    let csp = page.lines().find(|l| l.starts_with("Content-Security-Policy:")).expect("a CSP on the page");
    assert!(csp.contains("script-src 'self'") && csp.contains("frame-ancestors 'none'"), "{csp}");
    assert!(csp.contains(&format!("wss://127.0.0.1:{port}")), "the socket only to this host: {csp}");
    let js = get_all(port, "/assets/guest-abc.js");
    assert!(js.starts_with("HTTP/1.1 200") && js.contains("text/javascript") && js.ends_with("console.log(1)"), "{js}");
    assert!(get_all(port, "/assets/guest-abc.css").contains("text/css"));
    for bad in ["/index.html", "/guest.html", "/secret.txt", "/assets/../secret.txt", "/assets/..%2fsecret.txt", "/assets/", "/assets/.hidden", "/assets/a/b.js", "/assets/missing.js"] {
        assert!(get_all(port, bad).starts_with("HTTP/1.1 404"), "{bad} is not served");
    }
    assert_eq!(asset_name("/assets/guest-abc.js"), Some("guest-abc.js"));
    assert_eq!(asset_name("/assets/a%2fb"), None);

    // The admitted message names the share.
    let (_c, v) = admit(&s, port, &s.tokens().0, "Sam");
    assert_eq!(v["title"], "seamux · dev");
    drop(s);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn without_a_built_page_the_root_is_a_placeholder() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("noassets");
    let s = Share::start(opts(&t)).unwrap();
    let page = get_all(s.port(), "/");
    assert!(page.starts_with("HTTP/1.1 200") && page.contains("Open the invite link"), "{page}");
    assert!(get_all(s.port(), "/assets/guest-abc.js").starts_with("HTTP/1.1 404"));
}

/// The manual check's host, never run by the suite: a loopback share of a
/// temp tmux session serving the built guest page (app/dist), which allows
/// every knock and kicks a guest named "Kick Me" a moment after it joins.
/// It writes {port, rw, ro} to $SEAMUX_GUEST_HOST/host.json and the pane's
/// text to $SEAMUX_GUEST_HOST/pane.txt as it goes, and stops when
/// $SEAMUX_GUEST_HOST/stop appears (or after 3 minutes). Run it with:
///   SEAMUX_GUEST_HOST=<dir> cargo test -p seamux-app --test share_server guest_page_host -- --ignored
#[test]
#[ignore]
fn guest_page_host() {
    use seamux_app::share::server::assets_from_dir;
    let out = std::path::PathBuf::from(std::env::var("SEAMUX_GUEST_HOST").expect("SEAMUX_GUEST_HOST"));
    std::fs::create_dir_all(&out).unwrap();
    let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../dist");
    assert!(dist.join("guest.html").is_file(), "build the UI first (cd app && npm run build)");
    let t = Tmux::new("guest-page");
    // SEAMUX_GUEST_MODE=chat shares a chat pane instead (guest_host.sh chat,
    // the app-guest-chat-browser check): a fake relay with the fixture's
    // question waiting, and ops.json beside host.json holds what reached it.
    let chat = std::env::var("SEAMUX_GUEST_MODE").is_ok_and(|m| m == "chat");
    let relay = chat.then(|| FakeRelay::open_question(&t.dir));
    let mut o = match &relay {
        Some(r) => chat_opts(&t, r),
        None => opts(&t),
    };
    o.knock_wait = Duration::from_secs(60);
    o.assets = Some(assets_from_dir(dist));
    o.title = "seamux · guest-page check".into();
    // A transcript for the pane while it is on the alternate screen (plan
    // share-guest-transcript), from $SEAMUX_TRANSCRIPT when set.
    if let Ok(p) = std::env::var("SEAMUX_TRANSCRIPT") {
        o.transcript = Some(Arc::new(move || Some(std::path::PathBuf::from(&p))));
    }
    let s = Share::start(o).unwrap();
    let (rw, ro) = s.tokens();
    std::fs::write(out.join("host.json"), json!({"port": s.port(), "rw": rw, "ro": ro}).to_string()).unwrap();
    let mut seen_kick: Option<(u64, Instant)> = None;
    let end = Instant::now() + Duration::from_secs(180);
    while Instant::now() < end && !out.join("stop").exists() {
        let st = s.state();
        for k in &st.knocks {
            let _ = s.answer(k.id, true);
        }
        if let Some(g) = st.guests.iter().find(|g| g.name == "Kick Me") {
            match seen_kick {
                Some((id, at)) if id == g.id && at.elapsed() > Duration::from_millis(1500) => {
                    let _ = s.kick(g.id);
                }
                Some((id, _)) if id == g.id => {}
                _ => seen_kick = Some((g.id, Instant::now())),
            }
        }
        let _ = std::fs::write(out.join("pane.txt"), t.pane());
        std::fs::write(out.join("guests.json"), serde_json::to_string(&st.guests.iter().map(|g| &g.name).collect::<Vec<_>>()).unwrap()).unwrap();
        std::fs::write(out.join("prompts.json"), serde_json::to_string(&st.prompts).unwrap()).unwrap();
        if let Some(r) = &relay {
            // Whole or not at all: the browser script reads it between writes.
            std::fs::write(out.join("ops.json.tmp"), serde_json::to_string(&*r.ops.lock().unwrap()).unwrap()).unwrap();
            std::fs::rename(out.join("ops.json.tmp"), out.join("ops.json")).unwrap();
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn the_share_ends_when_its_session_does() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("gone");
    let s = Share::start(opts(&t)).unwrap();
    let port = s.port();
    let (mut c, _) = admit(&s, port, &s.tokens().0, "Sam");
    tmux(&t.sock, &["kill-session", "-t", "s"]);
    let end = Instant::now() + Duration::from_secs(8);
    while s.ended().is_none() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(s.ended(), Some(why::EXITED), "the share ended with its session");
    assert_eq!(c.until("ended", &mut Vec::new()).map(|v| v["why"].clone()), Some(json!("exited")));
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err() || http(port, &format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n")).is_empty(), "the port closed");
}

#[test]
fn knock_ids_never_repeat_across_shares() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("ids");
    let first = {
        let s = Share::start(opts(&t)).unwrap();
        let mut c = Client::local(s.port());
        c.knock("A", &s.tokens().0, 40, 10);
        let id = wait_knock(&s);
        s.stop();
        id
    };
    let s = Share::start(opts(&t)).unwrap();
    let mut c = Client::local(s.port());
    c.knock("B", &s.tokens().0, 40, 10);
    let second = wait_knock(&s);
    assert_ne!(first, second, "a banner from the first share can't answer the second's knock");
    assert!(s.answer(first, true).is_err());
}

/// Print rows h1..h<n> in the pane and wait until the last is on screen, so
/// the early ones have scrolled into history.
fn fill_history(t: &Tmux, n: u32) {
    tmux(&t.sock, &["send-keys", "-t", "s", &format!("i=1; while [ $i -le {n} ]; do echo h$i; i=$((i+1)); done"), "Enter"]);
    assert!(t.wait_pane(&format!("h{n}")), "rows printed");
}

fn in_mode(t: &Tmux) -> String {
    tmux(&t.sock, &["display-message", "-p", "-t", "s", "#{pane_in_mode}"])
}

#[test]
fn a_guest_reads_the_panes_history_without_moving_anyone() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("history");
    let s = Share::start(opts(&t)).unwrap();
    let port = s.port();
    let (rw, ro) = s.tokens();
    let (mut a, _) = admit(&s, port, &rw, "Sam");
    fill_history(&t, 200);
    a.text(json!({"t": "history", "lines": 2000}));
    let v = a.until("history", &mut Vec::new()).expect("a history reply");
    let data = v["data"].as_str().unwrap();
    assert!(data.contains("h1\r\n") || data.starts_with("h1") || data.contains("\r\nh1\r"), "the earliest rows are there");
    assert!(v["rows"].as_u64().unwrap() >= 150, "{}", v["rows"]);
    assert!(!data.contains("h200"), "the screen's rows are not history");
    assert_eq!(in_mode(&t), "0", "the host's pane never entered copy mode");

    // A read-only guest may read history too; a small N gives the newest rows.
    let (mut b, _) = admit(&s, port, &ro, "Ana");
    b.text(json!({"t": "history", "lines": 5}));
    let v = b.until("history", &mut Vec::new()).expect("a read-only guest's reply");
    assert_eq!(v["rows"], 5);
    assert_eq!(in_mode(&t), "0");
}

#[test]
fn history_requests_are_clamped_paced_and_never_break_the_session() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("histpace");
    let s = Share::start(opts(&t)).unwrap();
    let port = s.port();
    let (mut a, _) = admit(&s, port, &s.tokens().0, "Sam");
    fill_history(&t, 60);
    // Zero and nonsense ask for at least one row; a huge N is clamped.
    a.text(json!({"t": "history", "lines": 0}));
    assert_eq!(a.until("history", &mut Vec::new()).unwrap()["rows"], 1);
    std::thread::sleep(HISTORY_GAP + Duration::from_millis(50));
    a.text(json!({"t": "history", "lines": 999_999_999u64}));
    assert!(a.until("history", &mut Vec::new()).unwrap()["rows"].as_u64().unwrap() > 1);
    // Two at once: the second, too soon, is answered busy, with no rows;
    // each reply echoes its request's id.
    std::thread::sleep(HISTORY_GAP + Duration::from_millis(50));
    a.text(json!({"t": "history", "lines": 3, "id": 7}));
    a.text(json!({"t": "history", "lines": 4, "id": 8}));
    let mut replies = Vec::new();
    while replies.len() < 2 {
        replies.push(a.until("history", &mut Vec::new()).expect("a reply to each request"));
    }
    let by = |id: u64| replies.iter().find(|r| r["id"] == id).cloned().unwrap();
    assert_eq!((by(7)["rows"].clone(), by(7)["busy"].clone()), (json!(3), Value::Null));
    assert_eq!((by(8)["busy"].clone(), by(8)["rows"].clone()), (json!(true), Value::Null), "the too-soon one is busy");
    // A malformed request is ignored and the guest still types.
    a.c.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    a.text(json!({"t": "history", "lines": "lots"}));
    take_turn(&mut a, "Sam");
    a.keys(b"echo still-here\r");
    assert!(t.wait_pane("still-here"));
    assert!(s.state().guests.iter().any(|g| g.name == "Sam"));
}

#[test]
fn a_pane_with_no_history_gives_no_rows() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("nohist");
    let s = Share::start(opts(&t)).unwrap();
    let (mut a, _) = admit(&s, s.port(), &s.tokens().1, "Ana");
    a.text(json!({"t": "history", "lines": 100}));
    let v = a.until("history", &mut Vec::new()).unwrap();
    assert_eq!((v["rows"].clone(), v["data"].clone()), (json!(0), json!("")), "not one phantom blank row");
}

#[test]
fn a_history_reply_stays_under_its_cap_once_escaped() {
    use seamux_app::share::server::{history, HISTORY_MAX_BYTES};
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("histcap");
    // Rows thick with colour escapes, which JSON escapes six bytes each.
    tmux(&t.sock, &["set-option", "-g", "history-limit", "10000"]);
    tmux(&t.sock, &["send-keys", "-t", "s", "e=''; j=0; while [ $j -lt 24 ]; do e=\"$e\\033[3$((j%8))m#\"; j=$((j+1)); done; i=0; while [ $i -lt 6000 ]; do printf \"$e\\033[0m row%06d\\n\" $i; i=$((i+1)); done; echo done-filling", "Enter"]);
    // 6000 rows from sh take a while on a loaded machine (lesson L8).
    // A row that is the word alone: the typed command line holds it too.
    let done = || t.pane().lines().any(|l| l.trim() == "done-filling");
    let end = Instant::now() + Duration::from_secs(120);
    while !done() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(200));
    }
    assert!(done(), "the pane finished filling");
    let (data, rows) = history(&t.target(), 10_000, None);
    assert!(rows > 100, "{rows}");
    let sent = json!({"t": "history", "data": data, "rows": rows}).to_string();
    assert!(sent.len() <= HISTORY_MAX_BYTES + 64, "{} bytes", sent.len());
    assert!(!data.contains("row000000") && rows < 5900, "the oldest rows were dropped to fit: {rows} rows");
    assert!(data.contains("row0059"), "the newest history rows are kept");
}

/// A pane whose program is on the alternate screen with the mouse on, as
/// Claude Code full screen is: the shell switches screens and waits.
fn go_alt(t: &Tmux) {
    // The program as a script: one short line to type, nothing for tmux or
    // the shell to misread. It waits on a line of input, then leaves.
    let script = t.dir.join("alt.sh");
    std::fs::write(&script, "printf '\\033[?1049h\\033[?1000h\\033[?1006h'\necho on-the-alt-screen\nread x\nprintf '\\033[?1049l'\n").unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    while !t.pane().trim_end().ends_with('$') && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    let sent = Command::new(tmux_bin()).arg("-S").arg(&t.sock).args(["send-keys", "-t", "s", &format!("sh {}", script.display()), "Enter"]).output().unwrap();
    let said = format!("send-keys: {} {}", sent.status, String::from_utf8_lossy(&sent.stderr));
    let end = Instant::now() + Duration::from_secs(10);
    while tmux(&t.sock, &["display-message", "-p", "-t", "s", "#{alternate_on}"]) != "1" && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(tmux(&t.sock, &["display-message", "-p", "-t", "s", "#{alternate_on}"]), "1", "on the alternate screen ({said}): {}", t.pane());
}

/// A transcript like a Claude session's, in the tmux test's own temp dir.
fn fixture_transcript(t: &Tmux) -> std::path::PathBuf {
    let p = t.dir.join("session.jsonl");
    let lines = [
        json!({"type": "user", "message": {"content": "hello from the transcript"}}),
        json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "a reply in the transcript"}, {"type": "tool_use", "name": "Bash", "input": {"command": "ls -la"}}]}}),
        json!({"type": "user", "message": {"content": [{"type": "tool_result", "content": "one\ntwo\nthree\nfour\nfive\nsix"}]}}),
    ];
    std::fs::write(&p, lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n")).unwrap();
    p
}

#[test]
fn a_claude_pane_on_the_alternate_screen_gives_its_transcript() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("transcript");
    let path = fixture_transcript(&t);
    let mut o = opts(&t);
    let p = path.clone();
    o.transcript = Some(Arc::new(move || Some(p.clone())));
    let s = Share::start(o).unwrap();
    let (mut a, _) = admit(&s, s.port(), &s.tokens().1, "Ana");
    fill_history(&t, 60);
    go_alt(&t);
    a.text(json!({"t": "history", "id": 1, "lines": 2000}));
    let v = a.until("history", &mut Vec::new()).unwrap();
    let data = v["data"].as_str().unwrap();
    assert!(data.contains("hello from the transcript") && data.contains("a reply in the transcript"), "{data}");
    assert!(data.contains("Bash") && data.contains("ls -la") && data.contains("four") && !data.contains("five\r") && data.contains("2 more lines"), "{data}");
    assert!(!data.contains("h1\r"), "not tmux's history");
    assert_eq!(in_mode(&t), "0", "the host's pane never entered copy mode");
    // A small N gives the transcript's newest rows.
    std::thread::sleep(HISTORY_GAP + Duration::from_millis(50));
    a.text(json!({"t": "history", "id": 2, "lines": 1}));
    let v = a.until("history", &mut Vec::new()).unwrap();
    assert_eq!(v["rows"], 1);
    assert!(v["data"].as_str().unwrap().contains("2 more lines"));

    // Back on the normal screen, the same pane gives tmux's history again.
    tmux(&t.sock, &["send-keys", "-t", "s", "Enter"]);
    let end = Instant::now() + Duration::from_secs(10);
    while tmux(&t.sock, &["display-message", "-p", "-t", "s", "#{alternate_on}"]) != "0" && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    std::thread::sleep(HISTORY_GAP + Duration::from_millis(50));
    a.text(json!({"t": "history", "id": 3, "lines": 2000}));
    let v = a.until("history", &mut Vec::new()).unwrap();
    let data = v["data"].as_str().unwrap();
    assert!(data.contains("h1") && !data.contains("hello from the transcript"), "tmux's rows off the alternate screen");
}

#[test]
fn an_alternate_screen_pane_with_no_transcript_keeps_tmuxs_history() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("notranscript");
    let mut o = opts(&t);
    o.transcript = Some(Arc::new(|| None));
    let s = Share::start(o).unwrap();
    let (mut a, _) = admit(&s, s.port(), &s.tokens().1, "Ana");
    go_alt(&t);
    a.text(json!({"t": "history", "id": 1, "lines": 100}));
    let v = a.until("history", &mut Vec::new()).unwrap();
    // No transcript: tmux's rows (here the normal screen's few rows of history).
    let hist: u64 = tmux(&t.sock, &["display-message", "-p", "-t", "s", "#{history_size}"]).parse().unwrap();
    assert_eq!(v["rows"].as_u64().unwrap(), hist.min(100), "tmux's rows, as without a transcript");
    assert!(!v["data"].as_str().unwrap().contains("› "), "no transcript rows");
}

/// Keys sent from outside any client (seamux answering Claude from a
/// notification, the ! menu) still reach a shared pane while a read-only
/// guest is attached. With tmux's read-only flag on, tmux could act
/// through the guest's client and refuse: "client is read-only".
#[test]
fn keys_sent_from_outside_reach_the_pane_with_a_read_only_guest_in() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("rooutside");
    let s = Share::start(opts(&t)).unwrap();
    let (mut c, _) = admit(&s, s.port(), &s.tokens().1, "Ana");
    // Several rounds, the guest's client made the most recently active
    // each time (output reaches it, and it resizes), as when the refusal
    // was seen: tmux picks a client to act through by its activity.
    for i in 0..5 {
        tmux(&t.sock, &["send-keys", "-t", "s", &format!("echo warm-{i}"), "Enter"]);
        c.text(json!({"t": "resize", "cols": 70 + i, "rows": 20}));
        std::thread::sleep(Duration::from_millis(300));
        let sent = Command::new(tmux_bin()).arg("-S").arg(&t.sock).args(["send-keys", "-t", "s", &format!("echo from-{}-outside", 40 + i), "Enter"]).output().unwrap();
        assert!(sent.status.success(), "round {i}: send-keys: {}", String::from_utf8_lossy(&sent.stderr));
        assert!(t.wait_pane(&format!("from-{}-outside", 40 + i)), "round {i}: the keys reached the pane: {}", t.pane());
    }
    // And the guest still types nothing.
    c.keys(b"echo ro-typed\r");
    std::thread::sleep(Duration::from_millis(800));
    assert!(!t.pane().contains("ro-typed"));
}

// ------------------------------------------------------------ chat shares
// (plan chat-share): a chat pane's guests get its relay's lines and run its
// allowed commands, against a fake relay on a temp socket.

/// A relay stand-in: hello and the fixture's events (each with a raw line,
/// and one unknown line) to every client, then nothing; a full client's
/// ops are kept and answered ok.
struct FakeRelay {
    sock: std::path::PathBuf,
    ops: Arc<std::sync::Mutex<Vec<Value>>>,
    readers: Arc<std::sync::Mutex<Vec<std::os::unix::net::UnixStream>>>,
}

impl FakeRelay {
    fn start(dir: &std::path::Path) -> FakeRelay {
        FakeRelay::serve(dir, false)
    }
    /// The relay with the fixture's question still waiting: the replay
    /// stops at it, and its hello lists it pending. Each send and answer
    /// makes the event the relay makes (sent, answered) for every reader,
    /// as the real relay does (crew-core chat/relay.rs).
    fn open_question(dir: &std::path::Path) -> FakeRelay {
        FakeRelay::serve(dir, true)
    }
    fn serve(dir: &std::path::Path, open: bool) -> FakeRelay {
        use std::io::BufRead;
        let sock = dir.join("relay.sock");
        let _ = std::fs::remove_file(&sock);
        let l = std::os::unix::net::UnixListener::bind(&sock).unwrap();
        let ops = Arc::new(std::sync::Mutex::new(Vec::new()));
        let readers = Arc::new(std::sync::Mutex::new(Vec::<std::os::unix::net::UnixStream>::new()));
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../crew-core/tests/fixtures/chat/ask-question.events.jsonl");
        let mut events: Vec<Value> = std::fs::read_to_string(fixture).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        let mut pending = Vec::<Value>::new();
        if open {
            let q = events.iter().position(|e| e["kind"] == "question").expect("the fixture asks a question");
            events.truncate(q + 1);
            pending.push(events[q].clone());
        }
        for e in &mut events {
            e["raw"] = json!("{\"secret\":\"the stream-json line\"}");
        }
        let n = events.len() as u64;
        events.push(json!({"seq": n, "kind": "raw", "line": "{\"unknown\":\"whole line\"}"}));
        let events = Arc::new(std::sync::Mutex::new(events));
        // Taken only while the events lock is held, as readers is.
        let pending = Arc::new(std::sync::Mutex::new(pending));
        let (o, r) = (ops.clone(), readers.clone());
        std::thread::spawn(move || {
            for c in l.incoming().map_while(Result::ok) {
                let (events, ops, readers, pending) = (events.clone(), o.clone(), r.clone(), pending.clone());
                std::thread::spawn(move || {
                    let mut w = c.try_clone().unwrap();
                    let mut lines = std::io::BufReader::new(c.try_clone().unwrap()).lines();
                    let Some(Ok(hi)) = lines.next() else { return };
                    let hi: Value = serde_json::from_str(&hi).unwrap();
                    {
                        // Held across the replay, so an event made meanwhile
                        // lands after it, as the relay orders them.
                        let ev = events.lock().unwrap();
                        let hello = json!({"op": "hello", "protocol": crew_core::chat::relay::PROTOCOL, "model": 1, "next_seq": ev.len(), "pending": pending.lock().unwrap().clone(), "queue": [], "running": false, "remote": {"state": "on", "url": "https://claude.ai/code/secret"}});
                        let _ = writeln!(w, "{hello}");
                        if hi["replay"] != false {
                            for e in ev.iter() {
                                let _ = writeln!(w, "{}", json!({"op": "event", "event": e}));
                            }
                        }
                        if hi["role"] == "read" {
                            readers.lock().unwrap().push(c);
                            return;
                        }
                    }
                    for l in lines.map_while(Result::ok) {
                        let v: Value = serde_json::from_str(&l).unwrap();
                        let op = v["op"].as_str().unwrap_or("").to_string();
                        ops.lock().unwrap().push(v.clone());
                        let made = match op.as_str() {
                            _ if !open => None,
                            "send" => Some(json!({"kind": "sent", "id": format!("m{}", ops.lock().unwrap().len()), "text": v["text"], "sender": v["sender"]})),
                            // What the relay keeps of an answer (relay.rs answer_kept).
                            "answer" => Some(json!({"kind": "answered", "request_id": v["request_id"], "by": v["by"], "answer": {"behavior": v["response"]["behavior"], "answers": v["response"]["updatedInput"]["answers"]}})),
                            _ => None,
                        };
                        if let Some(mut e) = made {
                            let mut ev = events.lock().unwrap();
                            if e["kind"] == "answered" {
                                // Answered: a later hello lists it no more.
                                pending.lock().unwrap().retain(|p| p["request_id"] != e["request_id"]);
                            }
                            e["seq"] = json!(ev.len());
                            for r in readers.lock().unwrap().iter() {
                                let _ = writeln!(&*r, "{}", json!({"op": "event", "event": e}));
                            }
                            ev.push(e);
                        }
                        let _ = writeln!(w, "{}", json!({"op": "ok", "ref": op}));
                    }
                });
            }
        });
        FakeRelay { sock, ops, readers }
    }
    /// End every reader's connection, as a relay that quits does.
    fn close_readers(&self) {
        for c in self.readers.lock().unwrap().drain(..) {
            let _ = c.shutdown(std::net::Shutdown::Both);
        }
    }
}

fn chat_opts(t: &Tmux, relay: &FakeRelay) -> Options {
    let mut o = opts(t);
    o.chat = Some(seamux_app::share::chat::ChatPane {
        socket: relay.sock.clone(),
        surface: "CHAT1".into(),
        cwd: "/work/repo".into(),
        app_op: Some(Arc::new(|cmd: &str, a: Value| Ok(json!({"cmd": cmd, "cwd": a["cwd"], "surfaceId": a["surfaceId"]})))),
        asset: Some(Arc::new(|p: &str| Some((format!("<p>{p}</p>").into_bytes(), "text/html; charset=utf-8".to_string())))),
        session: Some(Arc::new(|| Some("sess-1".into()))),
        pages: None,
    });
    o
}

/// The chat lines a guest gets after attaching, until `n` of them came.
fn chat_lines(c: &mut Client, n: usize) -> Vec<Value> {
    let mut out = Vec::new();
    while out.len() < n {
        let v = c.until("chat", &mut Vec::new()).expect("a chat line");
        out.push(v["line"].clone());
    }
    out
}

fn chat_reply(c: &mut Client, rf: u64) -> Value {
    loop {
        let v = c.until_any(&["chat-ok", "chat-refused"]).expect("an answer");
        if v["ref"] == rf {
            return v;
        }
    }
}

impl Client {
    fn until_any(&mut self, ts: &[&str]) -> Option<Value> {
        loop {
            if let Message::Text(s) = self.next()? {
                let v: Value = serde_json::from_str(&s).unwrap();
                if ts.iter().any(|t| v["t"] == *t) {
                    return Some(v);
                }
            }
        }
    }
}

#[test]
fn a_chat_guest_gets_the_relays_lines_without_raw_or_the_remote_link() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("chat-lines");
    let relay = FakeRelay::start(&t.dir);
    let s = Share::start(chat_opts(&t, &relay)).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, admitted) = admit(&s, s.port(), &rw, "Ann");
    assert_eq!(admitted["kind"], "chat");
    c.text(json!({"t": "chat-attach", "ref": 1}));
    let a = c.until("chat-attached", &mut Vec::new()).unwrap();
    assert_eq!(a["ref"], 1);
    assert!(a["id"].as_u64().is_some(), "{a}");
    let lines = chat_lines(&mut c, 15);
    assert_eq!(lines[0]["op"], "hello");
    assert!(lines[0].get("remote").is_none(), "the Remote Control link is the host's: {}", lines[0]);
    let all = lines.iter().map(Value::to_string).collect::<String>();
    assert!(!all.contains("secret") && !all.contains("whole line"), "a raw line reached the guest: {all}");
    let last = &lines[14]["event"];
    assert_eq!((last["kind"].as_str(), last["line"].as_str()), (Some("raw"), Some("")));
    assert!(lines[1..].iter().all(|l| l["op"] == "event" && l["event"]["seq"].is_u64()));
    // The relay going away reaches the guest as relay_gone.
    relay.close_readers();
    assert_eq!(chat_lines(&mut c, 1)[0], json!({"op": "relay_gone"}));
    s.stop();
}

#[test]
fn a_chat_guests_command_is_stamped_with_the_share_and_their_name() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("chat-ops");
    let relay = FakeRelay::start(&t.dir);
    let s = Share::start(chat_opts(&t, &relay)).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Ann");
    c.text(json!({"t": "chat-op", "ref": 1, "cmd": "chat_send", "args": {"surfaceId": "OTHER", "text": "hello from Ann", "sender": null}}));
    assert_eq!(chat_reply(&mut c, 1)["t"], "chat-ok");
    c.text(json!({"t": "chat-op", "ref": 2, "cmd": "chat_answer", "args": {"surfaceId": "OTHER", "requestId": "r1", "response": {"behavior": "allow"}, "by": "dock"}}));
    assert_eq!(chat_reply(&mut c, 2)["t"], "chat-ok");
    let ops = relay.ops.lock().unwrap().clone();
    assert_eq!(ops[0]["op"], "send");
    assert_eq!((ops[0]["text"].as_str(), ops[0]["sender"]["name"].as_str(), ops[0]["sender"]["kind"].as_str()), (Some("hello from Ann"), Some("Ann"), Some("guest")));
    assert_eq!(ops[1], json!({"op": "answer", "request_id": "r1", "response": {"behavior": "allow"}, "by": "Ann"}));
    // The app's commands get the share's pane and folder, not the page's.
    c.text(json!({"t": "chat-op", "ref": 3, "cmd": "chat_diff", "args": {"cwd": "/", "surfaceId": "OTHER", "scope": "turn"}}));
    let r = chat_reply(&mut c, 3);
    assert_eq!(r["result"], json!({"cmd": "chat_diff", "cwd": "/work/repo", "surfaceId": "CHAT1"}));
    // What is the host's is refused, and never reaches the relay.
    c.text(json!({"t": "chat-op", "ref": 4, "cmd": "chat_restart", "args": {}}));
    let r = chat_reply(&mut c, 4);
    assert_eq!((r["t"].as_str(), r["why"].as_str()), (Some("chat-refused"), Some(seamux_app::share::chat::HOST_ONLY)));
    assert_eq!(relay.ops.lock().unwrap().len(), 2);
    // A session that is not this chat's is refused before the app runs.
    c.text(json!({"t": "chat-op", "ref": 5, "cmd": "chat_run", "args": {"session": "another-chat", "task": "t"}}));
    assert_eq!(chat_reply(&mut c, 5)["why"], seamux_app::share::chat::OUT_OF_SCOPE);
    c.text(json!({"t": "chat-op", "ref": 6, "cmd": "chat_run", "args": {"session": "sess-1", "task": "t"}}));
    assert_eq!(chat_reply(&mut c, 6)["t"], "chat-ok");
    s.stop();
}

#[test]
fn a_chat_guests_commands_run_a_few_at_a_time_and_the_rest_are_refused() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("chat-busy");
    let relay = FakeRelay::start(&t.dir);
    let mut o = chat_opts(&t, &relay);
    if let Some(c) = o.chat.as_mut() {
        c.app_op = Some(Arc::new(|_: &str, _: Value| {
            std::thread::sleep(Duration::from_millis(800));
            Ok(json!({}))
        }));
    }
    let s = Share::start(o).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Ann");
    let n = seamux_app::share::server::CHAT_OPS_AT_ONCE + 3;
    for i in 0..n {
        c.text(json!({"t": "chat-op", "ref": i, "cmd": "chat_refs", "args": {}}));
    }
    let answers: Vec<Value> = (0..n).map(|_| c.until_any(&["chat-ok", "chat-refused"]).unwrap()).collect();
    let busy = answers.iter().filter(|a| a["why"] == seamux_app::share::chat::BUSY).count();
    let ok = answers.iter().filter(|a| a["t"] == "chat-ok").count();
    assert_eq!((ok, busy), (seamux_app::share::server::CHAT_OPS_AT_ONCE, 3), "{answers:?}");
    // Once they finish, the next one runs.
    c.text(json!({"t": "chat-op", "ref": 99, "cmd": "chat_refs", "args": {}}));
    assert_eq!(chat_reply(&mut c, 99)["t"], "chat-ok");
    s.stop();
}

#[test]
fn a_read_only_chat_guest_watches_but_every_command_is_refused() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("chat-ro");
    let relay = FakeRelay::start(&t.dir);
    let s = Share::start(chat_opts(&t, &relay)).unwrap();
    let (_, ro) = s.tokens();
    let (mut c, admitted) = admit(&s, s.port(), &ro, "Bo");
    assert_eq!((admitted["kind"].as_str(), admitted["level"].as_str()), (Some("chat"), Some("read-only")));
    c.text(json!({"t": "chat-attach", "ref": 1}));
    assert_eq!(chat_lines(&mut c, 1)[0]["op"], "hello");
    for (i, cmd) in ["chat_send", "chat_answer", "chat_interrupt", "chat_diff"].iter().enumerate() {
        c.text(json!({"t": "chat-op", "ref": i, "cmd": cmd, "args": {"text": "x"}}));
        let r = chat_reply(&mut c, i as u64);
        assert_eq!((r["t"].as_str(), r["why"].as_str()), (Some("chat-refused"), Some(seamux_app::share::chat::READ_ONLY)), "{cmd}");
    }
    assert!(relay.ops.lock().unwrap().is_empty());
    s.stop();
}

#[test]
fn chat_visuals_go_to_admitted_guests_sandboxed_and_charts_wait_on_the_switch() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("chat-visual");
    let relay = FakeRelay::start(&t.dir);
    let s = Share::start(chat_opts(&t, &relay)).unwrap();
    let (rw, _) = s.tokens();
    let port = s.port();
    let (_c, admitted) = admit(&s, port, &rw, "Ann");
    let key = admitted["pageKey"].as_str().unwrap().to_string();
    let get = |p: &str| get_all(port, p);
    let v = get(&format!("/chat/{key}/visual/0123456789abcdef.chart"));
    assert!(v.starts_with("HTTP/1.1 200"), "{v}");
    assert!(v.contains("Content-Security-Policy: sandbox allow-scripts; default-src 'none'"), "{v}");
    assert!(get("/chat/wrongkey/visual/0123456789abcdef.chart").starts_with("HTTP/1.1 403"));
    assert!(get(&format!("/chat/{key}/visual/chart/room/id/1/k")).starts_with("HTTP/1.1 403"));
    s.set_extras(true);
    assert!(get(&format!("/chat/{key}/visual/chart/room/id/1/k")).starts_with("HTTP/1.1 200"));
    s.stop();
}

#[test]
fn a_stale_attachs_detach_leaves_the_newest_attach_running() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("chat-detach");
    let relay = FakeRelay::start(&t.dir);
    let s = Share::start(chat_opts(&t, &relay)).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Ann");
    c.text(json!({"t": "chat-attach", "ref": 1}));
    c.text(json!({"t": "chat-attach", "ref": 2}));
    let first = c.until("chat-attached", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    let second = c.until("chat-attached", &mut Vec::new()).unwrap()["id"].as_u64().unwrap();
    assert!(second > first);
    // The page drops the stale attach: the newest keeps hearing the relay.
    c.text(json!({"t": "chat-detach", "id": first}));
    std::thread::sleep(Duration::from_millis(200));
    relay.close_readers();
    loop {
        let v = c.until("chat", &mut Vec::new()).expect("the newest attach still hears the relay");
        if v["line"] == json!({"op": "relay_gone"}) {
            assert_eq!(v["id"].as_u64(), Some(second));
            break;
        }
    }
    s.stop();
}

#[test]
fn a_chat_guest_that_attaches_too_often_is_told_to_wait() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new("chat-attaches");
    let relay = FakeRelay::start(&t.dir);
    let s = Share::start(chat_opts(&t, &relay)).unwrap();
    let (rw, _) = s.tokens();
    let (mut c, _) = admit(&s, s.port(), &rw, "Ann");
    let cap = seamux_app::share::server::ATTACHES_PER_WINDOW;
    for i in 0..=cap {
        c.text(json!({"t": "chat-attach", "ref": i}));
    }
    let mut last = Value::Null;
    for _ in 0..=cap {
        last = c.until("chat-attached", &mut Vec::new()).unwrap();
    }
    assert_eq!(last["ref"], json!(cap));
    assert_eq!(last["error"], json!(seamux_app::share::chat::BUSY), "the attach past the cap is refused");
    s.stop();
}
