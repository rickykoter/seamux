//! A chat pane's commands: start one, attach the page to its relay (the
//! events over a Channel, as pty_app streams a terminal's bytes), and send
//! it messages, answers, a stop and settings.
//!
//! The page reads the relay's own lines: first `{"op":"hello",..}` (the
//! cards still waiting, the queue, whether a turn runs), then
//! `{"op":"event","event":{seq,kind,..}}` for the replay after the seq the
//! page already has, and live ones after it. When the relay's socket closes
//! (claude exited, the pane was closed) the last line is
//! `{"op":"relay_gone"}`; a detach sends nothing more.
//!
//! The other commands each open a connection of their own that asks for no
//! replay (crew-core deliver::Conn::open), so their answer is the relay's
//! reply to that one op: its result, or its error as the command's error.

use std::collections::HashMap;
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use crew_core::deliver::Conn;
use serde_json::{json, Value};
use tauri::ipc::{Channel, InvokeResponseBody};

/// An attached page: the handle that ends its connection, and whether the
/// page asked for the end (then no relay_gone follows).
struct Attached {
    closer: UnixStream,
    detached: Arc<AtomicBool>,
}

fn attached() -> &'static Mutex<HashMap<u32, Attached>> {
    static A: OnceLock<Mutex<HashMap<u32, Attached>>> = OnceLock::new();
    A.get_or_init(Default::default)
}

static NEXT: AtomicU32 = AtomicU32::new(1);

/// The relay socket of chat pane `surface`, or why there is none.
fn socket(surface: &str) -> Result<PathBuf, String> {
    crew_core::deliver::chat_socket(surface).ok_or_else(|| format!("{surface} is not a chat pane"))
}

/// The line the page hears when the relay is gone.
pub const GONE: &str = r#"{"op":"relay_gone"}"#;

/// Follow `c` until its relay closes or `emit` says the page went away:
/// the hello first, then every line as the relay sent it (one that is not
/// JSON is skipped: the relay is still there). True when the relay closed
/// (the caller then tells the page it is gone).
pub fn pump(mut c: Conn, emit: impl Fn(&str) -> bool) -> bool {
    if !emit(&c.hello.to_string()) {
        return false;
    }
    loop {
        match c.line() {
            Ok(v) => {
                if !emit(&v.to_string()) {
                    return false;
                }
            }
            Err(e) if e.starts_with(crew_core::deliver::BAD_LINE) => continue,
            Err(_) => return true,
        }
    }
}

