//! The relay's steer, image and effort ops against fake-claude.py, over the socket:
//! a steer mid-turn, images in order (and their bytes kept out of events),
//! a bad image refused before anything reaches claude, and effort's control
//! request. The fake logs every line it reads (--log), so each test checks
//! what the relay wrote to claude, not only what it said back.

use crew_core::chat::relay::{Opts, Relay};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

static N: AtomicU32 = AtomicU32::new(0);

/// A 1x1 png.
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/// A gif's first bytes: enough for the relay's check.
const GIF: &str = "R0lGODlhAQABAAAAACw=";

struct Fake {
    relay: Relay,
    socket: PathBuf,
    log: PathBuf,
}

impl Fake {
    fn start(extra: &[&str]) -> Fake {
        let n = N.fetch_add(1, Ordering::SeqCst);
        let socket = PathBuf::from(format!("/tmp/ctu-{}-{n}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);
        let log = std::env::temp_dir().join(format!("ctu-{}-{n}.log", std::process::id()));
        let _ = std::fs::remove_file(&log);
        let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
        let mut argv: Vec<String> = vec!["python3".into(), fake.to_string_lossy().into()];
        argv.extend(extra.iter().map(|s| s.to_string()));
        argv.extend(["--log".to_string(), log.to_string_lossy().into(), "-".into()]);
        let relay = Relay::start(Opts { socket: socket.clone(), argv, cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: None }).unwrap();
        Fake { relay, socket, log }
    }

    /// The lines claude read, as JSON.
    fn wrote(&self) -> Vec<Value> {
        std::fs::read_to_string(&self.log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }

    /// The user lines claude read.
    fn users(&self) -> Vec<Value> {
        self.wrote().into_iter().filter(|v| v["type"] == "user").collect()
    }
    /// The user lines once there are `n` of them: the fake logs a line
    /// after the relay wrote it, so a reader waits (up to 10 s).
    fn users_at_least(&self, n: usize) -> Vec<Value> {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            let u = self.users();
            if u.len() >= n || std::time::Instant::now() > end {
                return u;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.relay.stop();
        let _ = std::fs::remove_file(&self.log);
    }
}

struct Client {
    w: UnixStream,
    r: BufReader<UnixStream>,
    lines: Vec<Value>,
}

impl Client {
    fn new(f: &Fake) -> (Client, Value) {
        let w = UnixStream::connect(&f.socket).unwrap();
        w.set_read_timeout(Some(Duration::from_millis(100))).unwrap();
        let r = BufReader::new(w.try_clone().unwrap());
        let mut c = Client { w, r, lines: Vec::new() };
        c.send(json!({"op": "hello"}));
        let h = c.next(|v| v["op"] == "hello", 5).expect("hello");
        (c, h)
    }

    fn send(&mut self, v: Value) {
        writeln!(self.w, "{v}").unwrap();
    }

    /// The first line, seen or to come, that matches.
    fn next(&mut self, f: impl Fn(&Value) -> bool, secs: u64) -> Option<Value> {
        if let Some(i) = self.lines.iter().position(&f) {
            return Some(self.lines.remove(i));
        }
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end {
            let mut line = String::new();
            match self.r.read_line(&mut line) {
                Ok(0) => return None,
                Ok(_) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    if f(&v) {
                        return Some(v);
                    }
                    self.lines.push(v);
                }
                Err(_) => continue,
            }
        }
        None
    }

    fn event(&mut self, f: impl Fn(&Value) -> bool, secs: u64) -> Option<Value> {
        self.next(|v| v["op"] == "event" && f(&v["event"]), secs).map(|v| v["event"].clone())
    }

    /// The reply to an op: ok or error.
    fn reply(&mut self, op: &str) -> Value {
        self.next(|v| (v["op"] == "ok" || v["op"] == "error") && v["ref"] == op, 10).unwrap_or_else(|| panic!("no reply to {op}"))
    }

    /// Every line this client has read so far, as text.
    fn all(&self) -> String {
        self.lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n")
    }
}

fn wait_for(f: impl Fn() -> bool, secs: u64) -> bool {
    let end = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < end {
        if f() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

#[test]
fn a_steer_goes_into_the_running_turn() {
    let f = Fake::start(&[]);
    let (mut c, _) = Client::new(&f);
    c.send(json!({"op": "steer", "text": "too early"}));
    let r = c.reply("steer");
    assert!(r["op"] == "error" && r["error"].as_str().unwrap().contains("no turn is running"), "{r}");
    c.send(json!({"op": "send", "text": "SLOW"}));
    c.event(|e| e["kind"] == "text_delta" || e["kind"] == "delta" || e.to_string().contains("tick 1"), 10).expect("the turn streams");
    c.send(json!({"op": "steer", "text": "go left instead"}));
    let r = c.reply("steer");
    assert_eq!(r["op"], "ok", "{r}");
    let sent = c.event(|e| e["kind"] == "sent" && e["steer"] == true, 5).expect("a Sent marked steer");
    assert_eq!(sent["text"], "go left instead");
    assert!(sent["id"].as_str().unwrap().starts_with('s'), "{sent}");
    // claude took it into the same turn.
    c.event(|e| e.to_string().contains("steered: go left instead"), 5).expect("the turn heard the steer");
    let users = f.users();
    let steer = users.iter().find(|u| u["message"]["content"] == "go left instead").expect("written to claude");
    assert_eq!(steer["priority"], "next");
    assert!(steer["uuid"].as_str().is_some_and(|u| u.len() == 36), "{steer}");
    assert!(users[0].get("priority").is_none(), "a plain send has no priority");
    // No second turn: the steer was not queued, and the only other Sent is
    // the SLOW send's.
    assert!(!c.all().contains("\"kind\":\"queued\""), "a steer is never queued");
    assert_eq!(c.all().matches("\"kind\":\"sent\"").count(), 1, "the SLOW send's Sent alone, besides the steer");
    c.send(json!({"op": "interrupt"}));
    c.event(|e| e["kind"] == "turn_end", 10).expect("the one turn ends");
}

#[test]
fn images_go_first_in_order_and_only_their_names_reach_events() {
    let f = Fake::start(&[]);
    let (mut c, _) = Client::new(&f);
    c.send(json!({"op": "send", "text": "what are these?", "images": [
        {"media_type": "image/png", "data": PNG, "name": "dot.png"},
        {"media_type": "image/gif", "data": GIF, "name": "tiny.gif"},
    ]}));
    assert_eq!(c.reply("send")["op"], "ok");
    let sent = c.event(|e| e["kind"] == "sent", 5).expect("sent");
    assert_eq!(sent["images"], json!([{"media_type": "image/png", "size": 70, "name": "dot.png"}, {"media_type": "image/gif", "size": 14, "name": "tiny.gif"}]));
    c.event(|e| e["kind"] == "turn_end", 10).expect("the turn ends");
    assert!(wait_for(|| !f.users().is_empty(), 5));
    let content = f.users()[0]["message"]["content"].clone();
    let kinds: Vec<&str> = content.as_array().unwrap().iter().map(|b| b["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["image", "image", "text"], "images first, in order, then the text");
    assert_eq!(content[0]["source"], json!({"type": "base64", "media_type": "image/png", "data": PNG}));
    assert_eq!(content[1]["source"]["media_type"], "image/gif");
    assert_eq!(content[2]["text"], "what are these?");

    // Queued behind a turn: the queue and a new client's hello name it, and
    // no event or hello carries its bytes.
    c.send(json!({"op": "send", "text": "SLOW"}));
    c.event(|e| e["kind"] == "sent" && e["text"] == "SLOW", 5).expect("SLOW went");
    c.send(json!({"op": "send", "text": "", "images": [{"media_type": "image/png", "data": PNG, "name": "later.png"}]}));
    let q = c.event(|e| e["kind"] == "queued", 5).expect("queued");
    assert_eq!(q["images"][0]["name"], "later.png");
    let (mut d, hello) = Client::new(&f);
    assert_eq!(hello["queue"][0]["images"][0]["name"], "later.png");
    assert!(!hello.to_string().contains(PNG), "hello names images, never their bytes");
    c.send(json!({"op": "interrupt"}));
    c.event(|e| e["kind"] == "turn_end", 10).expect("SLOW stops");
    d.next(|_| false, 1);
    assert!(!c.all().contains(PNG) && !d.all().contains(PNG), "no event carries an image's bytes");
}

#[test]
fn a_bad_image_is_refused_before_claude_sees_anything() {
    let f = Fake::start(&[]);
    let (mut c, _) = Client::new(&f);
    for (images, says) in [
        (json!([{"media_type": "image/svg+xml", "data": PNG, "name": "a.svg"}]), "not an image type"),
        (json!([{"media_type": "image/jpeg", "data": PNG, "name": "fake.jpg"}]), "fake.jpg: its bytes are not a image/jpeg"),
        (json!([{"media_type": "image/png", "data": "@@@@"}]), "not base64"),
    ] {
        c.send(json!({"op": "send", "text": "look", "images": images}));
        let r = c.reply("send");
        assert!(r["op"] == "error" && r["error"].as_str().unwrap().contains(says), "{r}");
    }
    c.send(json!({"op": "steer", "text": "look", "images": [{"media_type": "text/plain", "data": PNG}]}));
    assert_eq!(c.reply("steer")["op"], "error");
    c.next(|_| false, 1);
    assert!(f.users().is_empty(), "nothing was written to claude: {:?}", f.users());
    assert!(!c.all().contains("\"kind\":\"sent\""), "no Sent for a refused message");
}

#[test]
fn effort_goes_as_apply_flag_settings_and_hello_says_it() {
    let f = Fake::start(&["--effort", "low"]);
    let (mut c, hello) = Client::new(&f);
    assert_eq!(hello["effort"], "low", "the command line's effort");
    c.send(json!({"op": "set", "effort": "bogus"}));
    let r = c.reply("set");
    assert!(r["op"] == "error" && r["error"].as_str().unwrap().contains("low, medium, high, xhigh, max"), "{r}");
    c.send(json!({"op": "set", "effort": "high"}));
    assert_eq!(c.reply("set")["op"], "ok");
    assert!(wait_for(|| f.wrote().iter().any(|v| v["request"]["subtype"] == "apply_flag_settings"), 5));
    let req = f.wrote().into_iter().find(|v| v["request"]["subtype"] == "apply_flag_settings").unwrap();
    assert_eq!(req["type"], "control_request");
    assert_eq!(req["request"]["settings"], json!({"effortLevel": "high"}));
    assert!(!f.wrote().iter().any(|v| v.to_string().contains("bogus")), "a bad level never reaches claude");
    // Once claude acknowledged it, a new client's hello says so.
    c.event(|e| e["kind"] == "control_ack" && e["request_id"] == req["request_id"], 5).expect("acknowledged");
    let (_, hello) = Client::new(&f);
    assert_eq!(hello["effort"], "high");
    let (_, plain) = Client::new(&Fake::start(&[]));
    assert!(plain["effort"].is_null(), "unknown until set: {plain}");
}

#[test]
fn a_steer_too_late_for_its_turn_runs_next_and_the_queue_waits_for_it() {
    let f = Fake::start(&[]);
    let (mut c, _) = Client::new(&f);
    c.send(json!({"op": "send", "text": "PERM"}));
    let p = c.event(|e| e["kind"] == "permission", 10).expect("a card waits");
    c.send(json!({"op": "steer", "text": "late one"}));
    assert_eq!(c.reply("steer")["op"], "ok");
    c.send(json!({"op": "send", "text": "three"}));
    c.event(|e| e["kind"] == "queued" && e["text"] == "three", 5).expect("queued behind the turn");
    c.send(json!({"op": "answer", "request_id": p["request_id"], "response": {"behavior": "allow"}}));
    let first = c.event(|e| e["kind"] == "turn_end", 10).expect("the first turn ends");
    let started = c.event(|e| e["kind"] == "command" && e["state"] == "started", 10).expect("claude starts the steer");
    assert!(started["seq"].as_u64() > first["seq"].as_u64(), "after the first turn");
    let second = c.event(|e| e["kind"] == "turn_end", 10).expect("the steer's own turn ends");
    let three = c.event(|e| e["kind"] == "sent" && e["text"] == "three", 10).expect("the queued message goes");
    assert!(three["seq"].as_u64() > second["seq"].as_u64(), "the queue waited for the steer's turn: {three} vs {second}");
    let users: Vec<String> = f.users_at_least(3).iter().map(|u| u["message"]["content"].as_str().unwrap_or("").to_string()).collect();
    assert_eq!(users, ["PERM", "late one", "three"], "claude got them in that order");
}

#[test]
fn a_steer_claude_queues_but_never_starts_holds_the_queue_only_for_the_grace() {
    let f = Fake::start(&[]);
    let (mut c, _) = Client::new(&f);
    c.send(json!({"op": "send", "text": "PERM"}));
    let p = c.event(|e| e["kind"] == "permission", 10).expect("a card waits");
    c.send(json!({"op": "steer", "text": "LOST in claude"}));
    assert_eq!(c.reply("steer")["op"], "ok");
    c.event(|e| e["kind"] == "command" && e["state"] == "queued", 5).expect("claude says it queued the steer");
    c.send(json!({"op": "send", "text": "three"}));
    c.event(|e| e["kind"] == "queued" && e["text"] == "three", 5).expect("queued behind the turn");
    c.send(json!({"op": "answer", "request_id": p["request_id"], "response": {"behavior": "allow"}}));
    let end = c.event(|e| e["kind"] == "turn_end", 10).expect("the turn ends");
    let at = std::time::Instant::now();
    let three = c.event(|e| e["kind"] == "sent" && e["text"] == "three", 15).expect("the queued message goes after the grace");
    assert!(three["seq"].as_u64() > end["seq"].as_u64());
    assert!(at.elapsed() >= std::time::Duration::from_secs(4), "it waited for the steer's grace first: {:?}", at.elapsed());
}
