//! The board's state built end to end on the tmux backend, the way the app
//! runs it: the registry's workspaces and panes (each live pane a real tmux
//! session on the registry's own socket), crew's pane files, the rows ranked,
//! and the click table in the state directory. The tmux twin of
//! state_fakecmux.rs, in temporary folders: never the person's registry,
//! server or caches.
//!
//! One test function: the environment is process-wide, and the board's
//! backend is picked once per process.

use std::path::PathBuf;

use crew_core::backend::tmux::{tmux, TmuxBackend};
use serde_json::{json, Value};

/// The tmux server and the folders gone when the test ends, however it ends.
struct Machine(PathBuf, String);
impl Drop for Machine {
    fn drop(&mut self) {
        let _ = tmux(&self.1, &["kill-server"]);
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn state_through_the_tmux_registry() {
    let have = std::process::Command::new(crew_core::tmuxutil::tmux_bin()).arg("-V").output().is_ok_and(|o| o.status.success());
    if !have {
        assert!(std::env::var("SEAMUX_REQUIRE_TMUX").is_err(), "tmux is not installed and SEAMUX_REQUIRE_TMUX is set");
        eprintln!("skipped: no tmux");
        return;
    }
    // Short: a unix socket's path has a length limit.
    let dir = PathBuf::from(format!("/tmp/sx-bstate-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let home = dir.join("home");
    let wt = dir.join("wt");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&wt).unwrap();
    // This process is the tmux backend, in its own folders, whatever
    // terminal runs the tests (one in the app's tmux passes its own ids on).
    for k in ["SEAMUX_PANE_ID", "SEAMUX_WORKSPACE_ID", "TMUX", "TMUX_PANE", "XDG_CACHE_HOME"] {
        std::env::remove_var(k);
    }
    std::env::set_var("SEAMUX_BACKEND", "tmux");
    std::env::set_var("XDG_STATE_HOME", dir.join("state"));
    std::env::set_var("HOME", &home);
    std::env::set_var("CREW_COSTS_TTL", "0");
    std::env::set_var("PATH", "/usr/bin:/bin"); // no ccusage, no node: costs and plans come back empty

    let b = TmuxBackend::default();
    assert!(b.dir().starts_with(&dir), "{:?}: never the person's own registry", b.dir());
    std::fs::create_dir_all(b.dir()).unwrap();
    let m = Machine(dir.clone(), b.socket());
    let w = wt.to_string_lossy().into_owned();

    // W-1 runs two Claudes and a third pane no hook has written for; W-2 is
    // merged and untitled; W-3 is quiet, its one pane a record whose session
    // ended outside the app.
    let pane = |id: &str, ws: &str| json!({"id": id, "ws": ws, "session": format!("seamux-{id}"), "cwd": w, "created": 1});
    std::fs::write(
        b.dir().join("workspaces.json"),
        json!({"version": 1,
            "workspaces": [
                {"id": "W-1", "title": "busy", "cwd": w, "created": 1, "description": "ci:pass",
                 "pr": {"n": 41, "state": "OPEN", "url": "https://github.com/o/r/pull/41"},
                 "todo": [{"text": "Port the writer", "state": "in-progress"}]},
                {"id": "W-2", "title": "", "cwd": "/nowhere", "created": 1, "description": "gone:merged"},
                {"id": "W-3", "title": "still", "cwd": w, "created": 1},
            ],
            "panes": [pane("S-A", "W-1"), pane("S-B", "W-1"), pane("S-T", "W-1"), pane("S-GONE", "W-3")]})
        .to_string(),
    )
    .unwrap();
    for p in ["S-A", "S-B", "S-T"] {
        let o = tmux(&m.1, &["new-session", "-d", "-s", &format!("seamux-{p}"), "-c", &w, "sleep 600"]).unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    }
    let files = crew_board::state::state_dir();
    assert!(files.starts_with(&home), "{files:?}");
    let now = crew_core::history::now_ms();
    crew_core::status::update(&files, "W-1", "S-A", "s-a", now, |x| x.state = "idle".into());
    crew_core::status::update(&files, "W-1", "S-B", "s-b", now, |x| x.state = "working".into());

    let o = crew_board::state::Opts { screens: false, fast: false, selected: None, fixture: None, fixture_panes: None };
    let d = crew_board::state::build(&o);
    let rows = d["rows"].as_array().unwrap();
    let ids: Vec<&str> = rows.iter().map(|r| r["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["W-1", "W-2", "W-3"], "working, then merged, then quiet: {d}");
    assert_eq!(rows[0]["kind"], "running");
    assert_eq!(rows[0]["badge"], "working");
    assert_eq!(rows[0]["pr_url"], "https://github.com/o/r/pull/41", "the PR crew-sync left in the registry");
    assert_eq!(rows[0]["todo"], json!([{"text": "Port the writer", "state": "in-progress"}]), "the task list crew-sync left");
    assert!(rows[2].get("todo").is_none(), "a workspace with none carries none");
    assert_eq!(rows[1]["kind"], "done");
    assert_eq!(rows[1]["name"], "W-2", "an untitled workspace is named after its id");
    assert_eq!(rows[2]["kind"], "quiet");
    assert_eq!(rows[2]["chips"], json!(["jump", "archive", "wake"]));
    let panes: Vec<(&str, &str)> = rows[0]["panes"].as_array().unwrap().iter()
        .map(|p| (p["surface"].as_str().unwrap(), p["state"].as_str().unwrap()))
        .collect();
    assert_eq!(panes, [("S-B", "working"), ("S-A", "idle"), ("S-T", "idle")], "the working Claude first: {d}");
    assert!(rows[1].get("panes").is_none(), "no pane in W-2");
    assert!(rows[2].get("panes").is_none(), "W-3's ended pane lists nowhere: {d}");
    assert_eq!(d["stale"], false);
    assert_eq!(d["src"], "0 plans");

    // The ended pane went from the registry when it was read; the live ones stayed.
    let reg: Value = serde_json::from_str(&std::fs::read_to_string(b.dir().join("workspaces.json")).unwrap()).unwrap();
    let kept: Vec<&str> = reg["panes"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect();
    assert_eq!(kept, ["S-A", "S-B", "S-T"], "{reg}");

    // A fast pass reads the same registry and agrees.
    let fast = crew_board::state::build(&crew_board::state::Opts { fast: true, ..o });
    assert_eq!(fast["rows"], d["rows"]);

    // A workspace's pane that asks puts it on top.
    crew_core::status::update(&files, "W-1", "S-A", "s-a", crew_core::history::now_ms(), |x| x.state = "needs_input".into());
    let asked = crew_board::state::build(&crew_board::state::Opts { screens: false, fast: false, selected: None, fixture: None, fixture_panes: None });
    let r0 = &asked["rows"][0];
    assert_eq!((r0["id"].as_str(), r0["kind"].as_str()), (Some("W-1"), Some("attend")), "{asked}");
    assert_eq!((r0["panes"][0]["surface"].as_str(), r0["panes"][0]["state"].as_str()), (Some("S-A"), Some("needs_input")), "{asked}");

    // The click table, as crew-board-intent reads it: on tmux a row's ref is its id.
    crew_board::state::write_targets(&d);
    let t: Value = serde_json::from_str(&std::fs::read_to_string(crew_board::state::targets_file()).unwrap()).unwrap();
    assert_eq!(t["W-1"]["ref"], "W-1");
    assert_eq!(t["W-1"]["pr_url"], "https://github.com/o/r/pull/41");
    assert_eq!(t["W-1"]["panes"].as_array().unwrap().len(), 3, "a click on any listed pane is honoured");
    assert_eq!(t["W-1"].as_object().unwrap().keys().collect::<Vec<_>>(),
               ["id", "ref", "cwd", "pr_url", "slug", "name", "issue_url", "panes"]);
    drop(m);
}
