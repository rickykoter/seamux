//! A chat pane's command mode, for the page (seamux_app::chat_shell runs
//! the commands): run one in the pane's companion shell and stream what it
//! writes, follow one already running, stop it, show or hide the shell, and
//! say which words are programs on the person's PATH (a suggestion of
//! Claude's that starts with one can be run).
//!
//! Each run is told to the chat's relay when it starts and when it ends
//! (op "shell"), so its card keeps its place in the feed and a page that
//! comes back finds it. The end is told from here, not the page, so a page
//! closed mid-run still gets its card finished. A relay from before the op
//! refuses it: the page then keeps the card itself (`local`).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use seamux_app::chat_shell::{self, Said, Tail};
use serde_json::{json, Value};
use seamux_app::phone::ipc;
use seamux_ipc::ipc::{Channel, InvokeResponseBody};

/// A run still going: its output so far (for a page that follows it late)
/// and the pages following it.
struct Live {
    surface: String,
    out: String,
    subs: Vec<Sub>,
}

/// A page following a run.
struct Sub {
    page: Channel,
    held: Held,
}

impl Sub {
    fn new(page: Channel) -> Sub {
        Sub { page, held: Held::default() }
    }

    /// Send `v`, or without one only what was held. False when the page is gone.
    fn tell(&mut self, v: Option<&Value>) -> bool {
        let lines = self.held.next(v, ipc::behind(self.page.id()));
        lines.into_iter().all(|l| self.page.send(InvokeResponseBody::Json(l.to_string())).is_ok())
    }
}

/// Output kept back while a phone's connection is behind: the newest LIVE_MAX
/// of it. So a run that prints without end neither overruns the phone nor
/// waits for it, and the Mac's copy goes on at its own speed.
#[derive(Default)]
struct Held(String);

impl Held {
    /// What to send now that `v` was said (None: nothing new).
    fn next(&mut self, v: Option<&Value>, behind: bool) -> Vec<Value> {
        let more = v.and_then(|v| v["s"].as_str());
        if behind && (more.is_some() || v.is_none()) {
            add(&mut self.0, more.unwrap_or_default());
            return vec![];
        }
        let held = (!self.0.is_empty()).then(|| json!({"t": "out", "s": std::mem::take(&mut self.0)}));
        held.into_iter().chain(v.cloned()).collect()
    }
}

/// Add `s` to `out`, which keeps its newest LIVE_MAX bytes.
fn add(out: &mut String, s: &str) {
    out.push_str(s);
    if out.len() > LIVE_MAX {
        let mut k = out.len() - LIVE_MAX;
        while !out.is_char_boundary(k) {
            k += 1;
        }
        out.drain(..k);
    }
}

fn live() -> &'static Mutex<HashMap<String, Live>> {
    static L: OnceLock<Mutex<HashMap<String, Live>>> = OnceLock::new();
    L.get_or_init(Default::default)
}

static NEXT: AtomicU64 = AtomicU64::new(1);

/// What a page following a run holds at most of its output so far.
const LIVE_MAX: usize = 256 * 1024;

fn target(surface: &str) -> Result<seamux_app::pty::Target, String> {
    seamux_app::pty::target_for(surface)?.ok_or_else(|| format!("{surface} has no tmux session"))
}

/// Send each phone following run `id` what was kept back, once it caught up:
/// a run may print a lot, and then wait for an answer.
fn flush(id: &str) {
    if let Some(r) = live().lock().unwrap_or_else(|e| e.into_inner()).get_mut(id) {
        r.subs.retain_mut(|s| s.tell(None));
    }
}

/// Tell every page following run `id`; drop the ones gone.
fn tell(id: &str, v: &Value) {
    let mut l = live().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(r) = l.get_mut(id) {
        if let Some(s) = v.get("s").and_then(Value::as_str) {
            add(&mut r.out, s);
        }
        r.subs.retain_mut(|s| s.tell(Some(v)));
    }
}

/// The relay's op for a run; false when the relay does not know it.
fn mark(surface: &str, body: Value) -> Result<bool, String> {
    match crate::chat_app::relay_op(surface, "shell", body) {
        Ok(_) => Ok(true),
        Err(e) if e.contains("unknown op") => Ok(false),
        Err(e) => Err(e),
    }
}

/// Run `cmd` in chat pane `surface_id`'s companion shell. Answers
/// `{id, local}` once it is typed (`local`: the relay does not keep shell
/// entries, so the page does); then `on_out` hears `{t:"out",s}` as it
/// writes, `{t:"full"}` if it takes the whole screen, and `{t:"end", code,
/// lost, ms}`.
#[seamux_ipc::command]
pub async fn chat_shell_run(surface_id: String, cwd: String, cmd: String, on_out: Channel) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let t = target(&surface_id)?;
        let at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let id = format!("sh{at}-{}", NEXT.fetch_add(1, Ordering::SeqCst));
        {
            // Checked and claimed under one lock: two Runs pressed together
            // (the first may take seconds making the shell) never both type.
            let mut l = live().lock().unwrap_or_else(|e| e.into_inner());
            if l.values().any(|r| r.surface == surface_id) {
                return Err("a command still runs in this chat's shell: stop it or wait for it".into());
            }
            l.insert(id.clone(), Live { surface: surface_id.clone(), out: String::new(), subs: vec![Sub::new(on_out)] });
        }
        let started = match chat_shell::start(&t, &cmd) {
            Ok(s) => s,
            Err(e) => {
                live().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                return Err(e);
            }
        };
        let kept = mark(&surface_id, json!({"op": "shell", "id": id, "cmd": cmd, "cwd": cwd, "state": "run"})).unwrap_or(false);
        let (rid, surface) = (id.clone(), surface_id.clone());
        std::thread::spawn(move || {
            let began = Instant::now();
            let mut tail = Tail::default();
            let mut end = (None, true);
            chat_shell::follow(
                &t,
                started,
                |s| match s {
                    Said::Out(o) => {
                        tail.push(&o);
                        tell(&rid, &json!({"t": "out", "s": o}));
                    }
                    Said::FullScreen => tell(&rid, &json!({"t": "full"})),
                    Said::End { code, lost } => end = (code, lost),
                },
                || {
                    flush(&rid);
                    false
                },
            );
            let ms = began.elapsed().as_millis() as u64;
            let (code, lost) = end;
            let (out, more) = tail.take();
            if kept {
                let _ = mark(&surface, json!({"op": "shell", "id": rid, "cmd": cmd, "state": if lost { "lost" } else { "done" }, "code": code, "out": out, "more": more, "ms": ms}));
            }
            tell(&rid, &json!({"t": "end", "code": code, "lost": lost, "ms": ms}));
            let done = live().lock().unwrap_or_else(|e| e.into_inner()).remove(&rid);
            done.iter().flat_map(|r| &r.subs).for_each(|s| ipc::ended(s.page.id()));
        });
        Ok(json!({"id": id, "local": !kept}))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Follow run `id` from a page that came back to it: `on_out` hears what
