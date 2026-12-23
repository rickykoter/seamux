//! A quiet chat sleeps (chat/relay/sleep.rs), against fake-claude.py: what
//! keeps it awake, what it wakes for and as, and how a sleeping one closes.

use crew_core::chat::relay::{Crew, Opts, Relay};
use crew_core::deliver::Conn;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

static N: AtomicU32 = AtomicU32::new(0);

struct Chat {
    relay: Relay,
    sock: PathBuf,
    dir: PathBuf,
}

/// Transcripts live under a folder of this run's own, set before any relay
/// starts: a chat in a pane sleeps only when its session has one.
fn config() -> &'static Path {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| {
        let d = std::env::temp_dir().join(format!("csl-conf-{}", std::process::id()));
        std::fs::create_dir_all(d.join("projects/p")).unwrap();
        std::fs::write(d.join("projects/p/sess-1.jsonl"), "{}\n").unwrap();
        std::env::set_var("CLAUDE_CONFIG_DIR", &d);
        d
    })
}

fn start(env: &[&str], crew: bool) -> Chat {
    config();
    let n = N.fetch_add(1, Ordering::SeqCst);
    let sock = PathBuf::from(format!("/tmp/csl-{}-{n}.sock", std::process::id()));
    let _ = std::fs::remove_file(&sock);
    let dir = std::env::temp_dir().join(format!("csl-{}-{n}", std::process::id()));
    std::fs::create_dir_all(dir.join("panes")).unwrap();
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    // Each start's arguments on a line of `args`, each line it reads in `in`.
    let script = format!("#!/bin/sh\necho \"run $*\" >> '{0}/args'; {1} exec python3 '{2}' --log '{0}/in' \"$@\"\n", dir.display(), env.join(" "), fake.display());
    let bin = dir.join("claude");
    std::fs::write(&bin, script).unwrap();
    std::fs::set_permissions(&bin, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let argv = vec![bin.display().to_string(), "--verbose".into(), "--resume".into(), "older".into()];
    let crew = crew.then(|| Crew {
        hook: vec!["/bin/sh".into(), "-c".into(), format!("head -n 1 >> '{}/told'", dir.display())],
        notes: dir.join("notes"),
        ws: "ws-1".into(),
        pane: "P1".into(),
        panes: dir.join("panes"),
    });
    let relay = Relay::start(Opts { socket: sock.clone(), argv, cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew }).unwrap();
    Chat { relay, sock, dir }
}

impl Chat {
    fn conn(&self) -> Conn {
        Conn::open(&self.sock, "test").unwrap()
    }
    /// One turn, from its message to its end.
    fn turn(&self, c: &mut Conn, text: &str) {
        c.call("send", json!({"op": "send", "text": text})).unwrap();
        event(c, |e| e["kind"] == "turn_end");
        until("the turn settles", || self.conn().hello["running"] == false);
    }
    fn sleep(&self) -> Result<Value, String> {
        self.conn().call("sleep", json!({"op": "sleep"}))
    }
    fn asleep(&self) -> bool {
        self.conn().hello["asleep"].is_u64()
    }
    fn fall_asleep(&self) {
        // The settings ask after a turn may still be out: once is enough.
        self.sleep().unwrap();
        until("it falls asleep", || self.asleep());
    }
    fn text(&self, f: &str) -> String {
        std::fs::read_to_string(self.dir.join(f)).unwrap_or_default()
    }
    /// The control requests claude read since its last initialize.
    fn asked(&self) -> Vec<Value> {
        let all: Vec<Value> = self.text("in").lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|v| v["type"] == "control_request").map(|v| v["request"].clone()).collect();
        let at = all.iter().rposition(|r| r["subtype"] == "initialize").unwrap();
        all[at..].to_vec()
    }
}

