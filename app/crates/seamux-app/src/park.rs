//! Park: hide a worktree and close its workspaces, so nothing of it runs,
//! then bring them back with their Claude resumed.
//!
//! A park is a tuck (tuck.rs) marked `"park": "pending"`. Each workspace in
//! the worktree is archived (crew-core's archive_with: the session ids kept
//! in archive.json, the workspace closed) once its turn ends; when none is
//! left open the mark becomes `"closed"`. The watcher (park_watch.rs) closes
//! what a running turn held up. A park that cannot close (a job started in
//! the workspace, a plan took it) drops its mark and stays a plain tuck,
//! with what it did not close still running, and says so. It keeps the ids
//! of what it did close.
//!
//! Bringing a worktree back reopens each workspace the park closed (on tmux
//! under its old id) with `claude --resume`, whatever else of it is open.
//! A tuck that closed nothing, with nothing open, reopens what is archived
//! in it, else one workspace on the newest session written there, else a
//! fresh `claude`.

use std::path::Path;

use crew_core::workspaces::{self as w, Ws};
use serde_json::{Map, Value};

use crate::tuck::{root_of, Entry, Level, Park, Store};

/// What a look at a pending park found.
#[derive(Debug, PartialEq)]
pub enum Advance {
    /// Every workspace in it is closed.
    Closed,
    /// A turn is still running in one of them.
    Waiting,
    /// One could not be closed, for this reason: the park is dropped.
    Refused(String),
}

fn shown(ws: &Ws) -> String {
    if ws.title.is_empty() { ws.r#ref.clone() } else { ws.title.clone() }
}

/// The live workspaces working in the worktree `root`.
pub fn under<'a>(root: &str, live: &'a [Ws], root_of: impl Fn(&str) -> String) -> Vec<&'a Ws> {
    live.iter().filter(|ws| !ws.cwd.is_empty() && root_of(&ws.cwd) == root).collect()
}

/// The archived directories in the worktree `root` that still exist. With
/// `ids`, only those whose record names one of those workspaces: what a
/// park closed, not what was archived there before it.
pub fn archived_under(root: &str, recs: &Map<String, Value>, ids: &[String], root_of: impl Fn(&str) -> String) -> Vec<String> {
    let ours = |r: &Value| {
        ids.is_empty() || r.get("workspace_id").and_then(Value::as_str).is_some_and(|w| ids.iter().any(|i| i.eq_ignore_ascii_case(w)))
    };
    let mut cwds: Vec<String> = recs
        .iter()
        .filter(|(c, r)| ours(r) && Path::new(c.as_str()).is_dir() && root_of(c) == root)
        .map(|(c, _)| c.clone())
        .collect();
    cwds.sort();
    cwds
}

