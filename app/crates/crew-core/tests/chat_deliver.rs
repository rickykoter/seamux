//! crew-core's deliver seam against a real relay over fake-claude.py: a
//! user message (with its sender) and a pick on a question card, as the
//! board's Ask, deep-plan's ask, the Dock's reply, the limit-resume watcher
//! and the Bosun send them to a chat pane.

use crew_core::chat::relay::{Opts, Relay};
use crew_core::deliver::{self, Conn, Message};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

static N: AtomicU32 = AtomicU32::new(0);

fn start() -> (Relay, PathBuf) {
    let s = PathBuf::from(format!("/tmp/cdl-{}-{}.sock", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_file(&s);
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    let r = Relay::start(Opts { socket: s.clone(), argv: vec!["python3".into(), fake.to_string_lossy().into()], cwd: None, log_to_stderr: true, quiet: true, crew: None }).unwrap();
    (r, s)
}

/// Events from the start, until one matches or `secs` pass.
fn wait_event(s: &PathBuf, f: impl Fn(&Value) -> bool, secs: u64) -> Option<Value> {
    let end = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < end {
        let mut c = Conn::open_after(s, "test", None, false).unwrap();
        while let Ok(v) = c.line() {
            if v["op"] == "event" && f(&v["event"]) {
                return Some(v["event"].clone());
            }
            if v["op"] == "event" && v["event"]["seq"].as_u64().unwrap_or(0) + 1 >= c.hello["next_seq"].as_u64().unwrap_or(0) {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

fn text_of(s: &PathBuf, want: &str) -> bool {
    wait_event(s, |e| e["kind"] == "text" && e["text"].as_str().is_some_and(|t| t.contains(want)), 5).is_some()
}

#[test]
fn a_text_reaches_the_chat_with_its_sender_and_claude_answers() {
    let (relay, s) = start();
    let msg = Message::Text { text: "hello there".into(), sender: Some(json!({"name": "board"})) };
    let said = deliver::to_chat(&s, &msg).unwrap();
    assert_eq!(said, "sent to the chat");
    let sent = wait_event(&s, |e| e["kind"] == "sent", 5).expect("a sent event");
    assert_eq!(sent["sender"]["name"], "board");
    assert!(text_of(&s, "echo: hello there"));
    relay.stop();
}

#[test]
fn a_text_sent_mid_turn_is_queued_and_says_so() {
    let (relay, s) = start();
    deliver::to_chat(&s, &Message::Text { text: "SLOW".into(), sender: None }).unwrap();
    wait_event(&s, |e| e["kind"] == "text_delta", 5).expect("the slow turn runs");
    let said = deliver::to_chat(&s, &Message::Text { text: "after".into(), sender: None }).unwrap();
    assert!(said.starts_with("queued in the chat"), "{said}");
    relay.stop();
}

#[test]
fn a_pick_answers_the_question_card_and_claude_reads_the_answer() {
    let (relay, s) = start();
    deliver::to_chat(&s, &Message::Text { text: "ASK".into(), sender: None }).unwrap();
    wait_event(&s, |e| e["kind"] == "question", 5).expect("the question card");
    let wrong = deliver::to_chat(&s, &Message::Pick { label: "Never".into(), question: None, by: Some("board".into()) });
    assert_eq!(wrong.unwrap_err(), "the chat is not asking this question");
    let said = deliver::to_chat(&s, &Message::Pick { label: "Later".into(), question: Some("Ship it now?".into()), by: Some("board".into()) }).unwrap();
    assert_eq!(said, "answered \"Later\" in the chat");
    let answered = wait_event(&s, |e| e["kind"] == "answered", 5).expect("answered");
    assert_eq!(answered["by"], "board");
    assert!(text_of(&s, "picked: Later"), "claude got the pick as AskUserQuestion's answers");
    let again = deliver::to_chat(&s, &Message::Pick { label: "Yes".into(), question: None, by: None });
    assert_eq!(again.unwrap_err(), "the chat is not asking a question now", "a second pick finds the card gone");
    relay.stop();
}

#[test]
fn chat_send_exits_3_for_a_pane_that_is_not_a_chat() {
    // No pane file names this pane: not a chat, so a caller types as before.
    let code = deliver::send_main(&["--pane".into(), format!("NO-SUCH-PANE-{}", std::process::id()), "hi".into()]);
    assert_eq!(code, 3);
}

#[test]
fn chat_send_delivers_through_a_socket() {
    let (relay, s) = start();
    let code = deliver::send_main(&["--socket".into(), s.to_string_lossy().into(), "from a script".into()]);
    assert_eq!(code, 0);
    assert!(text_of(&s, "echo: from a script"));
    assert_eq!(deliver::send_main(&["--socket".into(), s.to_string_lossy().into()]), 2, "nothing to send is a usage error");
    relay.stop();
}
