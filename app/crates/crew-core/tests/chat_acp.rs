//! chat-relay in ACP mode against fake-acp.py over its unix socket.

use crew_core::chat::relay::{Opts, Protocol, Relay};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

struct Sock {
    r: BufReader<UnixStream>,
    w: UnixStream,
}

impl Sock {
    fn open(path: &Path) -> Sock {
        let s = UnixStream::connect(path).expect("connect");
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let w = s.try_clone().unwrap();
        Sock { r: BufReader::new(s), w }
    }

    fn send(&mut self, v: Value) {
        writeln!(self.w, "{v}").unwrap();
        self.w.flush().unwrap();
    }

    fn next(&mut self) -> Value {
        let mut line = String::new();
        let n = self.r.read_line(&mut line).expect("read");
        assert!(n > 0, "eof");
        serde_json::from_str(&line).expect("json")
    }

    fn wait_event(&mut self, pred: impl Fn(&Value) -> bool) -> Value {
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end {
            let v = self.next();
            if v["op"] == "event" && pred(&v["event"]) {
                return v["event"].clone();
            }
        }
        panic!("timed out waiting for event");
    }
}

fn fake_acp() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-acp.py")
}

fn tmp_sock(name: &str) -> PathBuf {
    let p = PathBuf::from(format!("/tmp/sx-acp-{name}-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&p);
    p
}

#[test]
fn acp_relay_handles_prompt_permission_cancel_and_settings() {
    let s = tmp_sock("main");
    let relay = Relay::start_with(
        Opts {
            socket: s.clone(),
            argv: vec!["python3".into(), fake_acp().to_string_lossy().into()],
            cwd: None,
            log_to_stderr: true,
            quiet: true,
            stdio: false,
            crew: None,
        },
        Protocol::Acp { resume: None, model: None },
    )
    .expect("start acp relay");

    let mut c = Sock::open(&s);
    c.send(json!({"op": "hello"}));
    let hello = c.next();
    assert_eq!(hello["op"], "hello");
    assert_eq!(hello["session_id"], "acp-test-session-1");
    assert_eq!(hello["effort"], "high");
    assert_eq!(hello["models"].as_array().unwrap().len(), 2);
    assert_eq!(hello["efforts"], json!(["low", "medium", "high", "xhigh"]));

    // Simple prompt + echo + usage + turn_end.
    c.send(json!({"op": "send", "text": "hello"}));
    let txt = c.wait_event(|e| e["kind"] == "text");
    assert_eq!(txt["text"], "echo:hello");
    let end = c.wait_event(|e| e["kind"] == "turn_end");
    assert_eq!(end["status"], "completed");

    // Permission round-trip.
    c.send(json!({"op": "send", "text": "need-permission"}));
    let perm = c.wait_event(|e| e["kind"] == "permission");
    assert_eq!(perm["tool"], "run_command");
    let req_id = perm["request_id"].as_str().unwrap().to_string();
    c.send(json!({"op": "answer", "request_id": req_id, "response": {"behavior": "allow"}}));
    let res = c.wait_event(|e| e["kind"] == "tool_result");
    assert_eq!(res["is_error"], false);
    assert!(res["content"].as_str().unwrap().contains("ok"));
    let txt2 = c.wait_event(|e| e["kind"] == "text");
    assert_eq!(txt2["text"], "perm=allow");
    let _ = c.wait_event(|e| e["kind"] == "turn_end");

    // Mode, model, effort settings.
    c.send(json!({"op": "set", "permission_mode": "acceptEdits"}));
    let init = c.wait_event(|e| e["kind"] == "init" && e["permission_mode"] == "acceptEdits");
    assert_eq!(init["permission_mode"], "acceptEdits");

    c.send(json!({"op": "set", "model": "gemini-4-hydrogen"}));
    let init2 = c.wait_event(|e| e["kind"] == "init" && e["model"] == "gemini-4-hydrogen");
    assert_eq!(init2["model"], "gemini-4-hydrogen");

    c.send(json!({"op": "set", "effort": "medium"}));
    let ef = c.wait_event(|e| e["kind"] == "effort" && e["level"] == "medium");
    assert_eq!(ef["level"], "medium");

    // Mid-turn interrupt.
    c.send(json!({"op": "send", "text": "slow-cancel"}));
    let _ = c.wait_event(|e| e["kind"] == "sent");
    c.send(json!({"op": "interrupt"}));
    let cancelled = c.wait_event(|e| e["kind"] == "turn_end");
    assert_eq!(cancelled["status"], "interrupted");

    relay.stop();
}

#[test]
fn acp_relay_resumes_and_replays_history() {
    let s = tmp_sock("resume");
    let relay = Relay::start_with(
        Opts {
            socket: s.clone(),
            argv: vec!["python3".into(), fake_acp().to_string_lossy().into()],
            cwd: None,
            log_to_stderr: true,
            quiet: true,
            stdio: false,
            crew: None,
        },
        Protocol::Acp { resume: Some("old-ses-99".into()), model: None },
    )
    .expect("start acp relay with resume");

    let mut c = Sock::open(&s);
    c.send(json!({"op": "hello"}));
    let hello = c.next();
    assert_eq!(hello["session_id"], "old-ses-99");
    let h_start = c.wait_event(|e| e["kind"] == "history" && e["phase"] == "start");
    assert_eq!(h_start["turns"], 1);
    let sent = c.wait_event(|e| e["kind"] == "sent");
    assert_eq!(sent["text"], "earlier");
    let text = c.wait_event(|e| e["kind"] == "text");
    assert_eq!(text["text"], "replayed");
    let _ = c.wait_event(|e| e["kind"] == "history" && e["phase"] == "end");

    relay.stop();
}
