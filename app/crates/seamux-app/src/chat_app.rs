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
use seamux_app::phone::ipc;
use serde_json::{json, Value};
use seamux_ipc::ipc::{Channel, InvokeResponseBody};

/// An attached page: the handle that ends its connection, and whether the
/// page asked for the end (then no relay_gone follows).
struct Attached {
    closer: UnixStream,
    detached: Arc<AtomicBool>,
    /// The phone's socket it is for (phone/ipc.rs); None for the Mac's page.
    phone: Option<u64>,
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

/// Lines that arrive together go to the page as one JSON array, up to about
/// this many bytes. A long chat's replay is tens of thousands of events, and
/// one IPC message each made a swap to it take seconds.
const BATCH_BYTES: usize = 1 << 20;
/// How long a batch waits for the next line before it goes: long enough to
/// ride over the gaps in a replay, short enough not to delay a live event.
const BATCH_WAIT: std::time::Duration = std::time::Duration::from_millis(8);

/// Follow `c` until its relay closes or `emit` says the page went away:
/// the hello first, then every line as the relay sent it (one that is not
/// JSON is skipped: the relay is still there). Lines that come together go
/// as one JSON array (a lone line goes as itself), without the stream-json
/// each event came from, which the page does not read. True when the relay
/// closed (the caller then tells the page it is gone).
pub fn pump(mut c: Conn, emit: impl Fn(&str) -> bool) -> bool {
    if !emit(&c.hello.to_string()) {
        return false;
    }
    let mut batch = String::new();
    let mut n = 0usize;
    let send = |batch: &mut String, n: &mut usize| -> bool {
        if *n == 0 {
            return true;
        }
        let ok = if *n == 1 {
            emit(&batch[1..])
        } else {
            batch.push(']');
            emit(batch)
        };
        batch.clear();
        *n = 0;
        ok
    };
    loop {
        match c.line() {
            Ok(mut v) => {
                lean(&mut v);
                batch.push(if n == 0 { '[' } else { ',' });
                batch.push_str(&v.to_string());
                n += 1;
                if (batch.len() >= BATCH_BYTES || !c.more_within(BATCH_WAIT)) && !send(&mut batch, &mut n) {
                    return false;
                }
            }
            Err(e) if e.starts_with(crew_core::deliver::BAD_LINE) => {
                if !c.more_within(BATCH_WAIT) && !send(&mut batch, &mut n) {
                    return false;
                }
            }
            Err(_) => return send(&mut batch, &mut n),
        }
    }
}

/// An event without its `raw` stream-json line: the page reads it only for
/// a refusal (its Show raw), and it is most of a replay's bytes.
fn lean(v: &mut Value) {
    if v.get("op").and_then(Value::as_str) != Some("event") {
        return;
    }
    if let Some(e) = v.get_mut("event").and_then(Value::as_object_mut) {
        if !matches!(e.get("kind").and_then(Value::as_str), Some("hook_outcome" | "permission_denied")) {
            e.remove("raw");
        }
    }
}

/// Start a chat pane in workspace `workspace_id` at `cwd`: claude -p behind
/// its relay, on the harness and profile given (the registry's default
/// otherwise), resuming `resume` when given. Answers the new pane's id.
#[seamux_ipc::command]
pub async fn chat_start(workspace_id: String, cwd: String, harness: Option<String>, profile: Option<String>,
                        model: Option<String>, resume: Option<String>) -> Result<String, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        if let Some(id) = resume.as_deref() {
            terminal_runs(id)?;
        }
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
#[seamux_ipc::command]
pub async fn chat_resume(surface_id: String, cwd: String) -> Result<(), String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let pane = chat_pane(&crew_core::status::pane_dir(), &surface_id)?;
        if Conn::open(&socket(&surface_id)?, "app").is_ok() {
            return Err("the chat is still running".into());
        }
        let t = seamux_app::backend::get()?.target(&surface_id)?.ok_or("the chat's tmux session is gone")?;
        let dir = (!cwd.is_empty()).then(|| Path::new(&cwd));
        let prog = crew_core::harness::program_of(Some(&pane), dir).unwrap_or_else(|| "claude".into());
        if crew_core::backend::tmux::program_on(&t, &prog).unwrap_or(false) {
            return Err(format!("{prog} still runs in that pane"));
        }
        let session = Some(pane.session.as_str()).filter(|s| !s.is_empty());
        let line = crew_core::harness::resume_for(Some(&pane), session, dir)?;
        type_at_shell(&surface_id, &line)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Why `session` can't come back as a chat: a chat pane runs it now (by its
/// pane file), or a terminal pane does (its pane file, and claude on that
/// pane's terminal; "could not tell" counts as running). One session runs
/// in one place.
fn terminal_runs(session: &str) -> Result<(), String> {
    let be = seamux_app::backend::get()?;
    for p in crew_core::status::all(&crew_core::status::pane_dir()) {
        if p.session != session.trim() {
            continue;
        }
        // One session, one place: a chat that runs it already is where it is.
        if p.is_chat() {
            return Err("a chat runs that session now: it is open in its own pane".into());
        }
        let prog = crew_core::harness::program_of(Some(&p), None).unwrap_or_else(|| "claude".into());
        let runs = match be.target(&p.surface) {
            Ok(Some(t)) => crew_core::backend::tmux::program_on(&t, &prog) != Some(false),
            Ok(None) => false,
            // Could not tell: counts as running.
            Err(_) => true,
        };
        if runs {
            return Err("a terminal runs that session now: reopen that terminal as a chat instead".into());
        }
    }
    Ok(())
}

/// What a refusal the page can override starts with: the page asks the
/// person, and calls again with `force`.
pub const CONFIRM: &str = "confirm: ";

/// Why a hand-over from chat pane's relay (its hello) needs the person's ok:
/// a card still waits (it is withdrawn), or a turn runs (it stops).
fn handover_warning(hello: &Value) -> Option<String> {
    let cards = hello["pending"].as_array().map_or(0, Vec::len);
    if cards > 0 {
        let n = if cards == 1 { "A card waits".to_string() } else { format!("{cards} cards wait") };
        return Some(format!("{CONFIRM}{n} for an answer: the terminal asks again, and the card is withdrawn here."));
    }
    if hello["running"].as_bool() == Some(true) {
        return Some(format!("{CONFIRM}Claude is mid-turn: the turn stops, and the terminal picks up the session where it stopped."));
    }
    None
}

/// Why a terminal pane can't become a chat now, if it can't: what it runs,
/// read from its file and its screen (the last lines, read now). A chat can
/// only take over at the agent's idle prompt.
fn reopen_refusal(pane: &crew_core::status::Pane, screen: &str) -> Option<String> {
    if pane.is_chat() {
        return Some("this pane is already a chat".into());
    }
    let agent = pane.agent.as_deref().unwrap_or("claude");
    if !matches!(agent, "claude" | "agy") {
        return Some("only a Claude or agy pane can become a chat".into());
    }
    let who = if agent == "agy" { "agy" } else { "Claude" };
    if pane.session.trim().is_empty() {
        return Some(format!("this pane has no {who} session to bring back yet"));
    }
    if !pane.background.is_empty() {
        return Some("background tasks still run here: reopen as chat once they finish".into());
    }
    let asks = pane.question.is_some()
        || pane.state == "needs_input"
        || (agent == "claude" && crew_core::status::screen_asks(screen));
    if asks {
        return Some(format!("{who} is asking something in the terminal: answer it there first"));
    }
    let busy = pane.state == "working" || (agent == "claude" && crew_core::status::screen_busy(screen));
    if busy {
        return Some(format!("{who} is mid-turn: reopen as chat once it is idle"));
    }
    None
}

/// The chat's own tmux pane: the relay's, never its companion shell (which
/// is the active pane while the chat's command mode shows it).
fn relay_pane(t: &crew_core::backend::Target) -> String {
    seamux_app::pty::main_pane(t).unwrap_or_else(|| crew_core::backend::tmux::pane_of(t))
}

/// Type `line` into pane `surface`'s shell (what the relay or claude left),
/// with the line it held cleared first.
fn type_line(surface: &str, line: &str) -> Result<(), String> {
    use crew_core::backend::tmux;
    let t = seamux_app::backend::get()?.target(surface)?.ok_or("that pane's tmux session is gone")?;
    let pane = relay_pane(&t);
    let _ = tmux::tmux(&t.socket, &["send-keys", "-t", &pane, "C-u"]);
    crew_core::tmuxutil::tmux_ok(&t.socket, &["send-keys", "-t", &pane, "-l", "--", &format!("{line}\r")])
}

/// Type a launch `line` only at a shell prompt: wait up to 3 seconds for
/// the pane's foreground program to be a shell, and refuse otherwise (an
/// editor or a long command would take the keys).
fn type_at_shell(surface: &str, line: &str) -> Result<(), String> {
    let t = seamux_app::backend::get()?.target(surface)?.ok_or("that pane's tmux session is gone")?;
    let pane = relay_pane(&t);
    let cmd = || crew_core::tmuxutil::tmux_out(&t.socket, &["display-message", "-p", "-t", &pane, "#{pane_current_command}"]).unwrap_or_default();
    if !wait_for(3, || seamux_app::pty::is_shell(&cmd())) {
        return Err(format!("the pane runs {}, not a shell: leave it, then try again", cmd().trim()));
    }
    type_line(surface, line)
}

/// Wait up to `secs` for `gone`.
fn wait_for(secs: u64, gone: impl Fn() -> bool) -> bool {
    let end = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    while std::time::Instant::now() < end {
        if gone() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    gone()
}

/// Whether `prog` does not run on pane `t`'s terminal: only a clear no. A ps
/// or tmux that did not answer is "could not tell", never "none".
fn no_agent(t: Option<&crew_core::backend::Target>, prog: &str) -> bool {
    t.is_none_or(|t| crew_core::backend::tmux::program_on(t, prog) == Some(false))
}

/// Ask chat pane `surface`'s relay to quit, and wait for it and its agent
/// (`prog`) to go. `hello` is its hello, None when it did not answer: then
/// nothing is asked, and the pane goes on only when `prog` does not run there
/// (a relay that died leaves at most its socket file, which goes).
fn quit_relay(surface: &str, prog: &str, hello: Option<&Value>) -> Result<(), String> {
    use crew_core::backend::tmux;
    let sock = socket(surface)?;
    let t = seamux_app::backend::get()?.target(surface)?;
    if hello.is_none() {
        if !no_agent(t.as_ref(), prog) {
            return Err(format!("the chat's relay does not answer, and {prog} may still run in its pane: try again, or close the pane"));
        }
        let _ = std::fs::remove_file(&sock);
        return Ok(());
    }
    match Conn::open(&sock, "app").and_then(|mut c| c.call("quit", json!({"op": "quit"}))) {
        Ok(_) => {}
        // A relay older than the quit op: Ctrl-C on its terminal stops it
        // (it stops its child on an interrupt, as on a hangup).
        Err(e) if e.starts_with("unknown op") => {
            let t = t.as_ref().ok_or(e)?;
            let _ = tmux::tmux(&t.socket, &["send-keys", "-t", &relay_pane(t), "C-c"]);
        }
        // The ok can lose the race with the child's exit closing the socket:
        // the wait below says whether it stopped.
        Err(_) => {}
    }
    if wait_for(10, || !sock.exists() && no_agent(t.as_ref(), prog)) {
        Ok(())
    } else {
        Err("the chat did not stop within 10 seconds: try again, or close the pane".into())
    }
}

/// The session a chat runs: its relay's word, else its pane file's.
fn session_of(pane: &crew_core::status::Pane, hello: Option<&Value>) -> Option<String> {
    hello.and_then(|h| h["session_id"].as_str()).filter(|s| !s.is_empty()).map(str::to_string)
        .or_else(|| Some(pane.session.clone()).filter(|s| !s.is_empty()))
}

/// Open chat pane `surface_id` as a terminal, in the same pane: its relay
/// stops, and the session resumes in claude's own terminal there. A card
/// that waits or a turn that runs is refused with CONFIRM first, unless
/// `force`. `command`, a slash command only a terminal runs (/fast), is
/// typed as the terminal's first prompt.
#[seamux_ipc::command]
pub async fn chat_to_terminal(surface_id: String, cwd: String, force: bool, command: Option<String>) -> Result<(), String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let pane = chat_pane(&crew_core::status::pane_dir(), &surface_id)?;
        let hello = Conn::open(&socket(&surface_id)?, "app").ok().map(|c| c.hello);
        if !force {
            if let Some(w) = hello.as_ref().and_then(handover_warning) {
                return Err(w);
            }
        }
        let session = session_of(&pane, hello.as_ref());
        // The line first: a refusal leaves the chat running.
        let dir = (!cwd.is_empty()).then(|| Path::new(&cwd));
        let line = crew_core::harness::resume_as(Some(&pane), session.as_deref(), dir, false)?;
        let line = match command.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) => with_first_command(&line, c)?,
            None => line,
        };
        let prog = crew_core::harness::program_of(Some(&pane), dir).unwrap_or_else(|| "claude".into());
        quit_relay(&surface_id, &prog, hello.as_ref())?;
        type_at_shell(&surface_id, &line)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A terminal resume `line` that runs slash command `command` first: the