/// The session newest in `rows` (the transcript index) whose cwd keys to
/// `want`, and that holds a prompt: what `claude --continue` would pick.
pub fn newest_in(rows: &[Value], want: &str, key: impl Fn(&str) -> String) -> Option<String> {
    let s = |r: &Value, k: &str| r.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    rows.iter()
        .filter(|r| !s(r, "cwd").is_empty() && !s(r, "prompt").is_empty() && key(&s(r, "cwd")) == want)
        .max_by(|a, b| {
            let m = |r: &Value| r.get("mtime").and_then(Value::as_f64).unwrap_or(0.0);
            m(a).partial_cmp(&m(b)).unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|r| s(r, "id"))
        .filter(|id| !id.is_empty())
}

/// The command a worktree with no archive record is brought back with.
fn resume_cmd(root: &str) -> String {
    let (rows, _) = w::build_index(false);
    match newest_in(&rows, &crew_store::wskey(root), crew_store::wskey) {
        // On the harness the session's pane file names. When that can't be
        // worked out (a models file that doesn't load, a harness or profile
        // that's gone), the pane says why and starts nothing: plain Claude
        // would bring a routed or other-vendor session back on Anthropic.
        Some(id) => crew_core::harness::resume_session(Some(&id), Some(Path::new(root))).unwrap_or_else(|e| cannot_resume(&e)),
        None => crew_core::harness::resume_session(None, Some(Path::new(root))).unwrap_or_else(|e| cannot_resume(&e)),
    }
}

/// The line a restored pane runs when its session can't be resumed: the
/// reason, on stderr, and no agent.
fn cannot_resume(why: &str) -> String {
    format!("printf '%s\\n' {} >&2", crew_core::tmuxutil::sh_quote(&format!("regatta could not resume this session: {why}")))
}

/// Park the worktree `root`, named `name`. Refused, with nothing changed,
/// when a workspace in it runs something besides its shell and Claude, or a
/// plan protects it. Otherwise it is hidden at once and each workspace whose
/// turn is over is closed now; the rest close when their turns end.
/// `on_wall` says whether the app's wall still shows a workspace's panes:
/// one the wall shows that the backend's list leaves out refuses the park, rather than leave it running
/// behind a "parked" row. -> the note to show.
pub fn request(store: &Store, root: &str, name: &str, now: u64, asked: &str, on_wall: &dyn Fn(&str) -> bool) -> Result<String, String> {
    let live = w::live_workspaces().ok_or("the backend did not list its workspaces")?;
    let mine = under(root, &live, root_of);
    if !asked.is_empty() && on_wall(asked) && !mine.iter().any(|ws| ws.id.eq_ignore_ascii_case(asked)) {
        return Err(format!("{name}: the backend's list of workspaces left this one out, so it cannot be closed from here"));
    }
    for ws in &mine {
        let n = shown(ws);
        match w::busy(&ws.id) {
            None => return Err(format!("{n}: could not tell what else is running in it")),
            Some(jobs) if !jobs.is_empty() => {
                return Err(format!("{n}: {} is running in it. Stop it, or hide it instead", jobs.join(", ")))
            }
            _ => {}
        }
        let (ok, why) = w::guard(&ws.cwd, &n, false);
        if !ok {
            return Err(why);
        }
    }
    let ids: Vec<String> = mine.iter().map(|ws| ws.id.clone()).collect();
    store.park(root, name, now, &ids)?;
    let entry = store.get(root).ok_or("the park was not saved")?;
    match advance(store, &entry, &live, None, false, on_wall) {
        Advance::Closed => Ok(format!("Parked: {name}")),
        Advance::Waiting => Ok(format!("Parking when the turn ends: {name}")),
        Advance::Refused(why) => Err(format!("Hidden, but not parked: {why}")),
    }
}

/// Close what is still open of the pending park `entry`. `patient` (the
/// watcher) waits out a workspace whose turn cannot be read yet; a click
/// is told at once. A park is closed only when none of its workspaces is
/// still on the app's wall (`on_wall`) either: the backend's list can
/// leave one out.
pub fn advance(store: &Store, entry: &Entry, live: &[Ws], records: Option<&[Value]>, patient: bool, on_wall: &dyn Fn(&str) -> bool) -> Advance {
    let mut waiting = false;
    // Closed by this call: the wall's last frame may still show them.
    let mut closed_now: Vec<String> = Vec::new();
    for ws in under(&entry.path, live, root_of) {
        // Brought back or hidden another way since the caller read it: a
        // workspace the person chose to keep is never closed.
        if store.get(&entry.path).and_then(|e| e.park) != Some(Park::Pending) {
            return Advance::Waiting;
        }
        let life = w::lifecycle_of(&ws.id, &ws.r#ref, records);
        if life == "running" || (patient && life == "unknown") {
            waiting = true;
            continue;
        }
        let (ok, why) = w::archive_with(&ws.id, Some(live), records, w::Guard::Ask { family_ok: false });
        if ok {
            closed_now.push(ws.id.clone());
            continue;
        }
        // A turn that started since: wait for it.
        if w::lifecycle_of(&ws.id, &ws.r#ref, None) == "running" {
            waiting = true;
            continue;
        }
        let _ = store.set_park(&entry.path, None);
        return Advance::Refused(why);
    }
    let listed = |id: &str| live.iter().any(|ws| ws.id.eq_ignore_ascii_case(id)) || closed_now.iter().any(|c| c.eq_ignore_ascii_case(id));
    if waiting || entry.workspaces.iter().any(|id| !listed(id) && on_wall(id)) {
        return Advance::Waiting;
    }
    let _ = store.set_park(&entry.path, Some(Park::Closed));
    Advance::Closed
}

/// Show the worktree `root` again. Each workspace a park closed reopens
/// resumed, whatever else of it is open (a park that half closed, then
/// could not, keeps their ids). A tuck that closed nothing, with nothing of
/// it open, reopens what is archived in it, else the newest session there.
/// A pending park with its workspaces still open is just called off. The
/// entry goes only once something opened, or nothing needed to.
/// -> the note to show.
pub fn bring_back(store: &Store, root: &str) -> Result<String, String> {
    let entry = store.get(root);
    let name = entry.as_ref().map(|e| e.name.clone()).filter(|n| !n.is_empty())
        .unwrap_or_else(|| root.rsplit('/').next().unwrap_or(root).to_string());
    let tucked = entry.as_ref().is_some_and(|e| e.level == Level::Tuck);
    let ids = entry.as_ref().map(|e| e.workspaces.clone()).unwrap_or_default();
    let live = w::live_workspaces().ok_or("the backend did not list its workspaces")?;
    let open = under(root, &live, root_of);
    let is_open = |id: &str| open.iter().any(|ws| ws.id.eq_ignore_ascii_case(id));
    // What to reopen: the park's own closed workspaces; with none named,
    // and nothing open, whatever is archived in the worktree.
    let cwds: Vec<String> = if !tucked {
        Vec::new()
    } else if !ids.is_empty() {
        let closed: Vec<String> = ids.iter().filter(|i| !is_open(i)).cloned().collect();
        if closed.is_empty() { Vec::new() } else { archived_under(root, &w::load_archive(), &closed, root_of) }
    } else if open.is_empty() {
        archived_under(root, &w::load_archive(), &[], root_of)
    } else {
        Vec::new()
    };
    if !cwds.is_empty() {
        let failed: Vec<String> = cwds.iter().map(|c| w::restore(c)).filter(|(ok, _)| !ok).map(|(_, why)| why).collect();
        if failed.len() == cwds.len() {
            return Err(failed.join("; "));
        }
        store.set(root, None, "", 0)?;
        return Ok(if failed.is_empty() { format!("Resumed: {name}") } else { format!("Resumed {name}, but {}", failed.join("; ")) });
    }
    if !tucked || !open.is_empty() {
        store.set(root, None, "", 0)?;
        return Ok(format!("Showing again: {name}"));
    }
    if !Path::new(root).is_dir() {
        return Err(format!("{root} no longer exists"));
    }
    let (ok, why) = w::open_at(root, &name, &resume_cmd(root), ids.first().map(String::as_str).unwrap_or(""));
    if !ok {
        return Err(why);
    }
    store.set(root, None, "", 0)?;
    Ok(format!("Resumed: {name}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ws(id: &str, cwd: &str) -> Ws {
        Ws { id: id.into(), r#ref: String::new(), title: id.into(), cwd: cwd.into(), color: String::new(), description: String::new(),
             selected: false, window: String::new(), last_message: String::new() }
    }

    #[test]
    fn a_worktrees_workspaces_are_those_whose_folder_is_in_it() {
        let live = vec![ws("A", "/w/a"), ws("B", "/w/a/sub"), ws("C", "/w/c"), ws("D", "")];
        let root = |c: &str| if c.starts_with("/w/a") { "/w/a".to_string() } else { c.to_string() };
        let got: Vec<_> = under("/w/a", &live, root).iter().map(|w| w.id.clone()).collect();
        assert_eq!(got, vec!["A", "B"]);
        assert!(under("/w/z", &live, root).is_empty());
    }

    #[test]
    fn archived_dirs_under_a_worktree_must_still_exist() {
        let d = std::env::temp_dir().join(format!("seamux-park-arch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("a/sub")).unwrap();
        let (a, sub, gone) = (d.join("a").display().to_string(), d.join("a/sub").display().to_string(), d.join("a/gone").display().to_string());
        let mut recs = Map::new();
        for (c, id) in [(&sub, "W2"), (&a, "W1"), (&gone, "W3"), (&"/elsewhere".to_string(), "W4")] {
            recs.insert(c.clone(), json!({"cwd": c, "workspace_id": id}));
        }
        let root = |c: &str| if c.starts_with(&a) { a.clone() } else { c.to_string() };
        assert_eq!(archived_under(&a, &recs, &[], root), vec![a.clone(), sub.clone()], "the gone one is left out");
        assert_eq!(archived_under(&a, &recs, &["w2".into()], root), vec![sub.clone()], "only the park's own, by id in any case");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_newest_session_with_a_prompt_in_the_worktree_is_picked() {
        let rows = vec![
            json!({"id": "old", "cwd": "/w/a", "prompt": "hi", "mtime": 1.0}),
            json!({"id": "new", "cwd": "/w/a/", "prompt": "hi", "mtime": 3.0}),
            json!({"id": "empty", "cwd": "/w/a", "prompt": "", "mtime": 9.0}),
            json!({"id": "other", "cwd": "/w/b", "prompt": "hi", "mtime": 5.0}),
        ];
        let key = |c: &str| c.trim_end_matches('/').to_string();
        assert_eq!(newest_in(&rows, "/w/a", key).as_deref(), Some("new"));
        assert_eq!(newest_in(&rows, "/w/z", key), None);
    }
}
