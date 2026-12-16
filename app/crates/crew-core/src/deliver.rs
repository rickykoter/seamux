//! The one seam for everything that types into a pane: the board's Ask,
//! deep-plan's ask and quiz, the Dock's reply line, the limit-resume watcher
//! and the Bosun's dispatch.
//!
//! On a terminal pane each caller keeps its own typing, and its own check
//! that Claude is at its prompt, as before: `deliver` runs the caller's
//! `terminal` closure. On a chat pane (its pane file says view chat) nothing
//! is typed: the text goes to the pane's relay as a user message with its
//! sender, and a pick answers the question card waiting there. `seamux
//! chat-send` and `seamux chat-tail` give scripts the same door.

use crate::chat::relay;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How a delivery that waits behind a running turn begins.
pub const QUEUED: &str = "queued in the chat";

/// How a line that is not JSON is reported by `Conn::line`: the
/// connection is still good, and a follower skips it.
pub const BAD_LINE: &str = "the chat's relay sent a bad line";

/// How long a chat relay has to answer.
const WAIT: Duration = Duration::from_secs(5);

/// What goes into a pane.
#[derive(Clone, Debug, PartialEq)]
pub enum Message {
    /// A user message: on a terminal, typed and entered.
    Text { text: String, sender: Option<Value> },
    /// An option of a question the pane shows: on a terminal, its number
    /// typed into the prompt; on a chat, the waiting question card whose
    /// options include `label` (and, when given, whose text is `question`)
    /// answered with it.
    Pick { label: String, question: Option<String>, by: Option<String> },
    /// A control answer to one of the relay's waiting requests, as is.
    Answer { request_id: String, response: Value, by: Option<String> },
}

/// A chat pane's relay socket: Some when `pane`'s file (in crew's pane
/// folder) says view chat, whether or not its relay answers.
pub fn chat_socket(pane: &str) -> Option<PathBuf> {
    chat_socket_in(&crate::status::pane_dir(), pane)
}

/// `chat_socket`, with the pane folder given.
pub fn chat_socket_in(dir: &Path, pane: &str) -> Option<PathBuf> {
    if pane.trim().is_empty() {
        return None;
    }
    crate::status::read(dir, pane).filter(|p| p.is_chat()).map(|_| relay::socket_path(pane))
}

/// Deliver `msg` to `pane`: to its relay on a chat pane, else by the
/// caller's own `terminal` typing. Ok says what happened, for the caller to
/// show.
pub fn deliver(pane: &str, msg: &Message, terminal: impl FnOnce() -> Result<String, String>) -> Result<String, String> {
    deliver_to(chat_socket(pane), msg, terminal)
}

/// `deliver`, with the chat's socket found by the caller (None: not a chat
/// pane): a caller that keeps its own pane folder, and a test's fake chat.
pub fn deliver_to(sock: Option<PathBuf>, msg: &Message, terminal: impl FnOnce() -> Result<String, String>) -> Result<String, String> {
    match sock {
        Some(sock) => to_chat(&sock, msg),
        None => terminal(),
    }
}

/// `msg` to the relay at `sock`.
pub fn to_chat(sock: &Path, msg: &Message) -> Result<String, String> {
    let mut c = Conn::open(sock, "deliver")?;
    match msg {
        Message::Text { text, sender } => {
            let mut op = json!({"op": "send", "text": text});
            if let Some(s) = sender {
                op["sender"] = s.clone();
            }
            let r = c.call("send", op)?;
            Ok(match r.get("queued").and_then(Value::as_str) {
                Some(q) => format!("{QUEUED} ({q}): it goes when the turn ends"),
                None => "sent to the chat".into(),
            })
        }
        Message::Answer { request_id, response, by } => {
            c.call("answer", json!({"op": "answer", "request_id": request_id, "response": response, "by": by}))?;
            Ok("answered in the chat".into())
        }
        Message::Pick { label, question, by } => {
            let (request_id, response) = pick_answer(&c.hello, label, question.as_deref())?;
            c.call("answer", json!({"op": "answer", "request_id": request_id, "response": response, "by": by}))?;
            Ok(format!("answered \"{label}\" in the chat"))
        }
    }
}

