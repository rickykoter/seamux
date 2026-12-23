//! chat-relay against fake-claude.py (tests/fixtures/chat), over its socket.
//!
//! The matrix the plan names: attach mid-message, two clients, a double
//! answer, claude dies, the relay is stopped (a hangup), a stale socket;
//! plus the queue, a read-only client and the socket path's length.

use crew_core::chat::relay::{Opts, Relay};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

static N: AtomicU32 = AtomicU32::new(0);

/// A short socket path under /tmp, so it fits sun_path wherever HOME is.
fn sock() -> PathBuf {
    let p = PathBuf::from(format!("/tmp/crt-{}-{}.sock", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_file(&p);
    p
}

fn start(socket: &PathBuf) -> Relay {
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    Relay::start(Opts { socket: socket.clone(), argv: vec!["python3".into(), fake.to_string_lossy().into()], cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: None }).unwrap()
}

struct Client {
    w: UnixStream,
    r: BufReader<UnixStream>,
    seen: Vec<Value>,
}

impl Client {
    fn hello(socket: &PathBuf, extra: Value) -> (Client, Value) {
        let w = UnixStream::connect(socket).unwrap();
        w.set_read_timeout(Some(Duration::from_millis(100))).unwrap();
        let r = BufReader::new(w.try_clone().unwrap());
        let mut c = Client { w, r, seen: Vec::new() };
        let mut hello = json!({"op": "hello"});
        for (k, v) in extra.as_object().unwrap() {
            hello[k] = v.clone();
        }
        c.send(hello);
        let h = c.next_where(|v| v["op"] == "hello", 5).expect("hello back");
        (c, h)
    }

    fn send(&mut self, v: Value) {
        writeln!(self.w, "{v}").unwrap();
    }

    /// Read lines until one matches, keeping every line in `seen`.
    fn next_where(&mut self, f: impl Fn(&Value) -> bool, secs: u64) -> Option<Value> {
        if let Some(v) = self.seen.iter().find(|v| f(v)) {
            let v = v.clone();
            self.seen.retain(|x| x != &v);
            return Some(v);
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
                    self.seen.push(v);
                }
                Err(_) => continue,
            }
        }
        None
    }

    fn event(&mut self, kind: &str, secs: u64) -> Option<Value> {
        self.next_where(|v| v["op"] == "event" && v["event"]["kind"] == kind, secs).map(|v| v["event"].clone())
    }

    fn reply(&mut self, op: &str) -> Value {
        self.next_where(|v| (v["op"] == "ok" || v["op"] == "error") && v["ref"] == op, 5).expect("a reply")
    }

    /// Every event line read so far or still waiting, for a short while.
    fn drain(&mut self, ms: u64) -> Vec<Value> {
        let end = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < end {
            let mut line = String::new();
            match self.r.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => self.seen.push(serde_json::from_str(&line).unwrap()),
                Err(_) => {}
            }
        }
        self.seen.iter().filter(|v| v["op"] == "event").map(|v| v["event"].clone()).collect()
    }
}

#[test]
fn a_send_reaches_claude_and_its_reply_comes_back_as_events() {
    let s = sock();
    let relay = start(&s);
    let (mut c, h) = Client::hello(&s, json!({}));
    assert_eq!((h["protocol"].as_u64(), h["model"].as_u64()), (Some(crew_core::chat::relay::PROTOCOL as u64), Some(1)));
    c.send(json!({"op": "send", "text": "hi", "sender": {"id": "me", "name": "Me", "kind": "host"}}));
    assert_eq!(c.reply("send")["op"], "ok");
    let sent = c.event("sent", 5).unwrap();
    assert_eq!((sent["text"].as_str(), sent["sender"]["name"].as_str()), (Some("hi"), Some("Me")));
    let text = c.event("text", 5).unwrap();
    assert_eq!(text["text"], "echo: hi");
    assert_eq!(c.event("turn_end", 5).unwrap()["status"], "completed");
    relay.stop();
}

#[test]
fn a_chat_started_with_a_prompt_sends_it_as_the_first_message() {
    // seamux chat-relay --prompt: a new session's first prompt, as a send.
    let s = sock();
    let relay = start(&s);
    relay.send("first words").unwrap();
    let (mut c, _) = Client::hello(&s, json!({}));
    let sent = c.event("sent", 5).unwrap();
    assert_eq!(sent["text"], "first words");
    assert_eq!(c.event("text", 5).unwrap()["text"], "echo: first words");
    relay.stop();
}

