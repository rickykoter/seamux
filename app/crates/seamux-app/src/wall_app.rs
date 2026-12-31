//! The wall inside the app: the poller and event threads, and the page's
//! commands. The wall's logic is in the library (`seamux_app::wall`) so its
//! integration tests can drive it with a fake source.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use seamux_app::pty::PaneSignals;
use seamux_app::wall::{Frame, Source, Wall};
use crate::rt::AppHandle;
use seamux_ipc::Emitter;

static WALL: OnceLock<Arc<Wall>> = OnceLock::new();
/// Whether pane signals (bell, companion shell command, topic) should be
/// re-queried from tmux on the next wall tick. Set by the hub on signal/reg/
/// full wakes; otherwise cached for SIGNALS_TTL so pane-file churn does not
/// spawn `tmux list-panes -a` on every event.
static SIGNALS_DIRTY: AtomicBool = AtomicBool::new(true);
const SIGNALS_TTL: Duration = Duration::from_secs(15);

/// Mark pane signals stale so the next wall tick queries tmux.
pub fn invalidate_signals() {
    SIGNALS_DIRTY.store(true, Ordering::Release);
}

/// The wall on the app's tmux: the registry and crew's pane files, read when
/// the hub (hub_app.rs) hears they changed.
pub fn tmux_wall() -> Result<Arc<Wall>, String> {
    let b = seamux_app::backend::get()?;
    let state = crew_board::state::state_dir();
    let src: Arc<dyn Source> = Arc::new(seamux_app::tmux_feed::TmuxSource::new(b, state.clone()));
    // The interval is unused: the hub says when to tick.
    let wall = Arc::new(Wall::new(vec![src], Duration::from_secs(3600)));
    wall.set_crew_dirs(crew_board::state::state_dir(), crew_core::history::dir());
    // A bell, what a companion shell runs, and Claude's topic; the hub hears
    // when what runs ends.
    let cached: Mutex<Option<(Instant, HashMap<String, PaneSignals>)>> = Mutex::new(None);
    wall.set_signals_probe(Box::new(move || {
        let dirty = SIGNALS_DIRTY.swap(false, Ordering::AcqRel);
        if !dirty {
            if let Some((at, sigs)) = cached.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
                if at.elapsed() < SIGNALS_TTL {
                    return sigs.clone();
                }
            }
        }
        let (signals, jobs) = seamux_app::pty::signals_now(&crew_core::backend::tmux::TmuxBackend::default());
        jobs.into_iter().for_each(crate::hub_app::watch_job);
        *cached.lock().unwrap_or_else(|p| p.into_inner()) = Some((Instant::now(), signals.clone()));
        signals
    }));
    let _ = WALL.set(wall.clone());
    Ok(wall)
}

/// One look at the panes: a changed frame goes to the page, and to the gap
/// filler. A frame the page did not get goes again next time.
pub fn tick(app: &AppHandle, wall: &Wall) {
    let frame = wall.tick();
    // Poke update_watch (only while idle) on the first wall frame or whenever
    // the set of panes showing a Claude update notice changes — even if
    // wall::clean() stripped the notice line and returned no new frame.
    if wall.last().is_some() {
        static LAST_NOTICED: Mutex<Option<std::collections::BTreeSet<String>>> = Mutex::new(None);
        let cur: std::collections::BTreeSet<String> = seamux_app::wall::noticed().into_iter().collect();
        let wake_updates = {
            let mut last = LAST_NOTICED.lock().unwrap_or_else(|p| p.into_inner());
            if last.as_ref() != Some(&cur) {
                *last = Some(cur);
                true
            } else {
                false
            }
        };
        if wake_updates {
            crate::update_watch::poke_idle();
        }
    }
    let Some(f) = frame else { return };
    crate::views_app::observe(&f);
    if let Err(e) = app.emit("wall:frame", f) {
        eprintln!("seamux: wall frame not sent: {e}");
        wall.resend();
    }
}

/// The wall's last frame, for the views feed.
pub fn last_frame() -> Option<Frame> {
    WALL.get().and_then(|w| w.last())
}

fn wall() -> Result<&'static Arc<Wall>, String> {
    WALL.get().ok_or_else(|| "the wall has not started yet".to_string())
}

/// The person went to `workspace`: its commands that ended are seen.
#[seamux_ipc::command]
pub fn wall_heard(workspace: String) {
    if WALL.get().is_some_and(|w| w.heard(&workspace)) {
        crate::hub_app::wake("signals");
    }
}

