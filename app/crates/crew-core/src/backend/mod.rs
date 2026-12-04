//! Where the app's sessions live: the app's own tmux, the only backend.
//!
//! `Kind` keeps its one variant so callers that name the backend (doctor,
//! workspace-open's JSON) still say which. SEAMUX_BACKEND=cmux, left over
//! from when the app could run on cmux, is noted once on stderr and tmux
//! runs (`pick`).

pub mod migrate;
pub mod tmux;

use std::path::Path;

/// Which backend.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Tmux,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Tmux => "tmux",
        }
    }
}

/// A tmux session, as tmux addresses it: what the app's terminal attaches to.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub socket: String,
    pub session: String,
}

/// A workspace: a group of panes, usually one worktree.
#[derive(Clone, Debug, PartialEq)]
pub struct WorkspaceRow {
    pub id: String,
    pub title: String,
    pub cwd: String,
}

/// A terminal pane in a workspace.
#[derive(Clone, Debug, PartialEq)]
pub struct PaneRow {
    pub id: String,
    pub workspace: String,
    pub cwd: String,
    pub label: String,
}

/// The current.list shape (cmux's, kept) for a backend's panes: running terminals, each
/// with one Claude agent in the state `state(pane id)` says. What reads
/// current.list (the app's wall, the board) reads these the same way.
pub fn current_list_of(panes: &[PaneRow], state: &dyn Fn(&str) -> String) -> serde_json::Value {
    let items: Vec<serde_json::Value> = panes
        .iter()
        .map(|p| {
            serde_json::json!({
                "kind": "terminal",
                "lifecycle": "running",
                "label": p.label,
                "cwd": p.cwd,
                "projections": [{"panel_id": p.id, "workspace_id": p.workspace}],
                "agents": [{"kind": "claude", "state": state(&p.id)}],
            })
        })
        .collect();
    serde_json::json!({ "items": items })
}

/// What a pane's agent is doing, from its pane file in crew's `state_dir`:
/// the hooks' last word, `idle` until they have written one.
pub fn pane_state(state_dir: &Path, pane: &str) -> String {
    crate::status::read(state_dir, pane).map(|p| p.state).filter(|s| !s.is_empty()).unwrap_or_else(|| "idle".into())
}

/// What the app asks of wherever its sessions live.
pub trait Backend: Send + Sync {
    fn kind(&self) -> Kind;
    /// Every workspace.
    fn workspaces(&self) -> Result<Vec<WorkspaceRow>, String>;
    /// The terminal panes of `ws`, or of every workspace.
    fn panes(&self, ws: Option<&str>) -> Result<Vec<PaneRow>, String>;
    /// Every workspace and pane, from a read at most `max_age` old when one
    /// was kept. For polls only: a decision about one pane reads fresh.
    fn rows_within(&self, _max_age: std::time::Duration) -> Result<(Vec<WorkspaceRow>, Vec<PaneRow>), String> {
        Ok((self.workspaces()?, self.panes(None)?))
    }
    /// A new workspace at `cwd` running `cmd` (Claude and its first prompt),
    /// in worktree::create's opener shape: its ref, and its id when known.
    fn open_workspace(&self, cwd: &Path, cmd: &str) -> Result<(String, Option<String>), String>;
    /// A new pane in `ws` at `cwd` running `claude` (a shell command line):
    /// the new pane's id.
    fn start_session(&self, ws: &str, cwd: &str, claude: &str) -> Result<String, String>;
    /// The tmux session behind `pane`, when it has one.
    fn target(&self, pane: &str) -> Result<Option<Target>, String>;
    /// Close `pane` and what runs in it.
    fn close_pane(&self, pane: &str) -> Result<(), String>;
}

/// The note for a SEAMUX_BACKEND value that no longer picks anything: cmux.
pub fn stale_env_note(v: Option<&str>) -> Option<String> {
    v.filter(|v| v.trim().eq_ignore_ascii_case("cmux"))
        .map(|_| "seamux: SEAMUX_BACKEND=cmux is ignored; the app runs on its own tmux".to_string())
}

/// The backend: the app's tmux.
pub fn open(_kind: Kind) -> Result<Box<dyn Backend>, String> {
    Ok(Box::new(tmux::TmuxBackend::default()))
}

/// This process's backend: always tmux. SEAMUX_BACKEND=cmux gets one line on
/// stderr saying it is ignored.
pub fn pick() -> (Kind, Result<Box<dyn Backend>, String>) {
    if let Some(msg) = stale_env_note(crate::py::env_or("SEAMUX_BACKEND").as_deref()) {
        eprintln!("{msg}");
    }
    (Kind::Tmux, open(Kind::Tmux))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_cmux_setting_gets_a_note() {
        assert!(stale_env_note(Some("cmux")).is_some());
        assert!(stale_env_note(Some(" CMUX ")).is_some());
        assert!(stale_env_note(Some("tmux")).is_none());
        assert!(stale_env_note(Some("screen")).is_none());
        assert!(stale_env_note(None).is_none());
    }

    #[test]
    fn the_one_backend_is_tmux() {
        assert_eq!(Kind::Tmux.name(), "tmux");
        assert_eq!(open(Kind::Tmux).map(|b| b.kind()).ok(), Some(Kind::Tmux));
    }
}