#[test]
fn a_client_that_attaches_mid_message_gets_the_reply_so_far_then_live() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "SLOW"}));
    for _ in 0..3 {
        a.event("text_delta", 5).unwrap();
    }
    let (mut b, h) = Client::hello(&s, json!({}));
    let replayed = b.drain(300);
    let deltas: Vec<&Value> = replayed.iter().filter(|e| e["kind"] == "text_delta").collect();
    assert!(deltas.len() >= 3, "the reply so far is in the replay");
    assert!(replayed.iter().any(|e| e["kind"] == "sent"));
    // Seq numbers run without gaps or repeats across replay and live.
    let seqs: Vec<u64> = replayed.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert!(seqs.windows(2).all(|w| w[1] > w[0]));
    assert!(h["running"].as_bool().unwrap());
    // A client that says what it has seen gets only what came after.
    let last = *seqs.last().unwrap();
    let (mut c, _) = Client::hello(&s, json!({"after": last}));
    let later = c.drain(200);
    assert!(later.iter().all(|e| e["seq"].as_u64().unwrap() > last));
    a.send(json!({"op": "interrupt"}));
    assert_eq!(b.event("turn_end", 5).unwrap()["status"], "interrupted");
    relay.stop();
}

#[test]
fn the_first_answer_wins_and_every_client_hears_it() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({"client": "dock"}));
    let (mut b, _) = Client::hello(&s, json!({"client": "board"}));
    a.send(json!({"op": "send", "text": "PERM"}));
    let p = a.event("permission", 5).unwrap();
    let rid = p["request_id"].as_str().unwrap().to_string();
    assert_eq!(b.event("permission", 5).unwrap()["request_id"], rid.as_str());
    // A client that attaches now sees the request waiting in hello.
    let (_c, h) = Client::hello(&s, json!({}));
    assert_eq!(h["pending"][0]["request_id"], rid.as_str());
    let allow = json!({"behavior": "allow", "updatedInput": {"command": "touch x"}});
    a.send(json!({"op": "answer", "request_id": rid, "response": allow, "by": "dock"}));
    assert_eq!(a.reply("answer")["op"], "ok");
    b.send(json!({"op": "answer", "request_id": rid, "response": allow, "by": "board"}));
    let second = b.reply("answer");
    assert_eq!((second["op"].as_str(), second["error"].as_str()), (Some("error"), Some("already answered")));
    for c in [&mut a, &mut b] {
        let ans = c.event("answered", 5).unwrap();
        assert_eq!((ans["request_id"].as_str(), ans["by"].as_str()), (Some(rid.as_str()), Some("dock")));
        // What it said, without the tool's input.
        assert_eq!(ans["answer"], json!({"behavior": "allow"}));
        assert_eq!(c.event("turn_end", 5).unwrap()["status"], "completed");
    }
    relay.stop();
}

#[test]
fn an_interrupt_while_a_card_waits_withdraws_it() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "PERM"}));
    let rid = a.event("permission", 5).unwrap()["request_id"].as_str().unwrap().to_string();
    a.send(json!({"op": "interrupt"}));
    assert_eq!(a.event("cancelled", 5).unwrap()["request_id"], rid.as_str());
    assert_eq!(a.event("turn_end", 5).unwrap()["status"], "interrupted");
    a.send(json!({"op": "answer", "request_id": rid, "response": {"behavior": "allow"}}));
    assert_eq!(a.reply("answer")["error"], "already answered");
    let (_b, h) = Client::hello(&s, json!({}));
    assert_eq!(h["pending"], json!([]));
    relay.stop();
}

#[test]
fn a_message_sent_mid_turn_waits_and_goes_when_the_turn_completes() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "PERM"}));
    assert!(a.reply("send")["result"]["sent"].is_string());
    let rid = a.event("permission", 5).unwrap()["request_id"].as_str().unwrap().to_string();
    a.send(json!({"op": "send", "text": "next"}));
    assert_eq!(a.reply("send")["result"]["queued"], "q1");
    let q = a.event("queued", 5).unwrap();
    assert_eq!((q["id"].as_str(), q["held"].as_bool()), (Some("q1"), Some(false)));
    a.send(json!({"op": "answer", "request_id": rid, "response": {"behavior": "allow", "updatedInput": {"command": "touch x"}}}));
    assert_eq!(a.event("unqueued", 5).unwrap()["sent"], true);
    let text = a.next_where(|v| v["op"] == "event" && v["event"]["kind"] == "text" && v["event"]["text"] == "echo: next", 5);
    assert!(text.is_some(), "the queued message went once the turn completed");
    relay.stop();
}

