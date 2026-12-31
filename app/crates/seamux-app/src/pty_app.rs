//! The native terminal's commands: attach a page to a tmux session
//! through a PTY (seamux_app::pty), stream its bytes over a Channel, and take
//! keys, sizes and the detach back.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use seamux_app::phone::ipc;
use seamux_app::pty::{bell_seen, leave_scroll, scroll_state, send_line_key, target_for, toggle_shell, window_size, Fit, Pty, Target};
use tauri::ipc::{Channel, InvokeResponseBody};

/// A terminal: its PTY (locked for resizes and closing), its client's pid
/// outside that lock (a detach never waits), and the queue its writer thread
/// takes keys from, one after another, in the order they came.
struct Live {
    pty: Mutex<Pty>,
    pid: u32,
    target: Target,
    /// The pane it shows.
    surface: String,
    /// The phone's socket it is for (phone/ipc.rs); None for the Mac's page.
    phone: Option<u64>,
    /// The phone's hold on the window's size, while Fit to phone is on. It
    /// ends with the terminal, however that ends.
    fit: Mutex<Option<Fit>>,
    keys: Mutex<std::sync::mpsc::Sender<Vec<u8>>>,
}

fn ptys() -> &'static Mutex<HashMap<u32, Arc<Live>>> {
    static P: OnceLock<Mutex<HashMap<u32, Arc<Live>>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

static NEXT: AtomicU32 = AtomicU32::new(1);

fn get(id: u32) -> Result<Arc<Live>, String> {
    ptys().lock().unwrap().get(&id).cloned().ok_or_else(|| format!("no terminal {id}"))
}

/// Whether `surface_id` is a pane with a tmux session, so the page can draw
/// it natively.
#[tauri::command]
pub async fn pty_native(surface_id: String) -> Result<bool, String> {
    // No backend yet is no native pane, not an error.
    tauri::async_runtime::spawn_blocking(move || Ok(target_for(&surface_id).ok().flatten().is_some()))
        .await
        .map_err(|e| e.to_string())?
}