/// command as claude's first prompt, which claude runs as a command. Only a
/// one-line slash command, on a line that ends with claude's own command.
fn with_first_command(line: &str, command: &str) -> Result<String, String> {
    if !command.starts_with('/') || command.contains(['\n', '\r']) {
        return Err(format!("not a slash command: {command:?}"));
    }
    if line.contains(" -- ") {
        return Err("that terminal line already has a first prompt".into());
    }
    Ok(format!("{line} -- {}", crew_core::tmuxutil::sh_quote(command)))
}

/// Reopen terminal pane `surface_id` as a chat, in the same pane: at
/// Claude's idle prompt only, /exit, then the chat resumes its session.
#[seamux_ipc::command]
pub async fn chat_from_terminal(surface_id: String, cwd: String) -> Result<(), String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        use crew_core::backend::tmux;
        let pane = crew_core::status::read(&crew_core::status::pane_dir(), &surface_id).ok_or("this pane has no Claude session to bring back yet")?;
        let t = seamux_app::backend::get()?.target(&surface_id)?.ok_or("that pane's tmux session is gone")?;
        let screen = || crew_core::tmuxutil::tmux_out(&t.socket, &["capture-pane", "-p", "-t", &tmux::pane_of(&t)]).unwrap_or_default();
        if let Some(e) = reopen_refusal(&pane, &screen()) {
            return Err(e);
        }
        // The line first: a refusal (a sandbox, a profile gone) leaves
        // Claude running in the terminal.
        let dir = (!cwd.is_empty()).then(|| Path::new(&cwd));
        let line = crew_core::harness::resume_as(Some(&pane), Some(&pane.session), dir, true)?;
        let prog = crew_core::harness::program_of(Some(&pane), dir).unwrap_or_else(|| "claude".into());
        match tmux::program_on(&t, &prog) {
            None => return Err(format!("could not tell whether {prog} runs in that pane: try again")),
            Some(true) => {
                // A fresh look right before /exit: it must reach the idle
                // prompt, not a question that came up since.
                let pane = crew_core::status::read(&crew_core::status::pane_dir(), &surface_id).unwrap_or(pane);
                if let Some(e) = reopen_refusal(&pane, &screen()) {
                    return Err(e);
                }
                type_line(&surface_id, "/exit")?;
                if !wait_for(15, || tmux::program_on(&t, &prog) == Some(false)) {
                    return Err(format!("{prog} did not exit within 15 seconds: it stays in the terminal"));
                }
            }
            Some(false) => {}
        }
        type_at_shell(&surface_id, &line)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Restart chat pane `surface_id`'s relay, as the app's version, on the