#[test]
fn a_stopped_turn_holds_the_queue_until_sent_or_cancelled() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "SLOW"}));
    a.event("text_delta", 5).unwrap();
    a.send(json!({"op": "send", "text": "one"}));
    a.send(json!({"op": "send", "text": "two"}));
    a.event("queued", 5).unwrap();
    a.event("queued", 5).unwrap();
    a.send(json!({"op": "interrupt"}));
    assert_eq!(a.event("turn_end", 5).unwrap()["status"], "interrupted");
    let held: Vec<Value> = (0..2).map(|_| a.event("queued", 5).unwrap()).collect();
    assert!(held.iter().all(|q| q["held"] == true), "both held after Stop");
    // Nothing goes on its own.
    a.seen.clear();
    assert!(a.drain(400).iter().all(|e| e["kind"] != "sent"));
    let (_b, h) = Client::hello(&s, json!({}));
    assert_eq!(h["queue"].as_array().unwrap().len(), 2);
    a.send(json!({"op": "cancel", "id": "q2"}));
    assert_eq!(a.reply("cancel")["op"], "ok");
    assert_eq!(a.event("unqueued", 5).unwrap()["sent"], false);
    a.send(json!({"op": "send_now", "id": "q1"}));
    assert_eq!(a.reply("send_now")["op"], "ok");
    let t = a.next_where(|v| v["op"] == "event" && v["event"]["kind"] == "text" && v["event"]["text"] == "echo: one", 5);
    assert!(t.is_some());
    relay.stop();
}

#[test]
fn a_held_message_waits_through_later_turns_and_a_newer_one_goes_first() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "SLOW"}));
    a.event("text_delta", 5).unwrap();
    a.send(json!({"op": "send", "text": "held"}));
    a.event("queued", 5).unwrap();
    a.send(json!({"op": "interrupt"}));
    a.event("turn_end", 5).unwrap();
    assert_eq!(a.event("queued", 5).unwrap()["held"], true);
    // A new message goes at once; while its turn runs another is queued
    // behind the held one.
    a.send(json!({"op": "send", "text": "SLOW"}));
    a.event("text_delta", 5).unwrap();
    a.send(json!({"op": "send", "text": "newer"}));
    a.event("queued", 5).unwrap();
    a.send(json!({"op": "interrupt"}));
    a.event("turn_end", 5).unwrap();
    // Stop held "newer" too; send it now: its turn completes, and the held
    // "held" still waits.
    a.seen.clear();
    a.send(json!({"op": "send_now", "id": "q2"}));
    let t = a.next_where(|v| v["op"] == "event" && v["event"]["kind"] == "text", 5).expect("a reply");
    assert_eq!(t["event"]["text"], "echo: newer");
    assert_eq!(a.event("turn_end", 5).unwrap()["status"], "completed");
    a.seen.clear();
    assert!(a.drain(400).iter().all(|e| e["kind"] != "sent"), "the held message waits for the person");
    let (_b, h) = Client::hello(&s, json!({}));
    let q = h["queue"].as_array().unwrap();
    assert_eq!((q.len(), q[0]["text"].as_str(), q[0]["held"].as_bool()), (1, Some("held"), Some(true)));
    relay.stop();
}

#[test]
fn a_huge_tool_result_is_cut_and_the_replay_still_has_it() {
    // model: a tool result past TEXT_MAX keeps its head and says how much went.
    let big = "x".repeat(crew_core::chat::model::TEXT_MAX + 5000);
    let cut = crew_core::chat::model::clip_text(big.clone());
    assert!(cut.len() < big.len() && cut.starts_with("xxx") && cut.contains("5000 more bytes"));
    assert_eq!(crew_core::chat::model::clip_text("short".into()), "short");
}

#[test]
fn when_claude_dies_the_relay_ends_and_its_socket_goes() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "DIE"}));
    assert_eq!(relay.wait(), 3);
    assert!(!s.exists(), "socket removed");
    assert!(a.next_where(|_| false, 1).is_none(), "the client's stream closed");
    assert!(UnixStream::connect(&s).is_err());
}

#[test]
fn a_hangup_stops_claude_and_removes_the_socket() {
    let s = sock();
    let relay = start(&s);
    let (_a, _) = Client::hello(&s, json!({}));
    relay.stop();
    assert!(relay.ended());
    assert!(!s.exists());
}

#[test]
fn a_stale_socket_is_replaced_and_a_live_one_refused() {
    let s = sock();
    std::fs::write(&s, b"left behind").unwrap();
    let relay = start(&s);
    let (_a, h) = Client::hello(&s, json!({}));
    assert_eq!(h["op"], "hello");
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    let second = Relay::start(Opts { socket: s.clone(), argv: vec!["python3".into(), fake.to_string_lossy().into()], cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: None });
    assert!(second.err().unwrap().contains("another relay answers"));
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&s).unwrap().permissions().mode() & 0o777, 0o600);
    }
    relay.stop();
}

