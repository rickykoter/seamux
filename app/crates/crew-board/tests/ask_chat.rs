//! The board's Ask on a chat pane: the pick answers the chat's question card
//! through crew-core's deliver, and nothing is typed. One test: it sets
//! HOME for the board's plans folder.

use crew_board::ask::{self, Runner};
use crew_core::deliver::testkit::{chat_says, fake_chat};
use serde_json::json;

struct NoTerminal;
impl Runner for NoTerminal {
    fn run(&self, argv: &[&str]) -> (i32, String) {
        panic!("typed into a terminal on a chat pane: {argv:?}")
    }
}

#[test]
fn an_ask_on_a_chat_pane_answers_its_question_card() {
    let home = std::env::temp_dir().join(format!("ask-chat-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    let asks = home.join(".claude/plans/asks");
    std::fs::create_dir_all(&asks).unwrap();
    std::env::set_var("HOME", &home);
    let aid = "chat-ask-1";
    let write = || std::fs::write(asks.join(format!("{aid}.json")), json!({"id": aid, "options": [{"label": "Yes"}, {"label": "Later"}], "surface": "CHATP", "answer": null}).to_string()).unwrap();
    write();
    std::fs::write(asks.join(format!("{aid}.html")), "<html></html>").unwrap();


    let (relay, s) = fake_chat("ask-chat");
    let sock = s.clone();
    // Not asking yet: the chat refuses, and the pick stays open.
    let (ok, delivered, detail) = ask::answer_via(aid, "2", &NoTerminal, &|p| (p == "CHATP").then(|| sock.clone()));
    assert!(!ok && !delivered && detail.contains("not asking a question"), "{detail}");
    let rec: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(asks.join(format!("{aid}.json"))).unwrap()).unwrap();
    assert!(rec["answer"].is_null(), "a refused pick records nothing");
    crew_core::deliver::to_chat(&s, &crew_core::deliver::Message::Text { text: "ASK".into(), sender: None }).unwrap();
    let mut res = (false, false, String::new());
    for _ in 0..100 {
        res = ask::answer_via(aid, "2", &NoTerminal, &|p| (p == "CHATP").then(|| sock.clone()));
        if res.0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(res.0 && res.1, "{res:?}");
    assert_eq!(res.2, "answered \"Later\" in the chat");
    assert!(chat_says(&s, "picked: Later"));
    let rec: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(asks.join(format!("{aid}.json"))).unwrap()).unwrap();
    assert_eq!(rec["answer"]["delivered"], true);
    relay.stop();
    let _ = std::fs::remove_dir_all(&home);
}
