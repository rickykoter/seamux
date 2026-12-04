//! The wall inside the app: the poller and event threads, and the page's
//! commands. The wall's logic is in the library (`seamux_app::wall`) so its
//! integration tests can drive it with a fake cmux.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use seamux_app::wall::{Frame, Source, Wall};
use tauri::{AppHandle, Emitter, Runtime};

static WALL: OnceLock<Arc<Wall>> = OnceLock::new();

/// The wall on the app's tmux: the registry and crew's pane files, read when
/// the hub (hub_app.rs) hears they changed. cmux is not read any more.
pub fn tmux_wall() -> Result<Arc<Wall>, String> {
    let b = seamux_app::backend::get()?;
    let state = crew_board::state::state_dir();
    let src: Arc<dyn Source> = Arc::new(seamux_app::tmux_feed::TmuxSource::new(b, state.clone()));
    // The interval is unused: the hub says when to tick.
    let wall = Arc::new(Wall::new(vec![src], Duration::from_secs(3600)));
    // Each pane's own status (crew's pane files and the session store), over
    // the registry's.
    wall.set_truth_probe(Box::new(move || crew_core::status::live_states_now(&state).unwrap_or_default()));
    wall.set_crew_dirs(crew_board::state::state_dir(), crew_core::history::dir());
    let _ = WALL.set(wall.clone());
    Ok(wall)
}

/// One look at the panes: a changed frame goes to the page, and to the gap
/// filler. A frame the page did not get goes again next time.
pub fn tick<R: Runtime>(app: &AppHandle<R>, wall: &Wall) {
    let Some(f) = wall.tick() else { return };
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
    WALL.get().ok_or_else(|| "the wall is not connected to cmux yet".to_string())
}

/// The last frame, for a page that loads after it was sent.
#[tauri::command]
pub fn wall_frame() -> Option<Frame> {
    WALL.get().and_then(|w| w.last())
}

#[tauri::command]
pub async fn wall_reply(surface_id: String, text: String) -> Result<(), String> {
    let w = wall()?.clone();
    tauri::async_runtime::spawn_blocking(move || w.reply(&surface_id, &text)).await.map_err(|e| e.to_string())?
}

/// The Claude sessions of a workspace, for the picker.
#[tauri::command]
pub async fn workspace_sessions(workspace: String) -> Result<Vec<seamux_app::sessions::SessionRow>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if seamux_app::backend::kind() == crew_core::backend::Kind::Tmux {
            return tmux_sessions(&workspace);
        }
        let records = crew_core::workspaces::agent_sessions().ok_or("cmux did not list its sessions")?;
        Ok(seamux_app::sessions::rows(&records, &workspace))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The last prompt and reply of a workspace's active (else newest) Claude
/// session, for the session search's preview of the selected row only.
#[tauri::command]
pub async fn session_last_exchange(workspace: String) -> Result<Option<seamux_app::sessions::LastExchange>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (records, id) = session_records(&workspace)?;
        Ok(seamux_app::sessions::last_exchange(&records, &id))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A workspace's session records and its id as they key them: cmux's own,
/// else the tmux backend's from its folder's transcripts.
fn session_records(workspace: &str) -> Result<(Vec<serde_json::Value>, String), String> {
    if seamux_app::backend::kind() == crew_core::backend::Kind::Tmux {
        return tmux_records(workspace);
    }
    let records = crew_core::workspaces::agent_sessions().ok_or("cmux did not list its sessions")?;
    Ok((records, workspace.to_string()))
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
#[tauri::command]
pub async fn desk_cleanup_plan() -> Result<Vec<seamux_app::sessions::Revival>, String> {
    let w = wall()?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let records = crew_core::workspaces::agent_sessions().ok_or("cmux did not list its sessions")?;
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
/// when it was typed, else why not. Each is checked fresh against cmux's
/// records, so a pane whose Claude came back meanwhile is left alone.
#[tauri::command]
pub async fn desk_cleanup_run(picks: Vec<(String, String, String)>) -> Result<Vec<Result<(), String>>, String> {
    let w = wall()?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for (surface, session, cwd) in picks {
            let records = crew_core::workspaces::agent_sessions().ok_or("cmux did not list its sessions")?;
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
#[tauri::command]
pub async fn session_resume(surface_id: String, session_id: String, cwd: String) -> Result<(), String> {
    let w = wall()?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Asked fresh: the answer decides whether `/resume` or a shell command
        // is typed. On tmux, the pane's terminal says whether Claude runs.
        let t = seamux_app::backend::get()?.target(&surface_id)?.ok_or("that pane's tmux session is gone")?;
        let alive = crew_core::backend::tmux::runs_claude(&t);
        w.resume(&surface_id, &session_id, &cwd, alive)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Move the pane's running Claude to a native session (see pty::move_native).
/// Returns the new pane's surface id.
#[tauri::command]
pub async fn move_native(surface_id: String) -> Result<String, String> {
    let w = wall()?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (state, ws) = w.state_of(&surface_id)?;
        if state == "working" {
            return Err("Claude is mid-turn here; move it when it is idle".into());
        }
        let records = crew_core::workspaces::agent_sessions().ok_or("cmux did not list its sessions")?;
        let run = seamux_app::pty::running_on(&records, &surface_id).ok_or("no running Claude in this pane")?;
        seamux_app::pty::move_native(&ws, &surface_id, &run)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn wall_jump(app: crate::rt::AppHandle, surface_id: String) -> Result<(), String> {
    // On the app's tmux there is no cmux to jump to: the Dock shows the pane,
    // as a banner's click does.
    if seamux_app::backend::kind() == crew_core::backend::Kind::Tmux {
        use crew_core::backend::Backend;
        let pane = tauri::async_runtime::spawn_blocking(move || {
            crew_core::backend::tmux::TmuxBackend::default().panes(None).ok()?
                .into_iter().find(|p| p.id.eq_ignore_ascii_case(&surface_id))
        })
        .await
        .map_err(|e| e.to_string())?
        .ok_or("that pane is no longer open")?;
        crate::shell::summon(&app);
        let _ = app.emit("notify:jump", serde_json::json!({"ws": pane.workspace, "pane": pane.id}));
        return Ok(());
    }
    let w = wall()?.clone();
    // A jump goes to the pane in cmux: it may come forward.
    crate::shell::allow_focus_away();
    let r = tauri::async_runtime::spawn_blocking(move || w.jump(&surface_id)).await.map_err(|e| e.to_string())?;
    // Counted from when cmux has been asked, however long that took.
    crate::shell::allow_focus_away();
    r
}