/// it wrote so far as one `out`, then the rest as chat_shell_run's does.
/// False when it is not running (it ended, or the app restarted since).
#[seamux_ipc::command]
pub fn chat_shell_follow(id: String, on_out: Channel) -> bool {
    let mut l = live().lock().unwrap_or_else(|e| e.into_inner());
    let Some(r) = l.get_mut(&id) else {
        ipc::ended(on_out.id());
        return false;
    };
    if !r.out.is_empty() && on_out.send(InvokeResponseBody::Json(json!({"t": "out", "s": r.out}).to_string())).is_err() {
        return true;
    }
    r.subs.push(Sub::new(on_out));
    true
}

/// The runs still going in chat pane `surface_id`.
#[seamux_ipc::command]
pub fn chat_shell_running(surface_id: String) -> Vec<String> {
    live().lock().unwrap_or_else(|e| e.into_inner()).iter().filter(|(_, r)| r.surface == surface_id).map(|(k, _)| k.clone()).collect()
}

/// Stop what chat pane `surface_id`'s shell runs (Ctrl-C).
#[seamux_ipc::command]
pub async fn chat_shell_stop(surface_id: String) -> Result<(), String> {
    seamux_ipc::async_runtime::spawn_blocking(move || chat_shell::interrupt(&target(&surface_id)?)).await.map_err(|e| e.to_string())?
}

/// Show chat pane `surface_id`'s shell alone in its terminal (`on`), made
/// the first time, or put the relay's pane back.
#[seamux_ipc::command]
pub async fn chat_shell_show(surface_id: String, on: bool) -> Result<bool, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || chat_shell::show(&target(&surface_id)?, on)).await.map_err(|e| e.to_string())?
}

/// The programs on the person's PATH, by name: read again after a while.
fn programs() -> HashSet<String> {
    static CACHE: OnceLock<Mutex<(Option<Instant>, HashSet<String>)>> = OnceLock::new();
    let c = CACHE.get_or_init(Default::default);
    let mut g = c.lock().unwrap_or_else(|e| e.into_inner());
    if g.0.is_some_and(|at| at.elapsed() < Duration::from_secs(300)) {
        return g.1.clone();
    }
    let mut set = HashSet::new();
    for dir in crate::shell::login_path().split(':').filter(|d| !d.is_empty()) {
        let Ok(rd) = std::fs::read_dir(dir) else { continue };
        for e in rd.flatten() {
            use std::os::unix::fs::PermissionsExt;
            let Ok(md) = std::fs::metadata(e.path()) else { continue };
            if md.is_file() && md.permissions().mode() & 0o111 != 0 {
                if let Some(n) = e.file_name().to_str() {
                    set.insert(n.to_string());
                }
            }
        }
    }
    *g = (Some(Instant::now()), set.clone());
    set
}

/// Of `names`, which are programs on the person's PATH (or a shell
/// builtin a suggestion starts with, like cd or export).
#[seamux_ipc::command]
pub async fn chat_shell_known(names: Vec<String>) -> Result<Vec<bool>, String> {
    if names.len() > 500 {
        return Err("too many names".into());
    }
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let set = programs();
        const BUILTINS: [&str; 8] = ["cd", "export", "source", "echo", "set", "unset", "alias", "pushd"];
        names.iter().map(|n| set.contains(n) || BUILTINS.contains(&n.as_str())).collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_phone_that_is_behind_gets_the_newest_output_later_and_nobody_waits() {
        let out = |s: &str| json!({"t": "out", "s": s});
        let mut h = Held::default();
        assert_eq!(h.next(Some(&out("a")), false), [out("a")]);
        assert!(h.next(Some(&out("b")), true).is_empty() && h.next(Some(&out("c")), true).is_empty() && h.next(None, true).is_empty());
        assert_eq!(h.next(None, false), [out("bc")], "once it caught up, with nothing new said");
        assert!(h.next(None, false).is_empty());
        // The end is always told, after what was held.
        h.next(Some(&out("d")), true);
        let end = json!({"t": "end", "code": 0});
        assert_eq!(h.next(Some(&end), true), [out("d"), end]);
        for _ in 0..3 {
            h.next(Some(&out(&"é".repeat(LIVE_MAX / 2))), true);
        }
        h.next(Some(&out("last")), true);
        assert!(h.0.len() <= LIVE_MAX && h.0.ends_with("last"), "only the newest is kept");
    }
}