/// The squashed form two texts are compared in: no whitespace.
fn squash(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

/// The waiting question card a pick answers, and the answer: the card's
/// input with `answers` naming `label` for its question (the shape
/// AskUserQuestion takes). With `question` given, the card is the one whose
/// question it is and that offers `label`; without, the one card offering
/// `label`. A card that could be meant is never guessed at: none, or two,
/// is a refusal, and the person answers in the chat.
/// Only a card with one question is answered here: several need every one
/// answered, which only the chat can do.
pub fn pick_answer(hello: &Value, label: &str, question: Option<&str>) -> Result<(String, Value), String> {
    let pending = hello.get("pending").and_then(Value::as_array).cloned().unwrap_or_default();
    let has = |q: &Value| q.get("options").and_then(Value::as_array).is_some_and(|o| o.iter().any(|x| x.get("label").and_then(Value::as_str) == Some(label)));
    let named = |q: &Value| question.is_some_and(|want| q.get("question").and_then(Value::as_str).is_some_and(|t| squash(t) == squash(want)));
    let any_q = |e: &&&Value, f: &dyn Fn(&Value) -> bool| e.get("questions").and_then(Value::as_array).is_some_and(|qs| qs.iter().any(f));
    let cards: Vec<&Value> = pending.iter().filter(|e| e.get("kind").and_then(Value::as_str) == Some("question")).collect();
    if cards.is_empty() {
        return Err("the chat is not asking a question now".into());
    }
    let by_name: Vec<&&Value> = cards.iter().filter(|e| any_q(e, &|q| named(q) && has(q))).collect();
    let by_label: Vec<&&Value> = cards.iter().filter(|e| any_q(e, &has)).collect();
    let found = if question.is_some() { by_name } else { by_label };
    let card = match found.as_slice() {
        [one] => *one,
        [] => return Err("the chat is not asking this question".into()),
        more => return Err(format!("{} questions in the chat offer \"{label}\": answer it in the chat", more.len())),
    };
    let qs = card.get("questions").and_then(Value::as_array).cloned().unwrap_or_default();
    if qs.len() != 1 {
        return Err(format!("the chat's question has {} parts: answer it in the chat", qs.len()));
    }
    let text = qs[0].get("question").and_then(Value::as_str).unwrap_or_default();
    let mut input = card.get("input").cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
    input["answers"] = json!({ text: label });
    let id = card.get("request_id").and_then(Value::as_str).ok_or("the question card has no request id")?;
    Ok((id.to_string(), json!({"behavior": "allow", "updatedInput": input})))
}

/// One connection to a relay, past its hello.
pub struct Conn {
    w: UnixStream,
    r: BufReader<UnixStream>,
    /// The relay's hello: protocol, next_seq, pending, queue, running.
    pub hello: Value,
}

impl Conn {
    /// Connect and say hello as a full client named `client`.
    pub fn open(sock: &Path, client: &str) -> Result<Conn, String> {
        Self::hello(sock, client, json!({"replay": false}), true)
    }

    /// `open`, saying what was seen (`after`) and whether to act (`full`).
    pub fn open_after(sock: &Path, client: &str, after: Option<u64>, full: bool) -> Result<Conn, String> {
        Self::hello(sock, client, after.map_or(json!({}), |a| json!({"after": a})), full)
    }

    fn hello(sock: &Path, client: &str, extra: Value, full: bool) -> Result<Conn, String> {
        let w = UnixStream::connect(sock).map_err(|e| format!("the chat's relay does not answer ({}): {e}", sock.display()))?;
        w.set_read_timeout(Some(WAIT)).map_err(|e| e.to_string())?;
        w.set_write_timeout(Some(WAIT)).map_err(|e| e.to_string())?;
        let r = BufReader::with_capacity(1 << 16, w.try_clone().map_err(|e| e.to_string())?);
        let mut c = Conn { w, r, hello: Value::Null };
        let mut hi = json!({"op": "hello", "client": client, "role": if full { "full" } else { "read" }});
        for (k, v) in extra.as_object().into_iter().flatten() {
            hi[k] = v.clone();
        }
        c.write(&hi)?;
        c.hello = c.until(|v| v.get("op").and_then(Value::as_str) == Some("hello"))?;
        if let Some(e) = protocol_refusal(&c.hello) {
            return Err(e);
        }
        Ok(c)
    }

    /// Wait for lines as long as it takes: a client that follows the chat.
    pub fn follow(&self) -> Result<(), String> {
        self.w.set_read_timeout(None).map_err(|e| e.to_string())
    }

    /// A handle that ends the connection from another thread
    /// (`shutdown`), so a reader blocked in `line` returns.
    pub fn closer(&self) -> Result<UnixStream, String> {
        self.w.try_clone().map_err(|e| e.to_string())
    }

    fn write(&mut self, v: &Value) -> Result<(), String> {
        writeln!(self.w, "{v}").map_err(|e| format!("the chat's relay: {e}"))
    }

    /// Whether more of the stream is here already, or comes within `d`.
    /// Nothing is read off it: the next `line` gets what came.
    pub fn more_within(&mut self, d: Duration) -> bool {
        if !self.r.buffer().is_empty() {
            return true;
        }
        let s = self.r.get_ref();
        let was = s.read_timeout().ok().flatten();
        if s.set_read_timeout(Some(d)).is_err() {
            return true;
        }
        let got = matches!(self.r.fill_buf(), Ok(b) if !b.is_empty());
        let _ = self.r.get_ref().set_read_timeout(was);
        got
    }

    /// The next line, parsed; Err at the end of the stream or past WAIT.
    pub fn line(&mut self) -> Result<Value, String> {
        let mut s = String::new();
        match self.r.read_line(&mut s) {
            Ok(0) => Err("the chat's relay closed the connection".into()),
            Ok(_) => serde_json::from_str(&s).map_err(|e| format!("{BAD_LINE}: {e}")),
            Err(e) => Err(format!("the chat's relay did not answer: {e}")),
        }
    }

    fn until(&mut self, f: impl Fn(&Value) -> bool) -> Result<Value, String> {
        loop {
            let v = self.line()?;
            if f(&v) {
                return Ok(v);
            }
        }
    }

    /// Send `op` and wait for its ok (its result) or error.
    pub fn call(&mut self, name: &str, op: Value) -> Result<Value, String> {
        self.write(&op)?;
        let v = self.until(|v| matches!(v.get("op").and_then(Value::as_str), Some("ok") | Some("error")) && v.get("ref").and_then(Value::as_str) == Some(name))?;
        if v.get("op").and_then(Value::as_str) == Some("error") {
            return Err(v.get("error").and_then(Value::as_str).unwrap_or("the relay refused it").to_string());
        }
        Ok(v.get("result").cloned().unwrap_or(Value::Null))
    }
}

/// Why a relay's hello can't be spoken to: no protocol, or a newer one
/// than this build's. An older relay reads and answers the same lines (the
/// app offers to restart it); an op it lacks it refuses as unknown.
fn protocol_refusal(hello: &Value) -> Option<String> {
    match hello.get("protocol").and_then(Value::as_u64) {
        Some(p) if p >= 1 && p <= relay::PROTOCOL as u64 => None,
        Some(p) => Some(format!("the chat's relay speaks protocol {p}, newer than this app's {}: update the app", relay::PROTOCOL)),
        None => Some("the chat's relay said no protocol: restart the chat".into()),
    }
}

/// The value after flag `name`, or a usage error.
fn value<'a>(it: &mut std::slice::Iter<'a, String>, name: &str) -> Result<&'a String, String> {
    it.next().filter(|v| !v.is_empty()).ok_or(format!("{name} wants a value"))
}