/// Attach to the session behind `surface_id` at cols x rows. Its bytes go to
/// `on_data`: with `frames` "whole" (the default) each of tmux's redraws
/// goes as one message (frames.rs), with "raw" each read as it came. When
/// the client ends, one last JSON message `{"exit": true}` says so. Returns
/// the terminal's id. A phone's never sizes the window: the Mac's copy keeps
/// its width.
#[tauri::command]
pub async fn pty_attach(surface_id: String, cols: u16, rows: u16, frames: Option<String>, on_data: Channel) -> Result<u32, String> {
    let whole = frames.as_deref() != Some("raw");
    tauri::async_runtime::spawn_blocking(move || {
        let t = target_for(&surface_id)?.ok_or("this pane is not a local-tmux session")?;
        let phone = ipc::attach(on_data.id());
        let pty = if phone.is_some() { Pty::attach_phone(&t)? } else { Pty::attach(&t, cols, rows, whole)? };
        let r = pty.reader()?;
        let mut w = pty.writer()?;
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let pid = pty.pid();
        // Keys are written by one thread, in order; a full PTY makes it wait,
        // not the app. It ends when the terminal goes (the queue closes).
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            use std::io::Write;
            while let Ok(b) = rx.recv() {
                if w.write_all(&b).is_err() {
                    break;
                }
            }
        });
        ptys().lock().unwrap().insert(id, Arc::new(Live { pty: Mutex::new(pty), pid, target: t, surface: surface_id, phone, fit: Mutex::default(), keys: Mutex::new(tx) }));
        // The phone left while this was attaching.
        if !ipc::open(on_data.id()) {
            end(take(|l| l.phone == phone));
        }
        std::thread::spawn(move || {
            // Stops early when the page went away.
            seamux_app::frames::pump(r, whole, |b| on_data.send(InvokeResponseBody::Raw(b)).is_ok());
            let _ = on_data.send(InvokeResponseBody::Json(r#"{"exit":true}"#.into()));
            ipc::ended(on_data.id());
            let gone = ptys().lock().unwrap().remove(&id);
            if let Some(l) = gone {
                let fit = l.fit.lock().unwrap().take();
                give_back(&l.target, fit);
            }
        });
        Ok(id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// When the host last pressed a key in each tmux session, by its name (plan
/// multiplayer-prompts): a guest's prompt waits a moment after one, so a
/// paste never lands in the middle of what the host is writing.
fn host_keys() -> &'static Mutex<HashMap<String, std::time::Instant>> {
    static K: OnceLock<Mutex<HashMap<String, std::time::Instant>>> = OnceLock::new();
    K.get_or_init(Default::default)
}

/// The host pressed a key in tmux session `session` just now.
fn stamp_host_key(session: &str) {
    host_keys().lock().unwrap_or_else(|p| p.into_inner()).insert(session.to_string(), std::time::Instant::now());
}

/// Whether the host pressed a key in tmux session `session` within `d`.
pub fn host_typed_within(session: &str, d: std::time::Duration) -> bool {
    host_keys().lock().unwrap_or_else(|p| p.into_inner()).get(session).is_some_and(|t| t.elapsed() < d)
}

/// Whether bytes the page wrote are the host typing, not the terminal
/// talking: a mouse report (SGR "ESC [<", X10 "ESC [M"), a focus report
/// ("ESC [I", "ESC [O"), or a reply to a query (a cursor position or
/// device attributes report: "ESC [" digits and ";" ending in R or c).
pub fn is_typing(b: &[u8]) -> bool {
    let Some(rest) = b.strip_prefix(b"\x1b[") else { return !b.is_empty() };
    if rest.starts_with(b"<") || rest.starts_with(b"M") || rest == b"I" || rest == b"O" {
        return false;
    }
    let body = rest.strip_prefix(b"?").unwrap_or(rest);
    let reply = matches!(body.last(), Some(b'R' | b'c')) && body[..body.len() - 1].iter().all(|c| c.is_ascii_digit() || *c == b';');
    !reply
}

/// Keys: text as xterm.js gives it, or raw bytes (mouse reports in X10 form).
/// A sync command (they run one after another, in the order they came) that
/// only queues them: the terminal's writer thread writes them, in order.
#[tauri::command]
pub fn pty_write(id: u32, data: Option<String>, raw: Option<Vec<u8>>) -> Result<(), String> {
    let live = get(id)?;
    let mut b = data.map(String::into_bytes).unwrap_or_default();
    b.extend(raw.unwrap_or_default());
    if is_typing(&b) {
        stamp_host_key(&live.target.session);
    }
    let sent = live.keys.lock().unwrap().send(b);
    sent.map_err(|_| "the terminal is closing".to_string())
}

/// Out of tmux's copy mode, before the first key after a wheel scroll: in
/// that mode tmux would take the keys instead of Claude.
#[tauri::command]
pub async fn pty_leave_scroll(id: u32) -> Result<(), String> {
    let live = get(id)?;
    tauri::async_runtime::spawn_blocking(move || leave_scroll(&live.target)).await.map_err(|e| e.to_string())?
}

/// A line-editing key (C-a, C-e, C-u) for the pane, past any tmux prefix.
#[tauri::command]
pub async fn pty_line_key(id: u32, key: String) -> Result<(), String> {
    let live = get(id)?;
    // The host editing their line: a guest's prompt waits, as for any key.
    stamp_host_key(&live.target.session);
    tauri::async_runtime::spawn_blocking(move || send_line_key(&live.target, &key)).await.map_err(|e| e.to_string())?
}

/// Show or hide the companion shell under Claude. Returns whether it shows.
#[tauri::command]
pub async fn pty_shell(id: u32) -> Result<bool, String> {
    let live = get(id)?;
    tauri::async_runtime::spawn_blocking(move || toggle_shell(&live.target)).await.map_err(|e| e.to_string())?
}

/// Run a one-line command in the companion shell, shown (a `!` command the
/// pane offers to run there).
#[tauri::command]
pub async fn pty_shell_run(id: u32, cmd: String) -> Result<(), String> {
    let live = get(id)?;
    tauri::async_runtime::spawn_blocking(move || seamux_app::pty::run_in_shell(&live.target, &cmd)).await.map_err(|e| e.to_string())?
}

/// The pane was looked at (attached on screen, or focused): its bell is heard.
#[tauri::command]
pub async fn pty_seen(id: u32) -> Result<(), String> {
    let live = get(id)?;
    let rang = tauri::async_runtime::spawn_blocking(move || bell_seen(&live.target)).await.map_err(|e| e.to_string())??;
    if rang {
        crate::hub_app::wake("signals");
    }
    Ok(())
}

/// How far tmux's copy mode has the pane scrolled back:
/// `{"scrolled": bool, "up": lines, "history": lines}`.
#[tauri::command]
pub async fn pty_scroll(id: u32) -> Result<serde_json::Value, String> {
    let live = get(id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (on, up, history) = scroll_state(&live.target).unwrap_or((false, 0, 0));
        serde_json::json!({ "scrolled": on, "up": up, "history": history })
    })
    .await
    .map_err(|e| e.to_string())
}

/// Of `paths` (path-like text in the pane), each as the existing absolute
/// path it names from the pane's folder, or null.
#[tauri::command]
pub async fn pty_paths(id: u32, paths: Vec<String>) -> Result<Vec<Option<String>>, String> {
    if paths.len() > 200 {
        return Err("too many paths".into());
    }
    let live = get(id)?;
    tauri::async_runtime::spawn_blocking(move || crate::pane_app::existing(&live.target, &paths)).await.map_err(|e| e.to_string())
}

/// The workspace the terminal's session belongs to, if the registry says.
#[tauri::command]
pub async fn pty_workspace(id: u32) -> Result<Option<String>, String> {
    let live = get(id)?;
    tauri::async_runtime::spawn_blocking(move || crate::pane_app::workspace(&live.target)).await.map_err(|e| e.to_string())
}

/// Take the terminals `which` picks off the list.
fn take(which: impl Fn(&Live) -> bool) -> Vec<Arc<Live>> {
    ptys().lock().unwrap().extract_if(|_, l| which(l)).map(|(_, l)| l).collect()
}

/// A phone lets go of a window's size. The phones' clients on that window go
/// back first: with the Mac's own window shut, tmux sizes it by them, and a
/// phone in a pocket does not ask for the size again.
fn give_back(t: &Target, fit: Option<Fit>) {
    let Some(fit) = fit else { return };
    let ((cols, rows), status) = (fit.was(), window_size(t).map_or(0, |s| s.2));
    let all: Vec<Arc<Live>> = ptys().lock().unwrap().values().filter(|l| l.phone.is_some() && l.target.socket == t.socket && l.target.session == t.session).cloned().collect();
    for l in all {
        let _ = l.pty.lock().unwrap().resize(cols, rows + status);
    }
    drop(fit);
}

/// End terminals already off the list.
fn end(all: Vec<Arc<Live>>) {
    for l in &all {
        // SAFETY: kill(2) on our own children's pids; each is reaped below.
        unsafe {
            libc::kill(l.pid as libc::pid_t, libc::SIGKILL);
        }
    }
    for l in all {
        l.pty.lock().unwrap().close();
        let fit = l.fit.lock().unwrap().take();
        give_back(&l.target, fit);
    }
}

/// Every terminal the Mac's page left behind: called when it starts, so a
/// reloaded window does not keep its old tmux clients (and their sizes). A
/// phone's stay.
#[tauri::command]
pub async fn pty_reset() {
    let all = take(|l| l.phone.is_none());
    let _ = tauri::async_runtime::spawn_blocking(move || end(all)).await;
}

/// A phone's socket closed: its terminals end.
pub fn end_phone(link: u64) {
    end(take(|l| l.phone == Some(link)));
}

/// The app is quitting: every window a phone set the width of has its own
/// back, which tmux would otherwise keep past the app.
pub fn quit() {
    for l in take(|l| l.phone.is_some()) {
        // SAFETY: kill(2) on our own child's pid; it goes with the app.
        unsafe {
            libc::kill(l.pid as libc::pid_t, libc::SIGKILL);
        }
        let fit = l.fit.lock().unwrap_or_else(|p| p.into_inner()).take();
        give_back(&l.target, fit);
    }
}

#[tauri::command]
pub async fn pty_resize(id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let live = get(id)?;
    tauri::async_runtime::spawn_blocking(move || live.pty.lock().unwrap().resize(cols, rows))
        .await
        .map_err(|e| e.to_string())?
}

/// The size of a phone's terminal, as columns and rows with tmux's status
/// line. With `cols` and `rows` the phone sets it (Fit to phone); without, the
/// window goes back to the Mac's and the phone's client follows that. Asked
/// again every moment, since the Mac may resize its own.
#[tauri::command]
pub async fn pty_fit(id: u32, cols: Option<u16>, rows: Option<u16>) -> Result<(u16, u16), String> {
    let live = get(id)?;
    if live.phone.is_none() {
        return Err("only a phone's terminal is fitted".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        {
            let mut fit = live.fit.lock().unwrap();
            match (cols.zip(rows), fit.as_mut()) {
                (Some((c, r)), had) => {
                    let r = r.saturating_sub(window_size(&live.target)?.2);
                    match had {
                        Some(f) => f.set(c, r)?,
                        None => *fit = Some(Fit::new(&live.target, c, r)?),
                    }
                }
                (None, Some(_)) => give_back(&live.target, fit.take()),
                (None, None) => {}
            }
        }
        let (cols, rows, status) = window_size(&live.target)?;
        live.pty.lock().unwrap().resize(cols, rows + status)?;
        Ok((cols, rows + status))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The rows above a terminal's screen, the newest `lines` of them, as text
/// with its colours. A full-screen Claude has none in tmux: its transcript's
/// rows are given. Reading them moves nobody's screen.
#[tauri::command]
pub async fn pty_history(id: u32, lines: u64) -> Result<String, String> {
    let live = get(id)?;
    let surface = live.surface.clone();
    let said: seamux_app::share::server::TranscriptOf = Arc::new(move || crate::share_app::transcript_of(&surface));
    tauri::async_runtime::spawn_blocking(move || seamux_app::share::server::history(&live.target, lines.min(5000), Some(&said)).0).await.map_err(|e| e.to_string())
}

/// Detach: the client ends, the session lives on in tmux. The map's lock is
/// let go before anything waits, and the client is signalled by pid, so a
/// write stuck under the PTY's lock fails instead of holding this up. (At
/// quit nothing is needed: the PTYs close with the process and each client
/// hangs up.)
#[tauri::command]
pub async fn pty_detach(id: u32) {
    let Some(live) = ptys().lock().unwrap().remove(&id) else { return };
    let _ = tauri::async_runtime::spawn_blocking(move || end(vec![live])).await;
}

/// Start Claude as a native session in a workspace (resuming `resume` when
/// given), on the app's backend: returns the new pane's id.
#[tauri::command]
pub async fn native_session(workspace_id: String, cwd: String, resume: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // On the harness the session's pane file names; plain Claude otherwise.
        let claude = crew_core::harness::resume_session(resume.as_deref(), Some(std::path::Path::new(&cwd)))?;
        seamux_app::backend::get()?.start_session(&workspace_id, &cwd, &claude)
    })
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod host_key_tests {
    use super::is_typing;

    #[test]
    fn keys_count_as_typing_and_the_terminals_own_reports_do_not() {
        for k in [&b"a"[..], b"\r", b"\x1b", b"\x1b[A", b"\x1b[3~", b"\x1b[1;5C", b"\x03"] {
            assert!(is_typing(k), "{k:?} is a key");
        }
        for r in [&b"\x1b[<0;10;5M"[..], b"\x1b[M !!", b"\x1b[I", b"\x1b[O", b"\x1b[12;40R", b"\x1b[?1;2c", b""] {
            assert!(!is_typing(r), "{r:?} is the terminal talking");
        }
    }
}