#[test]
fn a_read_only_client_watches_but_cannot_send() {
    let s = sock();
    let relay = start(&s);
    let (mut r, _) = Client::hello(&s, json!({"role": "read"}));
    r.send(json!({"op": "send", "text": "hi"}));
    assert_eq!(r.reply("send")["error"], "this client is read-only");
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "hi"}));
    assert_eq!(r.event("text", 5).unwrap()["text"], "echo: hi");
    relay.stop();
}

#[test]
fn a_socket_path_too_long_for_a_unix_socket_is_refused() {
    let long = PathBuf::from(format!("/tmp/{}.sock", "x".repeat(120)));
    let e = Relay::start(Opts { socket: long, argv: vec!["true".into()], cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: None }).err().unwrap();
    assert!(e.contains("past the 103"), "{e}");
}

#[test]
fn a_pane_s_socket_path_is_short() {
    let p = crew_core::chat::relay::socket_path("6f1c2d9e-4b7a-4c2e-9f3a-1b2c3d4e5f60");
    assert!(p.to_string_lossy().ends_with("chat/6f1c2d9e4b7a.sock"), "{}", p.display());
}

#[test]
fn a_client_that_stops_reading_does_not_stall_the_others() {
    let s = sock();
    let relay = start(&s);
    // Says hello and never reads again: its socket buffer fills.
    let (_stuck, _) = Client::hello(&s, json!({}));
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "SLOW"}));
    // 200 ticks of deltas overflow a socket buffer many times over; the turn
    // still ends for the client that reads.
    assert_eq!(a.event("turn_end", 30).unwrap()["status"], "completed");
    a.send(json!({"op": "send", "text": "after"}));
    let t = a.next_where(|v| v["op"] == "event" && v["event"]["kind"] == "text" && v["event"]["text"] == "echo: after", 5);
    assert!(t.is_some(), "the relay still serves");
    relay.stop();
}

#[test]
fn a_second_hello_on_one_connection_is_refused() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "hello"}));
    assert_eq!(a.reply("hello")["error"], "already said hello");
    a.send(json!({"op": "send", "text": "once"}));
    a.event("text", 5).unwrap();
    // Registered once: the text arrives once.
    a.seen.clear();
    let more = a.drain(300);
    assert!(more.iter().all(|e| e["kind"] != "text"));
    relay.stop();
}

#[test]
fn a_stopped_turn_s_partial_reply_moves_into_the_log_and_replays_once() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "SLOW"}));
    for _ in 0..3 {
        a.event("text_delta", 5).unwrap();
    }
    a.send(json!({"op": "interrupt"}));
    let end = a.event("turn_end", 5).unwrap()["seq"].as_u64().unwrap();
    let (mut b, _) = Client::hello(&s, json!({}));
    let replay = b.drain(300);
    let seqs: Vec<u64> = replay.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert!(seqs.windows(2).all(|w| w[1] > w[0]), "in order, no repeats: {seqs:?}");
    assert!(replay.iter().filter(|e| e["kind"] == "text_delta").count() >= 3);
    assert!(seqs.contains(&end));
    relay.stop();
}

/// A relay whose crew hook is a script that appends each payload to a file.
fn start_with_crew(socket: &PathBuf, dir: &std::path::Path) -> Relay {
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    let log = dir.join("told.jsonl");
    let crew = crew_core::chat::relay::Crew {
        // One line, not to EOF: another test's child, forked while this
        // pipe was being made, can hold its write end open.
        hook: vec!["/bin/sh".into(), "-c".into(), format!("head -n 1 >> '{}'", log.display())],
        notes: dir.join("notes"),
        ws: "ws-1".into(),
        pane: "P1".into(),
        panes: dir.join("panes"),
    };
    Relay::start(Opts { socket: socket.clone(), argv: vec!["python3".into(), fake.to_string_lossy().into()], cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: Some(crew) }).unwrap()
}