/// The JSON value after flag `name`, or a usage error.
fn json_value(it: &mut std::slice::Iter<'_, String>, name: &str) -> Result<Value, String> {
    let v = value(it, name)?;
    serde_json::from_str(v).map_err(|e| format!("{name} is not JSON ({e}): {v}"))
}

fn socket_arg(args: &[String]) -> Result<(PathBuf, Vec<String>), String> {
    let mut rest = Vec::new();
    let mut sock = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--socket" => sock = Some(PathBuf::from(value(&mut it, "--socket")?)),
            "--pane" => {
                let p = value(&mut it, "--pane")?;
                sock = Some(chat_socket(p).ok_or(NOT_CHAT)?);
            }
            _ => rest.push(a.clone()),
        }
    }
    let sock = match sock {
        Some(s) => s,
        None => {
            let p = crate::ident::pane_id();
            chat_socket(&p).ok_or(NOT_CHAT)?
        }
    };
    Ok((sock, rest))
}

const NOT_CHAT: &str = "not a chat pane";

/// `seamux chat-send [--pane ID | --socket P] [--sender JSON] TEXT`, or
/// `--pick LABEL [--question TEXT]`, or `--answer REQUEST --response JSON`.
/// Exit 0 delivered, 2 usage, 3 not a chat pane (a caller then types into
/// its terminal as before), 4 the chat refused it or its relay did not
/// answer. 4, not 1: a seamux too old to know chat-send fails with 1 or 2,
/// which a caller must read as "type as before", never as a chat's no.
pub fn send_main(args: &[String]) -> i32 {
    if args.iter().any(|a| a == "-h" || a == "--help") {
        println!("usage: seamux chat-send [--pane ID | --socket PATH] [--by WHO] (TEXT [--sender JSON] | --pick LABEL [--question TEXT] | --answer REQUEST --response JSON)\nexit 3: the pane is not a chat pane; exit 4: the chat refused it");
        return 0;
    }
    let (sock, rest) = match socket_arg(args) {
        Ok(x) => x,
        Err(e) if e == NOT_CHAT => {
            eprintln!("chat-send: {e}");
            return 3;
        }
        Err(e) => {
            eprintln!("chat-send: {e}");
            return 2;
        }
    };
    let mut it = rest.iter();
    let (mut text, mut sender, mut pick, mut question, mut answer, mut response, mut by) = (None, None, None, None, None, None, None);
    while let Some(a) = it.next() {
        let got: Result<(), String> = (|| {
            match a.as_str() {
                "--sender" => sender = Some(json_value(&mut it, "--sender")?),
                "--pick" => pick = Some(value(&mut it, "--pick")?.clone()),
                "--question" => question = Some(value(&mut it, "--question")?.clone()),
                "--answer" => answer = Some(value(&mut it, "--answer")?.clone()),
                "--response" => response = Some(json_value(&mut it, "--response")?),
                "--by" => by = Some(value(&mut it, "--by")?.clone()),
                t if text.is_none() && !t.starts_with("--") => text = Some(t.to_string()),
                other => return Err(format!("unknown argument {other:?}")),
            }
            Ok(())
        })();
        if let Err(e) = got {
            eprintln!("chat-send: {e}");
            return 2;
        }
    }
    let msg = match (text, pick, answer) {
        (Some(text), None, None) => Message::Text { text, sender },
        (None, Some(label), None) => Message::Pick { label, question, by },
        (None, None, Some(request_id)) => match response {
            Some(response) => Message::Answer { request_id, response, by },
            None => {
                eprintln!("chat-send: --answer wants --response JSON");
                return 2;
            }
        },
        _ => {
            eprintln!("chat-send: say one of TEXT, --pick LABEL or --answer REQUEST");
            return 2;
        }
    };
    match to_chat(&sock, &msg) {
        Ok(s) => {
            println!("{s}");
            0
        }
        Err(e) => {
            eprintln!("chat-send: {e}");
            4
        }
    }
}

