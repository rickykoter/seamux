//! The mute, snooze, tuck and park commands. Each rewrites the store
//! (tuck.rs) and nudges the views feed, so every view hears the change in
//! its next frame. Park and bring-back also close and reopen workspaces
//! (park.rs).

use seamux_app::park;
use seamux_app::tuck::{root_of, Level, Store};

fn now_ms() -> u64 {
    crew_core::history::now_ms()
}

/// The worktree root and title of a workspace: from the wall's last frame
/// when it has a pane, else from the board's row for it (a workspace with no
/// terminal open still has a row, and the row knows its cwd), else from a
/// park that closed it.
fn root_and_name(workspace: &str) -> Result<(String, String), String> {
    if let Some(frame) = crate::wall_app::last_frame() {
        let in_ws = || frame.tiles.iter().filter(|t| t.workspace.eq_ignore_ascii_case(workspace));
        if let Some(t) = in_ws().find(|t| t.agent.is_some()).or_else(|| in_ws().next()) {
            let name = if t.workspace_title.is_empty() { t.label.clone() } else { t.workspace_title.clone() };
            return Ok((root_of(&t.cwd), name));
        }
    }
    let text = std::fs::read_to_string(crew_board::state::targets_file()).unwrap_or_default();
    if let Some(found) = from_targets(&text, workspace) {
        return Ok(found);
    }
    Store::live()
        .load()
        .into_iter()
        // The Dock's row for a park that closed nothing is keyed by its path.
        .find(|e| e.park.is_some() && (e.path == workspace || e.workspaces.iter().any(|w| w.eq_ignore_ascii_case(workspace))))
        .map(|e| (e.path, e.name))
        .ok_or_else(|| "that workspace has no live pane and no board row".into())
}

/// Whether the wall's last frame still shows a pane of `workspace`: the
/// app's own view of what is open, beside the backend's list.
pub fn on_wall(workspace: &str) -> bool {
    crate::wall_app::last_frame().is_some_and(|f| f.tiles.iter().any(|t| t.workspace.eq_ignore_ascii_case(workspace)))
}

/// `workspace`'s (root, name) from the board's targets file, by id (any case).
fn from_targets(text: &str, workspace: &str) -> Option<(String, String)> {
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    let (_, row) = v.as_object()?.iter().find(|(k, _)| k.eq_ignore_ascii_case(workspace))?;
    let cwd = row.get("cwd").and_then(|c| c.as_str()).filter(|c| !c.is_empty())?;
    let name = row.get("name").and_then(|n| n.as_str()).filter(|n| !n.is_empty()).unwrap_or(cwd);
    Some((root_of(cwd), name.to_string()))
}

/// Mute, snooze, tuck or park `workspace`'s worktree, or with "none" bring
/// it back (a parked one reopens, resumed). A snooze takes `until` (ms
/// since the epoch), which must be in the future. -> for park and none, the
/// note to show; else the worktree root.
#[seamux_ipc::command]
pub async fn tuck_set(workspace: String, level: String, until: Option<u64>) -> Result<String, String> {
    let lvl = match level.as_str() {
        "none" | "park" => None,
        other => Some(Level::parse(other).ok_or(format!("not a level: {other:?}"))?),
    };
    let out = seamux_ipc::async_runtime::spawn_blocking(move || {
        let (root, name) = root_and_name(&workspace)?;
        let store = Store::live();
        match level.as_str() {
            "park" => park::request(&store, &root, &name, now_ms(), &workspace, &on_wall),
            "none" => park::bring_back(&store, &root),
            _ => store.set_until(&root, lvl, &name, now_ms(), until).map(|_| root),
        }
    })
    .await
    .map_err(|e| e.to_string())?;
    // A park or bring-back that failed part way has still changed the store.
    crate::views_app::nudge();
    out
}

/// Bring back the worktree at `path` (a palette row, live or not): a
/// parked one, or a tucked one with nothing open, reopens resumed. -> the
/// note to show.
#[seamux_ipc::command]
pub async fn tuck_restore(path: String) -> Result<String, String> {
    let said = seamux_ipc::async_runtime::spawn_blocking(move || park::bring_back(&Store::live(), &path))
        .await
        .map_err(|e| e.to_string())?;
    crate::views_app::nudge();
    said
}

/// Unmute every muted worktree; tucked ones stay. Returns how many.
#[seamux_ipc::command]
pub async fn tuck_unmute_all() -> Result<usize, String> {
    let n = seamux_ipc::async_runtime::spawn_blocking(|| Store::live().unmute_all()).await.map_err(|e| e.to_string())??;
    crate::views_app::nudge();
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_workspace_with_no_pane_is_found_by_its_board_row() {
        let text = r#"{"F7C77CFC-3416-43EA-BD60-2CEB74953A19": {"id": "F7C77CFC-3416-43EA-BD60-2CEB74953A19", "cwd": "/nowhere/w", "name": "shop"},
                       "AB": {"id": "AB", "cwd": "", "name": "x"}}"#;
        let (root, name) = from_targets(text, "f7c77cfc-3416-43ea-bd60-2ceb74953a19").unwrap();
        assert_eq!((root.as_str(), name.as_str()), (root_of("/nowhere/w").as_str(), "shop"));
        assert_eq!(from_targets(text, "AB"), None, "a row with no cwd names no worktree");
        assert_eq!(from_targets(text, "CD"), None);
        assert_eq!(from_targets("not json", "AB"), None);
    }
}