impl Drop for Chat {
    fn drop(&mut self) {
        self.relay.stop();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn until(what: &str, f: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(8);
    while !f() {
        assert!(Instant::now() < end, "{what}: not within 8 s");
        std::thread::sleep(Duration::from_millis(15));
    }
}

fn event(c: &mut Conn, f: impl Fn(&Value) -> bool) -> Value {
    loop {
        let v = c.line().unwrap();
        if v["op"] == "event" && f(&v["event"]) {
            return v["event"].clone();
        }
    }
}

fn alive(pid: i32) -> bool {
    pid > 1 && unsafe { libc::kill(pid, 0) } == 0
}

#[test]
fn a_quiet_chat_stops_claude_keeps_its_windows_and_wakes_for_a_message() {
    let t = start(&[], false);
    let mut c = t.conn();
    t.turn(&mut c, "one");
    let pid = t.relay.claude_pid();
    t.fall_asleep();
    assert!(!alive(pid), "claude is gone");
    assert_eq!(t.relay.claude_pid(), 0);
    assert!(!t.relay.ended() && t.sock.exists(), "the relay stays");
    assert_eq!(event(&mut c, |e| e["kind"] == "sleep")["asleep"], true);
    assert_eq!(t.sleep().unwrap_err(), "not asleep: already asleep");

    // Looking at it does not wake it: its history is all there.
    let mut look = Conn::open_after(&t.sock, "look", None, true).unwrap();
    event(&mut look, |e| e["kind"] == "text" && e["text"] == "echo: one");
    look.call("interrupt", json!({"op": "interrupt"})).unwrap();
    assert!(t.asleep());

    // The window that was open all along sends, and hears the answer.
    c.call("send", json!({"op": "send", "text": "two"})).unwrap();
    assert_eq!(event(&mut c, |e| e["kind"] == "text")["text"], "echo: two");
    assert!(alive(t.relay.claude_pid()) && !t.asleep());
    assert_eq!(t.text("args").lines().collect::<Vec<_>>(), ["run --verbose --resume older", "run --verbose --resume sess-1"]);

    // And again: a chat can sleep any number of times.
    event(&mut c, |e| e["kind"] == "turn_end");
    until("idle", || t.conn().hello["running"] == false);
    t.fall_asleep();
    t.turn(&mut c, "three");
}

#[test]
fn a_chat_in_use_stays_awake() {
    let t = start(&[], false);
    let refused = |why: &str| assert_eq!(t.sleep().unwrap_err(), format!("not asleep: {why}"));
    refused("it has no session to come back to yet");
    let mut c = t.conn();
    c.call("send", json!({"op": "send", "text": "SLOW"})).unwrap();
    event(&mut c, |e| e["kind"] == "text_delta");
    refused("a turn is running");
    c.call("interrupt", json!({"op": "interrupt"})).unwrap();
    event(&mut c, |e| e["kind"] == "turn_end");
    t.turn(&mut c, "hi");
    // Used a moment ago.
    let e = t.conn().call("sleep", json!({"op": "sleep", "after_ms": 60_000})).unwrap_err();
    assert_eq!(e, "not asleep: it was used too recently");
    c.call("send", json!({"op": "send", "text": "PERM"})).unwrap();
    let card = event(&mut c, |e| e["kind"] == "permission");
    refused("a turn is running");
    c.call("answer", json!({"op": "answer", "request_id": card["request_id"], "response": {"behavior": "allow", "updatedInput": {}}})).unwrap();
    event(&mut c, |e| e["kind"] == "turn_end");
    until("idle", || t.conn().hello["running"] == false);
    t.fall_asleep();
}

#[test]
fn it_wakes_with_the_mode_model_effort_and_remote_control_it_had() {
    let t = start(&["FAKE_BAND=1"], false);
    let mut c = t.conn();
    t.turn(&mut c, "one");
    until("the band is drawn", || t.conn().hello["band"].is_object());
    for (op, v) in [("set", json!({"op": "set", "permission_mode": "plan"})), ("set", json!({"op": "set", "model": "opus"})), ("set", json!({"op": "set", "effort": "high"})), ("remote", json!({"op": "remote", "enabled": true, "name": "app/x"}))] {
        c.call(op, v).unwrap();
    }
    until("remote control is on", || t.conn().hello["remote"]["state"] == "connected");
    until("nothing is out", || t.sleep().is_ok());
    until("it falls asleep", || t.asleep());
    let h = t.conn().hello;
    assert_eq!(h["remote"]["state"], "off");
    assert!(h["band"].is_null(), "no band without a claude to answer it");
    t.turn(&mut c, "two");
    let r = t.asked();
    let of = |s: &str| r.iter().find(|x| x["subtype"] == s).unwrap_or_else(|| panic!("{s} not asked: {r:?}")).clone();
    assert_eq!(of("set_permission_mode")["mode"], "plan");
    assert_eq!(of("set_model")["model"], "opus");
    assert_eq!(of("apply_flag_settings")["settings"]["effortLevel"], "high");
    assert_eq!((of("remote_control")["enabled"].clone(), of("remote_control")["name"].clone()), (json!(true), json!("app/x")));
    until("remote control is back", || t.conn().hello["remote"]["state"] == "connected");
    until("the band is back", || t.conn().hello["band"].is_object());
}

#[test]
fn turning_remote_control_off_in_a_sleeping_chat_leaves_it_asleep_and_off() {
    let t = start(&[], false);
    let mut c = t.conn();
    t.turn(&mut c, "one");
    c.call("remote", json!({"op": "remote", "enabled": true, "name": "x"})).unwrap();
    until("on", || t.conn().hello["remote"]["state"] == "connected");
    t.fall_asleep();
    c.call("remote", json!({"op": "remote", "enabled": false})).unwrap();
    assert!(t.asleep());
    t.turn(&mut c, "two");
    assert!(!t.asked().iter().any(|r| r["subtype"] == "remote_control"), "it stays off");
}

#[test]
fn a_message_that_lands_while_it_falls_asleep_still_gets_its_answer() {
    let t = start(&[], false);
    let mut c = t.conn();
    for i in 0..5 {
        t.turn(&mut c, "x");
        t.sleep().unwrap();
        c.call("send", json!({"op": "send", "text": format!("n{i}")})).unwrap();
        assert_eq!(event(&mut c, |e| e["kind"] == "text")["text"], format!("echo: n{i}"));
        event(&mut c, |e| e["kind"] == "turn_end");
        until("idle", || t.conn().hello["running"] == false);
    }
}

#[test]
fn a_sleeping_chat_closes_on_a_quit_and_on_a_hangup() {
    for quit in [true, false] {
        let t = start(&[], true);
        let mut c = t.conn();
        t.turn(&mut c, "one");
        t.fall_asleep();
        if quit {
            c.call("quit", json!({"op": "quit"})).unwrap();
        } else {
            t.relay.stop();
        }
        until("the relay ends", || t.relay.ended());
        assert!(!t.sock.exists(), "its socket goes");
        assert!(!t.dir.join("panes/asleep-P1").exists(), "its mark goes");
        assert!(!t.dir.join("notes").exists(), "nobody is told a chat ended");
    }
}

#[test]
fn its_pane_is_marked_while_it_sleeps_and_never_reads_as_working_or_ended() {
    use crew_core::status;
    let t = start(&[], true);
    let panes = t.dir.join("panes");
    let mut c = t.conn();
    t.turn(&mut c, "one");
    status::update(&panes, "ws-1", "P1", "sess-1", 5, |p| p.state = "working".into());
    assert!(!status::asleep(&panes, "P1"));
    t.fall_asleep();
    assert!(status::asleep(&panes, "p1"), "whatever the id's case");
    assert!(!status::end_stale(&panes, "P1", status::read(&panes, "P1").unwrap().at), "a sleeping chat has not ended");
    until("crew hears it is idle", || t.text("told").lines().any(|l| l.contains("\"idle\"") && l.contains("asleep")));
    t.turn(&mut c, "two");
    assert!(!status::asleep(&panes, "P1"));
    // A mark whose relay is gone says nothing.
    std::fs::write(panes.join("asleep-P2"), "999999").unwrap();
    assert!(!status::asleep(&panes, "P2"));
}