/// `seamux chat-tail [--pane ID | --socket P] [--after N] [--follow]`: the
/// chat's events as JSON lines, from after seq N (all kept ones without),
/// then, with --follow, live until the relay closes. Exit 3 for a pane that
/// is not a chat.
pub fn tail_main(args: &[String]) -> i32 {
    let (sock, rest) = match socket_arg(args) {
        Ok(x) => x,
        Err(e) => {
            eprintln!("chat-tail: {e}");
            return if e == NOT_CHAT { 3 } else { 2 };
        }
    };
    let mut after = None;
    let mut follow = false;
    let mut it = rest.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--after" => match value(&mut it, "--after").and_then(|n| n.parse::<u64>().map_err(|_| format!("--after wants a number, not {n:?}"))) {
                Ok(n) => after = Some(n),
                Err(e) => {
                    eprintln!("chat-tail: {e}");
                    return 2;
                }
            },
            "--follow" => follow = true,
            other => {
                eprintln!("chat-tail: unknown argument {other:?}");
                return 2;
            }
        }
    }
    let mut c = match Conn::open_after(&sock, "chat-tail", after, false) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("chat-tail: {e}");
            return 1;
        }
    };
    if follow {
        let _ = c.follow();
    }
    // The replay ends at the seq before hello's next_seq: without --follow,
    // stop there.
    let last = c.hello.get("next_seq").and_then(Value::as_u64).unwrap_or(0).saturating_sub(1);
    let out = std::io::stdout();
    let next = c.hello.get("next_seq").and_then(Value::as_u64).unwrap_or(0);
    if !follow && (next == 0 || after.is_some_and(|a| a >= last)) {
        return 0;
    }
    loop {
        let v = match c.line() {
            Ok(v) => v,
            Err(_) => return 0,
        };
        if v.get("op").and_then(Value::as_str) != Some("event") {
            continue;
        }
        let e = &v["event"];
        let _ = writeln!(out.lock(), "{e}");
        if !follow && e.get("seq").and_then(Value::as_u64).is_some_and(|s| s >= last) {
            return 0;
        }
    }
}

