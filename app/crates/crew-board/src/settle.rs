//! Settled rows: merged work nobody has reclaimed, gone quiet. A done row
//! settles when it carries gone:merged (rank's "merged" badge), no pane in
//! its workspace is working, and its panes' newest write is older than
//! settleHours (crew-local config, default 2). It is worked out on every
//! push and never stored, so any new pane write brings the row back. A row
//! with no pane file is not settled: no write time is not an old one.

use std::collections::{BTreeMap, HashMap, HashSet};

use crew_core::{landed::{Repo, Tree}, status::Pane, tucked::Quiet, workspaces::Ws};
use serde_json::{json, Value};

use crate::pyval::{get, py_str};

/// The default idle time before a merged row settles.
pub const DEFAULT_HOURS: f64 = 2.0;

/// settleHours from crew-local/config.json, else `DEFAULT_HOURS`.
pub fn hours() -> f64 {
    let v = crate::usage::crew_local().get("settleHours").cloned().unwrap_or(Value::Null);
    let h = v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()));
    h.filter(|h| h.is_finite() && *h > 0.0).unwrap_or(DEFAULT_HOURS)
}

/// Mark each merged row whose panes have been idle `hours` by `now_ms`:
/// `"settled": true`. `panes` gives a workspace id's panes.
pub fn mark(rows: &mut [Value], now_ms: u64, hours: f64, panes: impl Fn(&str) -> Vec<crew_core::status::Pane>) {
    let idle_ms = (hours * 3_600_000.0) as u64;
    for r in rows.iter_mut() {
        if get(r, "kind").as_str() != Some("done") || get(r, "badge").as_str() != Some("merged") {
            continue;
        }
        // A held command nobody answered stays in sight until it is dismissed.
        if get(r, "unanswered").as_bool() == Some(true) {
            continue;
        }
        let ps = panes(&py_str(get(r, "id")));
        let Some(newest) = ps.iter().map(|p| p.at).max() else { continue };
        if ps.iter().any(|p| p.state == "working") || now_ms.saturating_sub(newest) < idle_ms {
            continue;
        }
        if let Some(o) = r.as_object_mut() {
            o.insert("settled".into(), Value::Bool(true));
        }
    }
}

/// `files` (the pane files state.rs read, dead panes already ended), laid
/// over `rows` now.
pub fn mark_live(rows: &mut [Value], files: &[crew_core::status::Pane]) {
    let of = |ws: &str| files.iter().filter(|p| p.ws.eq_ignore_ascii_case(ws)).cloned().collect();
    mark(rows, crew_core::history::now_ms(), hours(), of);
}

/// The merged shelf's numbers, from `trees`, the worktrees that landed: `n`
/// of them, `none` with no workspace. A settled row in one gets `"merged"`:
/// its worktree, and sits on that shelf. `resting` says which are left out.
pub fn shelf(rows: &mut [Value], trees: &[Tree], quiet: &HashMap<String, Quiet>, now_ms: u64, hours: f64, files: &[Pane], root: impl Fn(&str) -> String) -> Value {
    let rooms: Vec<Room> = rows.iter().map(|r| (py_str(get(r, "id")), get(r, "cwd").as_str().unwrap_or("").to_string())).collect();
    let all = resting(&rooms, trees, quiet, now_ms, hours, files, root);
    for (path, here) in &all {
        for i in here {
            if get(&rows[*i], "settled").as_bool() == Some(true) {
                rows[*i]["merged"] = json!(path);
            }
        }
    }
    json!({"n": all.len(), "none": all.iter().filter(|(_, here)| here.is_empty()).count()})
}

/// A workspace's id and its folder.
type Room = (String, String);