/// Start a chat pane in workspace `workspace_id` at `cwd`: claude -p behind
/// its relay, on the harness and profile given (the registry's default
/// otherwise), resuming `resume` when given. Answers the new pane's id.
#[tauri::command]
pub async fn chat_start(workspace_id: String, cwd: String, harness: Option<String>, profile: Option<String>,
                        model: Option<String>, resume: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let line = crew_core::harness::chat_launch(Path::new(&cwd), harness.as_deref(), profile.as_deref(), model.as_deref(), resume.as_deref())?;
        seamux_app::backend::get()?.start_session(&workspace_id, &cwd, &line)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Bring a chat pane whose relay is gone back, in its own pane: its chat
/// line, resuming the session its pane file names, typed into the shell the
/// relay left. Refused while its relay still answers or a claude still runs
/// on its terminal.
#[tauri::command]
pub async fn chat_resume(surface_id: String, cwd: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let pane = chat_pane(&crew_core::status::pane_dir(), &surface_id)?;
        if Conn::open(&socket(&surface_id)?, "app").is_ok() {
            return Err("the chat is still running".into());
        }
        let t = seamux_app::backend::get()?.target(&surface_id)?.ok_or("the chat's tmux session is gone")?;
        if crew_core::backend::tmux::runs_claude(&t) {
            return Err("a claude still runs in that pane".into());
        }
        let session = Some(pane.session.as_str()).filter(|s| !s.is_empty());
        let dir = (!cwd.is_empty()).then(|| Path::new(&cwd));
        let line = crew_core::harness::resume_for(Some(&pane), session, dir)?;
        use crew_core::backend::tmux;
        let _ = tmux::tmux(&t.socket, &["send-keys", "-t", &tmux::pane_of(&t), "C-u"]);
        tmux::send_text(&t, &format!("{line}\r"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Chat pane `surface`'s file in `dir`, or why there is none.
fn chat_pane(dir: &Path, surface: &str) -> Result<crew_core::status::Pane, String> {
    crew_core::status::read(dir, surface).filter(|p| p.is_chat()).ok_or_else(|| format!("{surface} is not a chat pane"))
}

/// Attach the page to chat pane `surface_id`: the hello, the events after
/// seq `after` (all kept ones without), then live ones, over `on_event`.
/// Answers the attachment's id, for chat_detach.
#[tauri::command]
pub async fn chat_attach(surface_id: String, after: Option<u64>, on_event: Channel) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let c = Conn::open_after(&socket(&surface_id)?, "app", after, false)?;
        c.follow()?;
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let detached = Arc::new(AtomicBool::new(false));
        attached().lock().unwrap().insert(id, Attached { closer: c.closer()?, detached: detached.clone() });
        std::thread::spawn(move || {
            let send = |s: &str| on_event.send(InvokeResponseBody::Json(s.to_string())).is_ok();
            if pump(c, send) && !detached.load(Ordering::SeqCst) {
                let _ = on_event.send(InvokeResponseBody::Json(GONE.into()));
            }
            attached().lock().unwrap().remove(&id);
        });
        Ok(id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// End attachment `id`: its connection closes, and nothing more is sent.
#[tauri::command]
pub async fn chat_detach(id: u32) {
    if let Some(a) = attached().lock().unwrap().remove(&id) {
        a.detached.store(true, Ordering::SeqCst);
        let _ = a.closer.shutdown(Shutdown::Both);
    }
}

/// End every attachment: the page calls it as it loads, so one a reload
/// left behind (its page gone without a chat_detach) does not wait for the
/// chat's next event to notice.
#[tauri::command]
pub async fn chat_reset() {
    let all: Vec<Attached> = attached().lock().unwrap().drain().map(|(_, a)| a).collect();
    for a in all {
        a.detached.store(true, Ordering::SeqCst);
        let _ = a.closer.shutdown(Shutdown::Both);
    }
}

/// One op on chat pane `surface`'s relay: its result.
fn op(surface: &str, name: &str, body: Value) -> Result<Value, String> {
    Conn::open(&socket(surface)?, "app")?.call(name, body)
}

/// Run `f` off the async runtime.
async fn blocking(f: impl FnOnce() -> Result<Value, String> + Send + 'static) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// A user message, with who sent it. Answers `{}` when it went, or
/// `{"queued": id}` when it waits for the running turn.
#[tauri::command]
pub async fn chat_send(surface_id: String, text: String, sender: Option<Value>) -> Result<Value, String> {
    blocking(move || {
        let mut body = json!({"op": "send", "text": text});
        if let Some(s) = sender {
            body["sender"] = s;
        }
        op(&surface_id, "send", body)
    })
    .await
}

/// Answer a waiting permission or question card. The first answer wins: a
/// second is an error ("already answered").
#[tauri::command]
pub async fn chat_answer(surface_id: String, request_id: String, response: Value, by: Option<String>) -> Result<Value, String> {
    blocking(move || op(&surface_id, "answer", json!({"op": "answer", "request_id": request_id, "response": response, "by": by}))).await
}

/// Take queued message `id` out of the queue.
#[tauri::command]
pub async fn chat_cancel(surface_id: String, id: String) -> Result<Value, String> {
    blocking(move || op(&surface_id, "cancel", json!({"op": "cancel", "id": id}))).await
}

/// Send queued message `id` now: the running turn is stopped first.
#[tauri::command]
pub async fn chat_send_now(surface_id: String, id: String) -> Result<Value, String> {
    blocking(move || op(&surface_id, "send_now", json!({"op": "send_now", "id": id}))).await
}

/// Stop the running turn (claude's interrupt). The queue is held.
#[tauri::command]
pub async fn chat_interrupt(surface_id: String) -> Result<Value, String> {
    blocking(move || op(&surface_id, "interrupt", json!({"op": "interrupt"}))).await
}

/// Change the model or the permission mode, for the turns that follow.
#[tauri::command]
pub async fn chat_set(surface_id: String, model: Option<String>, permission_mode: Option<String>) -> Result<Value, String> {
    blocking(move || {
        let mut body = json!({"op": "set"});
        match (model, permission_mode) {
            (Some(m), None) => body["model"] = json!(m),
            (None, Some(p)) => body["permission_mode"] = json!(p),
            _ => return Err("chat_set takes a model or a permission mode, one at a time".into()),
        }
        op(&surface_id, "set", body)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crew_core::deliver::testkit::fake_chat;

    #[test]
    fn the_page_gets_the_hello_the_replay_and_live_events_then_hears_the_relay_go() {
        let (relay, s) = fake_chat("app-chat");
        crew_core::deliver::to_chat(&s, &crew_core::deliver::Message::Text { text: "first".into(), sender: None }).unwrap();
        assert!(crew_core::deliver::testkit::chat_says(&s, "echo: first"));
        let c = Conn::open_after(&s, "app", None, false).unwrap();
        c.follow().unwrap();
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let got = seen.clone();
        let t = std::thread::spawn(move || pump(c, move |l| {
            got.lock().unwrap().push(serde_json::from_str(l).unwrap());
            true
        }));
        let wait = |f: &dyn Fn(&[Value]) -> bool| {
            let end = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::time::Instant::now() < end && !f(&seen.lock().unwrap()) {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            f(&seen.lock().unwrap())
        };
        let says = |want: &'static str| move |v: &[Value]| v.iter().any(|x| x["event"]["kind"] == "text" && x["event"]["text"] == want);
        assert!(wait(&says("echo: first")), "the replay");
        crew_core::deliver::to_chat(&s, &crew_core::deliver::Message::Text { text: "second".into(), sender: None }).unwrap();
        assert!(wait(&says("echo: second")), "a live event");
        assert_eq!(seen.lock().unwrap()[0]["op"], "hello", "the hello comes first");
        let seqs: Vec<u64> = seen.lock().unwrap().iter().filter_map(|v| v["event"]["seq"].as_u64()).collect();
        assert!(seqs.windows(2).all(|w| w[0] < w[1]), "in seq order, once each: {seqs:?}");
        relay.stop();
        assert!(t.join().unwrap(), "the relay closing ends the pump, for relay_gone");
    }

    #[test]
    fn an_attach_after_a_seq_gets_only_what_follows_it() {
        let (relay, s) = fake_chat("app-after");
        crew_core::deliver::to_chat(&s, &crew_core::deliver::Message::Text { text: "one".into(), sender: None }).unwrap();
        assert!(crew_core::deliver::testkit::chat_says(&s, "echo: one"));
        let next = Conn::open(&s, "t").unwrap().hello["next_seq"].as_u64().unwrap();
        let mut c = Conn::open_after(&s, "app", Some(next - 1), false).unwrap();
        crew_core::deliver::to_chat(&s, &crew_core::deliver::Message::Text { text: "two".into(), sender: None }).unwrap();
        let first = c.line().unwrap();
        assert!(first["event"]["seq"].as_u64().unwrap() >= next, "nothing the page had: {first}");
        relay.stop();
    }

    #[test]
    fn a_line_that_is_not_json_is_skipped_and_the_follow_goes_on() {
        // A stand-in relay: a hello, a bad line, an event, then it closes.
        let s = std::path::PathBuf::from(format!("/tmp/app-bad-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&s);
        let l = std::os::unix::net::UnixListener::bind(&s).unwrap();
        let srv = std::thread::spawn(move || {
            use std::io::{BufRead, Write};
            let (mut c, _) = l.accept().unwrap();
            let mut hi = String::new();
            std::io::BufReader::new(c.try_clone().unwrap()).read_line(&mut hi).unwrap();
            writeln!(c, r#"{{"op":"hello","protocol":{},"next_seq":2}}"#, crew_core::chat::relay::PROTOCOL).unwrap();
            writeln!(c, "not json at all").unwrap();
            writeln!(c, r#"{{"op":"event","event":{{"seq":1,"kind":"status"}}}}"#).unwrap();
        });
        let c = Conn::open_after(&s, "app", None, false).unwrap();
        let seen = Mutex::new(Vec::<String>::new());
        let gone = pump(c, |l| { seen.lock().unwrap().push(l.to_string()); true });
        srv.join().unwrap();
        let seen = seen.into_inner().unwrap();
        assert!(gone, "the close still ends it");
        assert_eq!(seen.len(), 2, "the hello and the event, the bad line skipped: {seen:?}");
        assert!(seen[1].contains("\"status\""));
        let _ = std::fs::remove_file(&s);
    }

    #[test]
    fn a_reset_ends_every_attachment_without_relay_gone() {
        let (relay, s) = fake_chat("app-reset");
        let c = Conn::open_after(&s, "app", None, false).unwrap();
        c.follow().unwrap();
        let detached = Arc::new(AtomicBool::new(false));
        attached().lock().unwrap().insert(9999, Attached { closer: c.closer().unwrap(), detached: detached.clone() });
        let t = std::thread::spawn(move || pump(c, |_| true));
        tauri::async_runtime::block_on(chat_reset());
        assert!(t.join().unwrap(), "the pump ends");
        assert!(detached.load(Ordering::SeqCst), "marked detached, so no relay_gone is sent");
        assert!(!attached().lock().unwrap().contains_key(&9999));
        relay.stop();
    }

    #[test]
    fn a_resume_finds_a_chat_pane_and_refuses_a_terminal_or_none() {
        let d = std::env::temp_dir().join(format!("chat-resume-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let chat = crew_core::status::Pane { view: Some("chat".into()), session: "S1".into(), ..crew_core::status::Pane::new("W", "CHAT1") };
        crew_core::status::write(&d, &chat);
        crew_core::status::write(&d, &crew_core::status::Pane::new("W", "TERM1"));
        assert_eq!(chat_pane(&d, "CHAT1").unwrap().session, "S1", "its session, for the resume line");
        assert_eq!(chat_pane(&d, "TERM1").unwrap_err(), "TERM1 is not a chat pane");
        assert_eq!(chat_pane(&d, "NONE1").unwrap_err(), "NONE1 is not a chat pane");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_pane_that_is_no_chat_is_refused_by_name() {
        assert_eq!(socket("NO-SUCH-PANE-X").unwrap_err(), "NO-SUCH-PANE-X is not a chat pane");
    }
}