/// A fake chat pane for tests in any crate: a relay over crew-core's
/// fake claude (tests/fixtures/chat/fake-claude.py), and a look at what it
/// said. Not for use outside tests.
#[doc(hidden)]
pub mod testkit {
    use super::Conn;
    use crate::chat::relay::{Opts, Relay};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    /// The relay and its socket, a short path under /tmp named by `tag`.
    pub fn fake_chat(tag: &str) -> (Relay, PathBuf) {
        let s = PathBuf::from(format!("/tmp/{tag}-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&s);
        let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/chat/fake-claude.py");
        let r = Relay::start(Opts { socket: s.clone(), argv: vec!["python3".into(), fake.into()], cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: None }).unwrap();
        (r, s)
    }

    /// Whether the chat at `s` shows a text containing `want` within 5 s.
    pub fn chat_says(s: &Path, want: &str) -> bool {
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end {
            let Ok(mut c) = Conn::open_after(s, "test", None, false) else { return false };
            let last = c.hello["next_seq"].as_u64().unwrap_or(0);
            while let Ok(v) = c.line() {
                let e = &v["event"];
                if e["kind"] == "text" && e["text"].as_str().is_some_and(|t| t.contains(want)) {
                    return true;
                }
                if e["seq"].as_u64().is_some_and(|q| q + 1 >= last) {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(id: &str, questions: Value) -> Value {
        json!({"seq": 4, "kind": "question", "request_id": id, "questions": questions,
               "input": {"questions": questions}, "tool_use_id": "t1"})
    }

    #[test]
    fn a_pick_answers_the_card_with_that_option_and_names_its_question() {
        let q = json!([{"question": "Ship it now?", "header": "Ship", "options": [{"label": "Yes"}, {"label": "Later"}]}]);
        let hello = json!({"pending": [{"seq": 2, "kind": "permission", "request_id": "p1"}, card("q1", q.clone())]});
        let (id, r) = pick_answer(&hello, "Later", None).unwrap();
        assert_eq!(id, "q1");
        assert_eq!(r["behavior"], "allow");
        assert_eq!(r["updatedInput"]["answers"], json!({"Ship it now?": "Later"}));
        assert_eq!(r["updatedInput"]["questions"], q, "the card's input goes back with the answers");
        assert!(pick_answer(&hello, "Later", Some("Ship  it now?")).is_ok(), "the question matches with spaces aside");
        assert_eq!(pick_answer(&hello, "Later", Some("Another?")).unwrap_err(), "the chat is not asking this question");
        assert_eq!(pick_answer(&hello, "Never", None).unwrap_err(), "the chat is not asking this question");
        assert_eq!(pick_answer(&json!({"pending": []}), "Yes", None).unwrap_err(), "the chat is not asking a question now");
        let two = json!([{"question": "A?", "options": [{"label": "Yes"}]}, {"question": "B?", "options": [{"label": "No"}]}]);
        assert!(pick_answer(&json!({"pending": [card("q2", two)]}), "Yes", None).unwrap_err().contains("2 parts"));
        // Two cards offer "Yes": the question names one, else nothing is guessed.
        let a = json!([{"question": "Deploy?", "options": [{"label": "Yes"}]}]);
        let b = json!([{"question": "Merge?", "options": [{"label": "Yes"}, {"label": "No"}]}]);
        let both = json!({"pending": [card("qa", a), card("qb", b)]});
        assert_eq!(pick_answer(&both, "Yes", Some("Merge?")).unwrap().0, "qb");
        assert!(pick_answer(&both, "Yes", None).unwrap_err().contains("2 questions in the chat offer \"Yes\""));
        assert_eq!(pick_answer(&both, "No", Some("Something else?")).unwrap_err(), "the chat is not asking this question", "a named question must match");
        assert_eq!(pick_answer(&both, "No", None).unwrap().0, "qb", "unnamed, the one card that offers it");
    }

    #[test]
    fn only_a_pane_whose_file_says_chat_has_a_chat_socket() {
        let d = std::env::temp_dir().join(format!("sx-deliver-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        crate::status::write(&d, &crate::status::Pane { view: Some("chat".into()), ..crate::status::Pane::new("W", "CHAT1") });
        crate::status::write(&d, &crate::status::Pane::new("W", "TERM1"));
        assert_eq!(chat_socket_in(&d, "CHAT1"), Some(relay::socket_path("CHAT1")));
        assert_eq!(chat_socket_in(&d, "TERM1"), None);
        assert_eq!(chat_socket_in(&d, "NOFILE"), None);
        assert_eq!(chat_socket_in(&d, ""), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn an_older_relay_opens_and_a_newer_or_unnamed_one_is_refused() {
        assert_eq!(super::protocol_refusal(&serde_json::json!({"protocol": relay::PROTOCOL})), None);
        assert_eq!(super::protocol_refusal(&serde_json::json!({"protocol": 1})), None, "an older relay: the app offers a restart");
        assert!(super::protocol_refusal(&serde_json::json!({"protocol": relay::PROTOCOL + 1})).unwrap().contains("update the app"));
        assert!(super::protocol_refusal(&serde_json::json!({"protocol": 0})).is_some());
        assert!(super::protocol_refusal(&serde_json::json!({})).is_some());
    }
}