/// The worktrees in `trees` that nobody is using, each with the `rooms` (by
/// index) open in it. Left out are the ones the person put away (`quiet`), and
/// any with a workspace that is working, was used in the last `hours`, or
/// never said when it was. `root` gives a room's worktree.
fn resting(rooms: &[Room], trees: &[Tree], quiet: &HashMap<String, Quiet>, now_ms: u64, hours: f64, files: &[Pane], root: impl Fn(&str) -> String) -> Vec<(String, Vec<usize>)> {
    let idle_ms = (hours * 3_600_000.0) as u64;
    let mut at: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, (_, cwd)) in rooms.iter().enumerate().filter(|(_, r)| !r.1.is_empty()) {
        at.entry(root(cwd)).or_default().push(i);
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for path in trees.iter().map(|t| crew_store::wskey(&t.path)) {
        if quiet.contains_key(&path) || !seen.insert(path.clone()) || !std::path::Path::new(&path).is_dir() {
            continue;
        }
        let here = at.get(&path).cloned().unwrap_or_default();
        let resting = here.iter().all(|i| {
            let mine: Vec<&Pane> = files.iter().filter(|p| p.ws.eq_ignore_ascii_case(&rooms[*i].0)).collect();
            !mine.is_empty() && mine.iter().all(|p| p.state != "working" && now_ms.saturating_sub(p.at) >= idle_ms)
        });
        if resting {
            out.push((path, here));
        }
    }
    out
}

/// What the merged shelf counts, one by one, for the app's window: each
/// worktree with its `repo` (the git folder, so each is fetched once) and the
/// workspace open in it (`ws` and `name`, null with none). An error when the
/// workspaces cannot be listed: an open one would look unused.
pub fn landed() -> Result<Vec<Value>, String> {
    let live = crew_core::workspaces::live_workspaces().ok_or("the app did not list its workspaces")?;
    let list = crew_core::landed::list_at(&crew_core::landed::list_path());
    let now = crew_core::history::now_ms();
    let text = std::fs::read_to_string(crate::tucked::file()).unwrap_or_default();
    let files = crew_core::status::all(&crate::state::state_dir());
    Ok(landed_of(&live, &list, &crate::tucked::levels(&text, now), now, hours(), &files, crate::tucked::root_of))
}

fn landed_of(live: &[Ws], list: &BTreeMap<String, Repo>, quiet: &HashMap<String, Quiet>, now_ms: u64, hours: f64, files: &[Pane], root: impl Fn(&str) -> String) -> Vec<Value> {
    let trees: Vec<Tree> = list.values().flat_map(|r| r.trees.clone()).collect();
    let of: HashMap<String, (&String, &Tree)> = list.iter().flat_map(|(k, r)| r.trees.iter().map(move |t| (crew_store::wskey(&t.path), (k, t)))).collect();
    let rooms: Vec<Room> = live.iter().map(|w| (w.id.clone(), w.cwd.clone())).collect();
    resting(&rooms, &trees, quiet, now_ms, hours, files, root)
        .into_iter()
        .filter_map(|(path, here)| {
            let (repo, t) = of.get(&path)?;
            let w = here.first().map(|i| &live[*i]);
            Some(json!({"path": path, "branch": t.branch, "pr": t.pr, "repo": repo, "ws": w.map(|w| &w.id), "name": w.map(|w| &w.title)}))
        })
        .collect()
}

/// `shelf`, from crew-sync's list and the person's store, as they are now.
pub fn shelf_live(rows: &mut [Value], files: &[Pane]) -> Value {
    let trees: Vec<Tree> = crew_core::landed::list_at(&crew_core::landed::list_path()).into_values().flat_map(|r| r.trees).collect();
    let now = crew_core::history::now_ms();
    let text = std::fs::read_to_string(crate::tucked::file()).unwrap_or_default();
    shelf(rows, &trees, &crate::tucked::levels(&text, now), now, hours(), files, crate::tucked::root_of)
}