/// The last frame, for a page that loads after it was sent.
#[seamux_ipc::command]
pub fn wall_frame() -> Option<Frame> {
    WALL.get().and_then(|w| w.last())
}

/// The Claude sessions of a workspace, for the picker.
#[seamux_ipc::command]
pub async fn workspace_sessions(workspace: String) -> Result<Vec<seamux_app::sessions::SessionRow>, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || tmux_sessions(&workspace))
    .await
    .map_err(|e| e.to_string())?
}

/// The last prompt and reply of a workspace's active (else newest) Claude
/// session, for the session search's preview of the selected row only.
#[seamux_ipc::command]
pub async fn session_last_exchange(workspace: String) -> Result<Option<seamux_app::sessions::LastExchange>, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let (records, id) = tmux_records(&workspace)?;
        Ok(seamux_app::sessions::last_exchange(&records, &id))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A tmux-backend workspace's conversations: its folder's transcripts, the
/// ones its live panes run (by their pane files) marked active.
fn tmux_sessions(workspace: &str) -> Result<Vec<seamux_app::sessions::SessionRow>, String> {
    let (records, id) = tmux_records(workspace)?;
    Ok(seamux_app::sessions::rows(&records, &id))
}

fn tmux_records(workspace: &str) -> Result<(Vec<serde_json::Value>, String), String> {
    let b = seamux_app::backend::get()?;
    let ws = b.workspaces()?.into_iter().find(|w| w.id.eq_ignore_ascii_case(workspace)).ok_or_else(|| format!("no workspace {workspace}"))?;
    let dir = crew_board::state::state_dir();
    let live: Vec<String> = b
        .panes(Some(workspace))?
        .iter()
        .filter_map(|p| crew_core::status::read(&dir, &p.id).map(|f| f.session))
        .filter(|s| !s.is_empty())
        .collect();
    let records = seamux_app::tmux_feed::session_records(&crew_core::py::home(), &ws.id, &ws.cwd, &live);
    Ok((records, ws.id))
}

/// The dead sessions Desk's cleanup would bring back, one per terminal.
#[seamux_ipc::command]
pub async fn desk_cleanup_plan() -> Result<Vec<seamux_app::sessions::Revival>, String> {
    let w = wall()?.clone();
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let records = crew_core::workspaces::agent_sessions().ok_or("the sessions could not be listed")?;
        let panes: Vec<(String, String)> = w
            .last()
            .map(|f| f.tiles)
            .unwrap_or_default()
            .into_iter()
            .map(|t| (t.surface, t.workspace))
            .collect();
        Ok(seamux_app::sessions::revivals(&records, &panes))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Resume each chosen session in its pane, one after another: starting a
/// dozen Claudes at once would stall the machine. One line per session: Ok
/// when it was typed, else why not. Each is checked fresh against the
/// session records, so a pane whose Claude came back meanwhile is left alone.
#[seamux_ipc::command]
pub async fn desk_cleanup_run(picks: Vec<(String, String, String)>) -> Result<Vec<Result<(), String>>, String> {
    let w = wall()?.clone();
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for (surface, session, cwd) in picks {
            let records = crew_core::workspaces::agent_sessions().ok_or("the sessions could not be listed")?;
            out.push(if seamux_app::sessions::claude_alive(&records, &surface) {
                Err("Claude is running there now".to_string())
            } else {
                w.resume(&surface, &session, &cwd, false)
            });
            std::thread::sleep(Duration::from_millis(600));
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Resume (in a shell) or swap to (in an idle Claude) a session in a pane.
#[seamux_ipc::command]
pub async fn session_resume(surface_id: String, session_id: String, cwd: String) -> Result<(), String> {
    let w = wall()?.clone();
    seamux_ipc::async_runtime::spawn_blocking(move || {
        // Asked fresh: the answer decides whether `/resume` or a shell command
        // is typed. On tmux, the pane's terminal says whether Claude runs.
        let t = seamux_app::backend::get()?.target(&surface_id)?.ok_or("that pane's tmux session is gone")?;
        let alive = crew_core::backend::tmux::runs_claude(&t);
        w.resume(&surface_id, &session_id, &cwd, alive)
    })
    .await
    .map_err(|e| e.to_string())?
}