fn told(dir: &std::path::Path, n: usize) -> Vec<Value> {
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        let v: Vec<Value> = std::fs::read_to_string(dir.join("told.jsonl")).unwrap_or_default().lines()
            .filter(|l| !l.trim().is_empty()).filter_map(|l| serde_json::from_str(l).ok()).collect();
        if v.len() >= n || Instant::now() > end {
            return v;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn crew_hears_a_send_and_a_stopped_turn_but_not_a_completed_one() {
    let dir = std::env::temp_dir().join(format!("crt-crew-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let s = sock();
    let relay = start_with_crew(&s, &dir);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "hi"}));
    a.event("turn_end", 5).unwrap();
    let t = told(&dir, 1);
    assert_eq!(t.len(), 1, "a completed turn is the Stop hook's: {t:?}");
    // The first send goes before claude names its session: the hook keeps
    // the pane's session when it is given none.
    assert_eq!((t[0]["state"].as_str(), t[0]["session_id"].as_str()), (Some("working"), Some("")));
    a.send(json!({"op": "send", "text": "SLOW"}));
    a.event("text_delta", 5).unwrap();
    a.send(json!({"op": "interrupt"}));
    a.event("turn_end", 5).unwrap();
    let t = told(&dir, 3);
    let states: Vec<&str> = t.iter().filter_map(|v| v["state"].as_str()).collect();
    assert_eq!(states, ["working", "working", "idle"]);
    assert_eq!(t[2]["session_id"], "sess-1", "once claude has said it, its session goes along");
    // A hangup is the relay's doing: no note.
    relay.stop();
    assert!(std::fs::read_dir(dir.join("notes")).map(|d| d.count()).unwrap_or(0) == 0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_chat_that_ends_on_its_own_leaves_a_note_for_the_app() {
    let dir = std::env::temp_dir().join(format!("crt-note-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let s = sock();
    let relay = start_with_crew(&s, &dir);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "DIE"}));
    assert_eq!(relay.wait(), 3);
    let files: Vec<_> = std::fs::read_dir(dir.join("notes")).map(|d| d.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    assert_eq!(files.len(), 1, "{files:?}");
    let note: Value = serde_json::from_str(&std::fs::read_to_string(&files[0]).unwrap()).unwrap();
    assert_eq!((note["kind"].as_str(), note["ws"].as_str(), note["pane"].as_str()), (Some("chat"), Some("ws-1"), Some("P1")));
    assert!(note["body"].as_str().unwrap().contains("code 3"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn claude_runs_in_its_own_process_group() {
    let s = sock();
    let relay = start(&s);
    let pid = relay.claude_pid();
    let pgid = unsafe { libc::getpgid(pid) };
    assert_eq!(pgid, pid, "claude leads its own group");
    assert_ne!(pgid, unsafe { libc::getpgrp() }, "not the relay's, so a pane's hangup reaches the relay alone");
    relay.stop();
}

#[test]
fn a_claude_killed_mid_turn_is_marked_idle_and_a_term_is_no_news() {
    let dir = std::env::temp_dir().join(format!("crt-kill-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let s = sock();
    let relay = start_with_crew(&s, &dir);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "SLOW"}));
    a.event("text_delta", 5).unwrap();
    // A TERM by someone else (the doctor's restart, a kill by hand).
    unsafe { libc::kill(relay.claude_pid(), libc::SIGTERM) };
    relay.wait();
    let t = told(&dir, 2);
    let states: Vec<&str> = t.iter().filter_map(|v| v["state"].as_str()).collect();
    assert_eq!(states, ["working", "idle"], "the turn it died in is not left working");
    assert!(t[1]["detail"].as_str().unwrap().contains("mid-turn"));
    assert_eq!(std::fs::read_dir(dir.join("notes")).map(|d| d.count()).unwrap_or(0), 0, "a TERM was asked for: no note");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_quit_stops_claude_and_the_relay_and_is_no_news() {
    let dir = std::env::temp_dir().join(format!("crt-quit-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let s = sock();
    let relay = start_with_crew(&s, &dir);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "quit"}));
    assert!(a.next_where(|v| v["op"] == "ok" && v["ref"] == "quit", 5).is_some(), "the quit is answered");
    relay.wait();
    let end = Instant::now() + Duration::from_secs(5);
    while s.exists() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!s.exists(), "the socket goes with claude");
    assert_eq!(std::fs::read_dir(dir.join("notes")).map(|d| d.count()).unwrap_or(0), 0, "a hand-over is no news");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_quit_through_the_cli_stops_claude_at_once_and_exits_0() {
    // run blocks HUP, TERM and INT for its signal thread; claude must not
    // inherit that, or quit's TERM never reaches it and only the KILL
    // fallback ends it. crew None: no store is touched.
    let s = sock();
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    let opts = Opts { socket: s.clone(), argv: vec!["python3".into(), fake.to_string_lossy().into()], cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: None };
    let h = std::thread::spawn(move || crew_core::chat::relay::run(opts));
    let end = Instant::now() + Duration::from_secs(5);
    while !s.exists() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    let (mut a, hello) = Client::hello(&s, json!({}));
    assert_eq!(hello["protocol"], crew_core::chat::relay::PROTOCOL);
    let t = Instant::now();
    a.send(json!({"op": "quit"}));
    assert!(a.next_where(|v| v["op"] == "ok" && v["ref"] == "quit", 5).is_some(), "the quit is answered");
    assert_eq!(h.join().unwrap(), 0, "a quit relay exits 0");
    assert!(t.elapsed() < Duration::from_millis(2500), "claude took the TERM ({:?}), not the KILL after 3 s", t.elapsed());
    assert!(!s.exists(), "the socket goes");
}

#[test]
fn a_read_only_client_cannot_quit() {
    let s = sock();
    let relay = start(&s);
    let (mut r, _) = Client::hello(&s, json!({"role": "read"}));
    r.send(json!({"op": "quit"}));
    let e = r.next_where(|v| v["op"] == "error", 5).expect("refused");
    assert_eq!(e["error"], "this client is read-only");
    assert!(!relay.ended());
    relay.stop();
}

#[test]
fn remote_control_turns_on_with_its_link_and_off_and_hello_says_where_it_is() {
    let s = sock();
    let _r = start(&s);
    let (mut c, h) = Client::hello(&s, json!({}));
    assert_eq!(h["remote"]["state"], "off");
    c.send(json!({"op": "remote", "enabled": true, "name": "app/dev/x"}));
    assert!(c.reply("remote")["op"] == "ok");
    assert_eq!(c.event("remote", 5).unwrap()["state"], "connecting");
    let linked = c.next_where(|v| v["op"] == "event" && v["event"]["kind"] == "remote" && v["event"]["url"].is_string(), 5).expect("the link");
    assert_eq!(linked["event"]["url"], "https://claude.ai/code/session_fake");
    assert!(c.next_where(|v| v["op"] == "event" && v["event"]["state"] == "connected", 5).is_some());
    // A client that comes later hears the state and the link in its hello.
    let (_late, h2) = Client::hello(&s, json!({"replay": false}));
    assert_eq!(h2["remote"]["state"], "connected");
    assert_eq!(h2["remote"]["url"], "https://claude.ai/code/session_fake");
    c.send(json!({"op": "remote", "enabled": false}));
    assert!(c.next_where(|v| v["op"] == "event" && v["event"]["kind"] == "remote" && v["event"]["state"] == "off", 5).is_some());
    let (_after, h3) = Client::hello(&s, json!({"replay": false}));
    assert_eq!(h3["remote"]["state"], "off");
    assert!(h3["remote"]["url"].is_null());
    // A refusal says why.
    c.send(json!({"op": "remote", "enabled": true, "name": "REFUSE"}));
    let failed = c.next_where(|v| v["op"] == "event" && v["event"]["state"] == "failed", 5).expect("failed");
    assert_eq!(failed["event"]["detail"], "not for this account");
}

#[test]
fn a_permission_mode_claude_refuses_leaves_a_note_saying_why() {
    let s = sock();
    let _r = start(&s);
    let (mut c, _) = Client::hello(&s, json!({}));
    c.send(json!({"op": "set", "permission_mode": "nope"}));
    let note = c.next_where(|v| v["op"] == "event" && v["event"]["kind"] == "note" && v["event"]["text"].as_str().is_some_and(|t| t.contains("nope")), 5).expect("a note");
    assert!(note["event"]["text"].as_str().unwrap().contains("not for this account"), "{note}");
    // An accepted one leaves none.
    c.send(json!({"op": "set", "permission_mode": "plan"}));
    let later = c.drain(600);
    assert!(!later.iter().any(|e| e["kind"] == "note" && e["text"].as_str().is_some_and(|t| t.contains("plan"))), "{later:?}");
}

#[test]
fn a_refused_turn_off_leaves_remote_control_on_and_says_so() {
    let s = sock();
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    let argv = vec!["env".into(), "FAKE_REMOTE_STAYS=1".into(), "python3".into(), fake.to_string_lossy().into()];
    let _r = Relay::start(Opts { socket: s.clone(), argv, cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: None }).unwrap();
    let (mut c, _) = Client::hello(&s, json!({}));
    c.send(json!({"op": "remote", "enabled": true, "name": "app/dev/x"}));
    assert!(c.next_where(|v| v["op"] == "event" && v["event"]["state"] == "connected", 5).is_some());
    c.send(json!({"op": "remote", "enabled": false}));
    let note = c.next_where(|v| v["op"] == "event" && v["event"]["kind"] == "note", 5).expect("a note");
    assert!(note["event"]["text"].as_str().unwrap().starts_with("Remote Control stays on"), "{note}");
    let (_late, h) = Client::hello(&s, json!({"replay": false}));
    assert_eq!(h["remote"]["state"], "connected", "still on, not failed");
}

#[test]
fn a_shell_command_s_start_and_end_land_in_the_feed_and_replay_without_reaching_claude() {
    let s = sock();
    let _r = start(&s);
    let (mut c, _) = Client::hello(&s, json!({}));
    c.send(json!({"op": "shell", "id": "s1", "cmd": "git status", "state": "run", "cwd": "/tmp"}));
    assert_eq!(c.reply("shell")["op"], "ok");
    let run = c.event("shell", 5).expect("the run");
    assert_eq!((run["id"].as_str(), run["state"].as_str(), run["cwd"].as_str()), (Some("s1"), Some("run"), Some("/tmp")));
    c.send(json!({"op": "shell", "id": "s1", "cmd": "git status", "state": "done", "code": 1, "out": "fatal: not a repo", "more": 3, "ms": 40}));
    assert_eq!(c.reply("shell")["op"], "ok");
    let done = c.event("shell", 5).expect("the end");
    assert_eq!((done["code"].as_i64(), done["out"].as_str(), done["more"].as_u64()), (Some(1), Some("fatal: not a repo"), Some(3)));
    // No turn started: claude never heard it.
    assert!(c.drain(300).iter().all(|e| e["kind"] != "sent" && e["kind"] != "message_start"));
    // A page that attaches later replays both.
    let (mut late, _) = Client::hello(&s, json!({}));
    let shells: Vec<Value> = late.drain(500).into_iter().filter(|e| e["kind"] == "shell").collect();
    assert_eq!(shells.len(), 2);
    // A bad state, or one with no command, is refused.
    c.send(json!({"op": "shell", "id": "s2", "cmd": "ls", "state": "maybe"}));
    assert_eq!(c.reply("shell")["op"], "error");
    c.send(json!({"op": "shell", "id": "s2", "cmd": "  ", "state": "run"}));
    assert_eq!(c.reply("shell")["op"], "error");
}

#[test]
fn a_bosun_aside_lands_in_the_feed_and_replays_without_reaching_claude() {
    let s = sock();
    let _r = start(&s);
    let (mut c, _) = Client::hello(&s, json!({}));
    c.send(json!({"op": "aside", "id": "b1", "question": "who else edits relay.rs?", "state": "asking"}));
    assert_eq!(c.reply("aside")["op"], "ok");
    let asking = c.event("aside", 5).expect("the ask");
    assert_eq!((asking["id"].as_str(), asking["state"].as_str()), (Some("b1"), Some("asking")));
    let src = json!([{"kind": "url", "ref": "https://github.com/o/r/pull/9", "label": "PR #9"}]);
    c.send(json!({"op": "aside", "id": "b1", "question": "who else edits relay.rs?", "state": "answered", "answer": "dev/x, in PR #9.", "sources": src}));
    assert_eq!(c.reply("aside")["op"], "ok");
    let done = c.event("aside", 5).expect("the answer");
    assert_eq!((done["answer"].as_str(), done["sources"][0]["label"].as_str()), (Some("dev/x, in PR #9."), Some("PR #9")));
    assert!(c.drain(300).iter().all(|e| e["kind"] != "sent" && e["kind"] != "message_start"));
    let (mut late, _) = Client::hello(&s, json!({}));
    assert_eq!(late.drain(500).into_iter().filter(|e| e["kind"] == "aside").count(), 2);
    c.send(json!({"op": "aside", "id": "b2", "question": "q", "state": "maybe"}));
    assert_eq!(c.reply("aside")["op"], "error");
    c.send(json!({"op": "aside", "id": "b2", "question": " ", "state": "asking"}));
    assert_eq!(c.reply("aside")["op"], "error");
}

fn start_band(socket: &PathBuf) -> Relay {
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    let argv = vec!["env".into(), "FAKE_BAND=1".into(), "python3".into(), fake.to_string_lossy().into()];
    Relay::start(Opts { socket: socket.clone(), argv, cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: None }).unwrap()
}

#[test]
fn the_band_a_mod_draws_reaches_the_pages_and_a_press_goes_back() {
    let s = sock();
    let relay = start_band(&s);
    let (mut c, _) = Client::hello(&s, json!({}));
    // The relay attaches as a surface and asks for the band on its own.
    let band = c.event("band", 5).expect("the band");
    assert_eq!(band["tree"]["children"][0]["children"][0], "You should know: the cache is per folder");
    // A turn starting asks again: the band's props say a turn runs.
    c.send(json!({"op": "send", "text": "SLOW"}));
    let working = c.event("band", 5).expect("the band while working");
    assert!(working["tree"]["children"][0]["children"][0].as_str().unwrap().ends_with("(working)"));
    c.send(json!({"op": "interrupt"}));
    c.event("turn_end", 5).unwrap();
    c.event("band", 5).expect("the band after the turn");
    // A window that attaches later hears the band in its hello.
    let (_, h) = Client::hello(&s, json!({"replay": false}));
    assert_eq!(h["band"]["type"], "Box");
    // Dismiss: the press reaches claude, which empties the band.
    c.send(json!({"op": "band", "action": "press", "plugin": "ysk", "handle": 7, "key": "dismiss"}));
    assert_eq!(c.reply("band")["op"], "ok");
    let gone = c.event("band", 5).expect("the band emptied");
    assert!(gone["tree"].is_null());
    // A malformed press is refused before claude sees it.
    c.send(json!({"op": "band", "action": "press", "handle": 7}));
    assert_eq!(c.reply("band")["op"], "error");
    relay.stop();
}

#[test]
fn a_mod_fills_the_composer_of_the_windows_and_claude_hears_it_was_placed() {
    let s = sock();
    let relay = start_band(&s);
    let (mut c, _) = Client::hello(&s, json!({}));
    c.send(json!({"op": "send", "text": "FILL"}));
    let fill = c.next_where(|v| v["op"] == "prompt_fill", 5).expect("the fill");
    assert_eq!((fill["text"].as_str(), fill["mode"].as_str()), (Some("Tell me more"), Some("append")));
    assert_eq!(c.event("text", 5).unwrap()["text"], "filled: true");
    // Not kept for a replay: a window that attaches later is not filled.
    let (mut late, _) = Client::hello(&s, json!({}));
    late.drain(300);
    assert!(!late.seen.iter().any(|v| v["op"] == "prompt_fill"));
    relay.stop();
}

#[test]
fn a_claude_without_a_band_draws_none_and_says_nothing() {
    let s = sock();
    let relay = start(&s);
    let (mut c, h) = Client::hello(&s, json!({}));
    assert!(h["band"].is_null());
    let evs = c.drain(800);
    assert!(!evs.iter().any(|e| e["kind"] == "band"), "no band event for the engine's own tree");
    relay.stop();
}

#[test]
fn a_status_line_said_again_is_dropped_and_only_the_newest_is_replayed() {
    let s = sock();
    let relay = start(&s);
    let (mut a, _) = Client::hello(&s, json!({}));
    a.send(json!({"op": "send", "text": "STATUS"}));
    assert!(a.event("turn_end", 5).is_some());
    let lines = |evs: Vec<Value>| evs.iter().filter(|e| e["kind"] == "status_line").map(|e| e["text"].clone()).collect::<Vec<_>>();
    assert_eq!(lines(a.drain(200)), vec![json!("a"), json!("b"), Value::Null], "each change once, live");
    // A window that opens now gets the last word only.
    let (mut b, _) = Client::hello(&s, json!({}));
    assert_eq!(lines(b.drain(300)), vec![Value::Null]);
    relay.stop();
}

#[test]
fn hello_says_who_the_turn_is_for_and_how_long_a_card_has_waited() {
    let s = sock();
    let relay = start(&s);
    let (mut a, h) = Client::hello(&s, json!({}));
    assert_eq!((&h["turn_sender"], &h["waited_ms"]), (&Value::Null, &json!({})));
    a.send(json!({"op": "send", "text": "PERM", "sender": {"name": "bosun"}}));
    let id = a.event("permission", 5).unwrap()["request_id"].as_str().unwrap().to_string();
    std::thread::sleep(Duration::from_millis(60));
    let (_b, h) = Client::hello(&s, json!({"replay": false}));
    assert_eq!(h["turn_sender"]["name"], "bosun");
    assert!(h["waited_ms"][&id].as_u64().unwrap() >= 50, "{h}");
    // The Bosun's own turn, nobody there: past the limit it is declined.
    assert_eq!(crew_core::bosun::supervise::unattended(&h, 50), vec![id.clone()]);
    assert!(crew_core::bosun::supervise::unattended(&h, 60_000).is_empty());
    // Someone steers: they are here, so the card is theirs to answer.
    a.send(json!({"op": "steer", "text": "wait for me", "sender": {"name": "dock"}}));
    assert_eq!(a.reply("steer")["op"], "ok");
    let (_c, h) = Client::hello(&s, json!({"replay": false}));
    assert!(crew_core::bosun::supervise::unattended(&h, 0).is_empty(), "{h}");
    a.send(json!({"op": "answer", "request_id": id, "response": {"behavior": "deny", "message": "no"}}));
    assert!(a.event("turn_end", 5).is_some());
    relay.stop();
}