/// A row put away (snoozed) or finished (settled): it stays out of the tallies.
pub fn away(r: &Value) -> bool {
    get(r, "tuck").as_str() == Some("snooze") || get(r, "settled").as_bool() == Some(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    const H: u64 = 3_600_000;

    fn pane(ws: &str, state: &str, at: u64) -> crew_core::status::Pane {
        let mut p = crew_core::status::Pane::new(ws, &format!("{ws}-s"));
        p.state = state.into();
        p.at = at;
        p
    }

    #[test]
    fn the_merged_shelf_holds_idle_landed_worktrees_the_person_has_not_put_away() {
        let d = std::env::temp_dir().join(format!("shelf-{}", std::process::id()));
        let names = ["bare", "settled", "card", "busy", "fresh", "hid", "nofile"];
        let tree = |n: &str| Tree { path: d.join(n).to_string_lossy().into_owned(), branch: n.into(), head: String::new(), pr: 1, url: String::new() };
        let mut trees: Vec<Tree> = names.iter().map(|n| tree(n)).collect();
        for t in &trees {
            std::fs::create_dir_all(&t.path).unwrap();
        }
        trees.extend([tree("gone"), tree("bare")]); // removed since, and listed twice
        let key = |n: &str| crew_store::wskey(&d.join(n).to_string_lossy());
        let now = 10 * H;
        let mut rows: Vec<Value> = names[1..].iter().map(|n| json!({"id": n, "cwd": format!("{}/sub", key(n))})).collect();
        rows[0]["settled"] = json!(true);
        rows.push(json!({"id": "other", "cwd": "/w/other", "settled": true}));
        let files = [pane("settled", "idle", now - 3 * H), pane("card", "idle", now - 3 * H), pane("busy", "working", now - 3 * H),
            pane("fresh", "idle", now - H), pane("hid", "idle", now - 3 * H), pane("other", "idle", now - 3 * H)];
        let text = json!({"entries": [{"path": key("hid"), "level": "mute"}]}).to_string();
        let root = |c: &str| c.trim_end_matches("/sub").to_string();
        let got = shelf(&mut rows, &trees, &crate::tucked::levels(&text, now), now, 2.0, &files, root);
        assert_eq!(got, json!({"n": 3, "none": 1}), "bare, settled and card");
        let on: Vec<&str> = rows.iter().filter(|r| r.get("merged").is_some()).filter_map(|r| r["id"].as_str()).collect();
        assert_eq!(on, ["settled"], "a card still on the board, and a settled row GitHub does not back, stay where they are");
        // The window lists the same three, each with its repo and workspace.
        let ws = |n: &str| Ws { id: n.into(), title: format!("{n} title"), cwd: format!("{}/sub", key(n)), ..Default::default() };
        let live: Vec<Ws> = names[1..].iter().map(|n| ws(n)).collect();
        let list = BTreeMap::from([("/r/.git".to_string(), Repo { at: 0.0, trees })]);
        let got = landed_of(&live, &list, &crate::tucked::levels(&text, now), now, 2.0, &files, root);
        let row = |n: &str, ws: Value, name: Value| json!({"path": key(n), "branch": n, "pr": 1, "repo": "/r/.git", "ws": ws, "name": name});
        let open = |n: &str| row(n, json!(n), json!(format!("{n} title")));
        assert_eq!(got, [row("bare", Value::Null, Value::Null), open("settled"), open("card")]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_merged_row_settles_once_its_panes_are_idle_long_enough() {
        let now = 10 * H;
        let mut rows = vec![
            json!({"id": "old", "kind": "done", "badge": "merged"}),
            json!({"id": "fresh", "kind": "done", "badge": "merged"}),
            json!({"id": "busy", "kind": "done", "badge": "merged"}),
            json!({"id": "nofile", "kind": "done", "badge": "merged"}),
            json!({"id": "plan", "kind": "done", "badge": "plan done"}),
            json!({"id": "edge", "kind": "done", "badge": "merged"}),
            json!({"id": "old", "kind": "done", "badge": "merged", "unanswered": true}),
        ];
        let panes = |ws: &str| match ws {
            "old" => vec![pane(ws, "idle", now - 3 * H), pane(ws, "idle", now - 5 * H)],
            "fresh" => vec![pane(ws, "idle", now - 5 * H), pane(ws, "idle", now - H)],
            "busy" => vec![pane(ws, "working", now - 5 * H)],
            "plan" => vec![pane(ws, "idle", now - 5 * H)],
            "edge" => vec![pane(ws, "idle", now - 2 * H)],
            _ => vec![],
        };
        mark(&mut rows, now, 2.0, panes);
        let got: Vec<_> = rows.iter().map(|r| r.get("settled").is_some()).collect();
        assert_eq!(got, vec![true, false, false, false, false, true, false]);
        assert!(away(&rows[0]) && !away(&rows[1]));
        assert!(away(&json!({"tuck": "snooze"})) && !away(&json!({"tuck": "mute"})));
    }
}