/// same session: for a relay on an older protocol. Only while Claude is
/// idle and no card waits.
#[seamux_ipc::command]
pub async fn chat_restart(surface_id: String, cwd: String) -> Result<(), String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let pane = chat_pane(&crew_core::status::pane_dir(), &surface_id)?;
        let hello = Conn::open(&socket(&surface_id)?, "app")?.hello;
        if handover_warning(&hello).is_some() {
            return Err("restart once Claude is idle and no card waits".into());
        }
        let session = session_of(&pane, Some(&hello));
        let dir = (!cwd.is_empty()).then(|| Path::new(&cwd));
        let line = crew_core::harness::resume_as(Some(&pane), session.as_deref(), dir, true)?;
        let prog = crew_core::harness::program_of(Some(&pane), dir).unwrap_or_else(|| "claude".into());
        quit_relay(&surface_id, &prog, Some(&hello))?;
        type_at_shell(&surface_id, &line)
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
#[seamux_ipc::command]
pub async fn chat_attach(surface_id: String, after: Option<u64>, on_event: Channel) -> Result<u32, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let c = Conn::open_after(&socket(&surface_id)?, "app", after, false)?;
        c.follow()?;
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let detached = Arc::new(AtomicBool::new(false));
        let phone = ipc::attach(on_event.id());
        attached().lock().unwrap().insert(id, Attached { closer: c.closer()?, detached: detached.clone(), phone });
        // The phone left while this was attaching.
        if !ipc::open(on_event.id()) {
            end(|a| a.phone.is_some() && a.phone == phone);
        }
        std::thread::spawn(move || {
            let send = |s: &str| on_event.send(InvokeResponseBody::Json(s.to_string())).is_ok();
            if pump(c, send) && !detached.load(Ordering::SeqCst) {
                let _ = on_event.send(InvokeResponseBody::Json(GONE.into()));
            }
            ipc::ended(on_event.id());
            attached().lock().unwrap().remove(&id);
        });
        Ok(id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// End attachment `id`: its connection closes, and nothing more is sent.
#[seamux_ipc::command]
pub async fn chat_detach(id: u32) {
    if let Some(a) = attached().lock().unwrap().remove(&id) {
        a.detached.store(true, Ordering::SeqCst);
        let _ = a.closer.shutdown(Shutdown::Both);
    }
}

/// End every attachment of the Mac's page: it calls this as it loads, so one
/// a reload left behind (its page gone without a chat_detach) does not wait
/// for the chat's next event to notice. A phone's stay.
#[seamux_ipc::command]
pub async fn chat_reset() {
    end(|a| a.phone.is_none());
}

/// How many attachments are phones'.
#[cfg(all(test, feature = "bridge"))]
pub fn attached_to_phones() -> usize {
    attached().lock().unwrap().values().filter(|a| a.phone.is_some()).count()
}

/// A phone's socket closed: its attachments end.
pub fn end_phone(link: u64) {
    end(|a| a.phone == Some(link));
}

/// End the attachments `which` picks.
fn end(which: impl Fn(&Attached) -> bool) {
    let all: Vec<Attached> = attached().lock().unwrap().extract_if(|_, a| which(a)).map(|(_, a)| a).collect();
    for a in all {
        a.detached.store(true, Ordering::SeqCst);
        let _ = a.closer.shutdown(Shutdown::Both);
    }
}

/// One op on chat pane `surface`'s relay: its result.
fn op(surface: &str, name: &str, body: Value) -> Result<Value, String> {
    Conn::open(&socket(surface)?, "app")?.call(name, body)
}

/// `op`, for the app's other chat modules (chat_shell_app).
pub(crate) fn relay_op(surface: &str, name: &str, body: Value) -> Result<Value, String> {
    op(surface, name, body)
}

/// Run `f` off the async runtime.
async fn blocking(f: impl FnOnce() -> Result<Value, String> + Send + 'static) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// When a session's prompt cache goes cold (crew's cache facts and the transcript), for the
/// Compact button: {"asked", "stale"} in ms since the epoch, or null.
#[seamux_ipc::command]
pub async fn chat_cache(session: String) -> Result<Value, String> {
    blocking(move || {
        let transcript = crew_core::bgshells::transcript_of(&crew_core::py::home(), &session);
        let at = crew_core::cachefacts::stale_ms(&session, transcript.as_deref());
        Ok(at.map_or(Value::Null, |(asked, stale)| json!({"asked": asked, "stale": stale})))
    })
    .await
}

/// A user message, with who sent it. Answers `{}` when it went, or
/// `{"queued": id}` when it waits for the running turn. `images` (chat turns):
/// [{media_type, data (base64), name}], which the relay checks.
#[seamux_ipc::command]
pub async fn chat_send(surface_id: String, text: String, sender: Option<Value>, images: Option<Value>) -> Result<Value, String> {
    blocking(move || {
        let mut body = json!({"op": "send", "text": text});
        if let Some(s) = sender {
            body["sender"] = s;
        }
        if let Some(i) = images.filter(|i| i.as_array().is_some_and(|a| !a.is_empty())) {
            body["images"] = i;
        }
        op(&surface_id, "send", body)
    })
    .await
}

/// chat turns: a message into the running turn, which claude takes at its next
/// step (a steer). Refused when no turn runs.
#[seamux_ipc::command]
pub async fn chat_steer(surface_id: String, text: String, sender: Option<Value>, images: Option<Value>) -> Result<Value, String> {
    blocking(move || {
        let mut body = json!({"op": "steer", "text": text});
        if let Some(s) = sender {
            body["sender"] = s;
        }
        if let Some(i) = images.filter(|i| i.as_array().is_some_and(|a| !a.is_empty())) {
            body["images"] = i;
        }
        op(&surface_id, "steer", body)
    })
    .await
}

/// Answer a waiting permission or question card. The first answer wins: a
/// second is an error ("already answered").
#[seamux_ipc::command]
pub async fn chat_answer(surface_id: String, request_id: String, response: Value, by: Option<String>) -> Result<Value, String> {
    blocking(move || op(&surface_id, "answer", json!({"op": "answer", "request_id": request_id, "response": response, "by": by}))).await
}

/// Take queued message `id` out of the queue.
#[seamux_ipc::command]
pub async fn chat_cancel(surface_id: String, id: String) -> Result<Value, String> {
    blocking(move || op(&surface_id, "cancel", json!({"op": "cancel", "id": id}))).await
}

/// Send queued message `id` now. The relay refuses while a turn runs
/// (the message goes when it ends); a held one goes at once when idle.
#[seamux_ipc::command]
pub async fn chat_send_now(surface_id: String, id: String) -> Result<Value, String> {
    blocking(move || op(&surface_id, "send_now", json!({"op": "send_now", "id": id}))).await
}

/// Stop the running turn (claude's interrupt). The queue is held.
#[seamux_ipc::command]
pub async fn chat_interrupt(surface_id: String) -> Result<Value, String> {
    blocking(move || op(&surface_id, "interrupt", json!({"op": "interrupt"}))).await
}

/// A press or typing in the band above the prompt that a mod drew
/// (crew-core chat::band): `action` is press or input; `plugin` and
/// `handle` name the element as the tree did.
#[seamux_ipc::command]
#[allow(clippy::too_many_arguments)]
pub async fn chat_band(surface_id: String, action: String, plugin: String, handle: i64, key: Option<String>, href: Option<String>, kind: Option<String>, value: Option<String>) -> Result<Value, String> {
    blocking(move || {
        let mut body = json!({"op": "band", "action": action, "plugin": plugin, "handle": handle});
        for (k, v) in [("key", key), ("href", href), ("kind", kind), ("value", value)] {
            if let Some(v) = v {
                body[k] = json!(v);
            }
        }
        op(&surface_id, "band", body)
    })
    .await
}

/// Change the model, the permission mode or (chat turns) the effort, for the
/// turns that follow.
#[seamux_ipc::command]
pub async fn chat_set(surface_id: String, model: Option<String>, permission_mode: Option<String>, effort: Option<String>) -> Result<Value, String> {
    blocking(move || {
        let mut body = json!({"op": "set"});
        match (model, permission_mode, effort) {
            (Some(m), None, None) => body["model"] = json!(m),
            (None, Some(p), None) => body["permission_mode"] = json!(p),
            (None, None, Some(e)) => body["effort"] = json!(e),
            _ => return Err("chat_set takes a model, a permission mode or an effort, one at a time".into()),
        }
        op(&surface_id, "set", body)
    })
    .await
}

/// Remote Control on or off for chat pane `surface_id`, named as a
/// terminal's would be (repo/branch of `cwd`). A relay from before the
/// remote op is asked to restart first.
#[seamux_ipc::command]
pub async fn chat_remote(surface_id: String, cwd: String, enabled: bool) -> Result<Value, String> {
    blocking(move || {
        let mut body = json!({"op": "remote", "enabled": enabled});
        if enabled {
            if let Ok((top, repo, branch)) = crew_core::workspace_open::worktree_facts(Path::new(&cwd)) {
                let leaf = if branch.is_empty() { crew_core::worktree::name_of(&top) } else { branch };
                body["name"] = json!(format!("{}/{leaf}", crew_core::worktree::name_of(&repo)));
            }
        }
        op(&surface_id, "remote", body).map_err(|e| {
            if e.starts_with("unknown op") { "this chat's relay is older than Remote Control: restart the chat first".into() } else { e }
        })
    })
    .await
}

/// /color in a chat: the workspace at `cwd` wears palette color `name`
/// (crew-color set), on the Dock, the board and VS Code. Answers
/// {"hex","name"}.
#[seamux_ipc::command]
pub async fn chat_color(cwd: String, name: String) -> Result<Value, String> {
    blocking(move || {
        let out = std::process::Command::new(crate::pane_app::seamux_cli())
            .args(["crew-color", "set", name.trim(), &cwd])
            .output()
            .map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            let why = err.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("crew-color refused");
            return Err(why.trim_start_matches(|c: char| !c.is_alphanumeric()).to_string());
        }
        let (hex, n) = text.split_once('\t').unwrap_or((text.as_str(), ""));
        Ok(json!({"hex": hex, "name": n}))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_terminal_command_rides_the_resume_line_as_its_first_prompt() {
        let line = "seamux models mark --agent claude; claude --resume abc";
        assert_eq!(with_first_command(line, "/fast").unwrap(), "seamux models mark --agent claude; claude --resume abc -- /fast");
        assert_eq!(with_first_command(line, "/fast on; rm x").unwrap(), "seamux models mark --agent claude; claude --resume abc -- '/fast on; rm x'");
        assert!(with_first_command(line, "fast").is_err());
        assert!(with_first_command(line, "/fast\nrm -rf x").is_err());
        assert!(with_first_command("claude -- hi", "/fast").is_err());
    }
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
            match serde_json::from_str(l).unwrap() {
                Value::Array(a) => got.lock().unwrap().extend(a),
                v => got.lock().unwrap().push(v),
            }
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
    fn lines_that_come_together_go_as_one_array_without_their_raw() {
        // A stand-in relay: a hello, then a burst of events written at once.
        let s = std::path::PathBuf::from(format!("/tmp/app-batch-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&s);
        let l = std::os::unix::net::UnixListener::bind(&s).unwrap();
        let srv = std::thread::spawn(move || {
            use std::io::{BufRead, Write};
            let (mut c, _) = l.accept().unwrap();
            let mut hi = String::new();
            std::io::BufReader::new(c.try_clone().unwrap()).read_line(&mut hi).unwrap();
            let mut out = format!("{{\"op\":\"hello\",\"protocol\":{},\"next_seq\":3}}\n", crew_core::chat::relay::PROTOCOL);
            out += "{\"op\":\"event\",\"event\":{\"seq\":0,\"kind\":\"text\",\"text\":\"a\",\"raw\":\"{}\"}}\n";
            out += "{\"op\":\"event\",\"event\":{\"seq\":1,\"kind\":\"hook_outcome\",\"raw\":\"kept\"}}\n";
            out += "{\"op\":\"event\",\"event\":{\"seq\":2,\"kind\":\"text\",\"text\":\"b\"}}\n";
            c.write_all(out.as_bytes()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(200));
            writeln!(c, r#"{{"op":"event","event":{{"seq":3,"kind":"text","text":"live"}}}}"#).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(100));
        });
        let c = Conn::open_after(&s, "app", None, false).unwrap();
        c.follow().unwrap();
        let seen = Mutex::new(Vec::<Value>::new());
        assert!(pump(c, |l| { seen.lock().unwrap().push(serde_json::from_str(l).unwrap()); true }));
        srv.join().unwrap();
        let seen = seen.into_inner().unwrap();
        assert_eq!(seen.len(), 3, "the hello, the burst as one array, the live line alone: {seen:?}");
        assert_eq!(seen[0]["op"], "hello");
        let burst = seen[1].as_array().expect("the burst is an array");
        assert_eq!(burst.len(), 3);
        assert!(burst[0]["event"].get("raw").is_none(), "raw is dropped: {}", burst[0]);
        assert_eq!(burst[1]["event"]["raw"], "kept", "a hook's outcome keeps it for its Show raw");
        assert_eq!(seen[2]["event"]["text"], "live", "a live line goes as itself");
        let _ = std::fs::remove_file(&s);
    }

    #[test]
    fn a_reset_ends_every_attachment_without_relay_gone() {
        let (relay, s) = fake_chat("app-reset");
        let c = Conn::open_after(&s, "app", None, false).unwrap();
        c.follow().unwrap();
        let detached = Arc::new(AtomicBool::new(false));
        attached().lock().unwrap().insert(9999, Attached { closer: c.closer().unwrap(), detached: detached.clone(), phone: None });
        let t = std::thread::spawn(move || pump(c, |_| true));
        seamux_ipc::async_runtime::block_on(chat_reset());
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
    fn a_hand_over_asks_first_over_a_waiting_card_or_a_running_turn() {
        assert_eq!(handover_warning(&json!({"pending": [], "running": false})), None);
        let card = handover_warning(&json!({"pending": [{"seq": 4}], "running": true})).unwrap();
        assert!(card.starts_with(CONFIRM) && card.contains("A card waits"), "{card}");
        assert!(handover_warning(&json!({"pending": [{}, {}]})).unwrap().contains("2 cards wait"));
        assert!(handover_warning(&json!({"pending": [], "running": true})).unwrap().contains("mid-turn"));
    }

    #[test]
    fn a_terminal_becomes_a_chat_only_at_claudes_idle_prompt() {
        use crew_core::status::Pane;
        let idle = Pane { session: "S1".into(), state: "idle".into(), ..Pane::new("W", "T1") };
        assert_eq!(reopen_refusal(&idle, "❯ \n"), None);
        let busy = "✽ Bloviating… (34s · ↓ 1.9k tokens)";
        assert!(reopen_refusal(&idle, busy).unwrap().contains("mid-turn"), "the screen says a turn runs");
        assert!(reopen_refusal(&Pane { state: "working".into(), ..idle.clone() }, "").unwrap().contains("mid-turn"));
        assert!(reopen_refusal(&idle, "Do you want to proceed?").unwrap().contains("asking"));
        assert!(reopen_refusal(&Pane { question: Some(json!({})), ..idle.clone() }, "").unwrap().contains("asking"));
        let bg = Pane { background: vec![crew_core::status::Background { id: "b1".into(), ..Default::default() }], ..idle.clone() };
        assert!(reopen_refusal(&bg, "").unwrap().contains("background"));
        assert!(reopen_refusal(&Pane { session: "".into(), ..idle.clone() }, "").unwrap().contains("no Claude session"));
        assert!(reopen_refusal(&Pane { agent: Some("agy".into()), ..idle.clone() }, "").is_none(), "idle agy pane can become a chat");
        assert!(reopen_refusal(&Pane { agent: Some("agy".into()), state: "needs_input".into(), ..idle.clone() }, "").unwrap().contains("asking"));
        assert!(reopen_refusal(&Pane { agent: Some("opencode".into()), ..idle.clone() }, "").unwrap().contains("only a Claude or agy"));
        assert!(reopen_refusal(&Pane { view: Some("chat".into()), ..idle }, "").unwrap().contains("already a chat"));
    }

    #[test]
    fn the_session_comes_from_the_relay_then_the_pane_file() {
        use crew_core::status::Pane;
        let p = Pane { session: "FILE".into(), ..Pane::new("W", "C") };
        assert_eq!(session_of(&p, Some(&json!({"session_id": "RELAY"}))).as_deref(), Some("RELAY"));
        assert_eq!(session_of(&p, Some(&json!({"session_id": ""}))).as_deref(), Some("FILE"));
        assert_eq!(session_of(&p, None).as_deref(), Some("FILE"));
        assert_eq!(session_of(&Pane::new("W", "C"), None), None);
    }

    #[test]
    fn a_pane_that_is_no_chat_is_refused_by_name() {
        assert_eq!(socket("NO-SUCH-PANE-X").unwrap_err(), "NO-SUCH-PANE-X is not a chat pane");
    }
}
