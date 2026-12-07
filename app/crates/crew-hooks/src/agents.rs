//! Other harnesses' events onto crew's pane states:
//! `seamux crew-hook --agent agy <Event>` (agy's hooks, payload on stdin)
//! and `seamux crew-hook --agent opencode watch` (one watcher on OpenCode's
//! background service, for every OpenCode pane). Both write the pane file
//! Claude's hooks write, and print nothing: agy reads any output from a
//! PreToolUse hook as a denial.

use crate::events::{guard, read_payload, surface, Hook};
use crew_core::backend::{Backend, PaneRow};
use crew_core::status::{self, Pane};
use serde_json::Value;
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// What an event does to a pane.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Change {
    /// A turn started or went on: working, nothing waited on any more.
    Working,
    /// A tool started (agy): working, and the tool-start mark is touched.
    ToolStart,
    /// A tool ended (agy): working, and the tool-end mark is touched.
    ToolEnd,
    /// The agent waits on the person.
    NeedsInput,
    /// The turn is over.
    Idle,
}

/// agy's hook event to a change. Stop with `continuationActive` true goes on
/// working: agy carries on by itself.
pub fn agy_change(event: &str, payload: &Value) -> Option<Change> {
    match event {
        "SessionStart" | "PreInvocation" | "PostInvocation" => Some(Change::Working),
        "PreToolUse" => Some(Change::ToolStart),
        "PostToolUse" => Some(Change::ToolEnd),
        "Stop" if payload.get("continuationActive").and_then(Value::as_bool) == Some(true) => Some(Change::Working),
        "Stop" => Some(Change::Idle),
        _ => None,
    }
}

/// One OpenCode service event to (session id, change), for the events that
/// move a pane.
pub fn opencode_change(ev: &Value) -> Option<(String, Change)> {
    let sid = ev.get("data")?.get("sessionID")?.as_str()?.to_string();
    let c = match ev.get("type")?.as_str()? {
        "session.execution.started" | "permission.replied" => Change::Working,
        "permission.asked" => Change::NeedsInput,
        "session.execution.succeeded" | "session.execution.failed" => Change::Idle,
        _ => return None,
    };
    Some((sid, c))
}

/// The directory an OpenCode event happened in, when it says.
fn event_dir(ev: &Value) -> Option<String> {
    ev.get("location").and_then(|l| l.get("directory")).and_then(Value::as_str).map(str::to_string)
}

/// `provider/model` from a session.created event.
fn event_model(ev: &Value) -> Option<String> {
    let m = ev.get("data")?.get("model")?;
    Some(format!("{}/{}", m.get("providerID")?.as_str()?, m.get("id")?.as_str()?))
}

/// Apply `c` to `p`, as Claude's own hooks would for the same moment.
pub fn apply(p: &mut Pane, c: Change) {
    match c {
        Change::Working | Change::ToolStart | Change::ToolEnd => {
            p.state = "working".into();
            p.question = None;
            p.asked = None;
            p.review = false;
            p.bg_only = false;
        }
        Change::NeedsInput => p.state = "needs_input".into(),
        Change::Idle => {
            p.state = "idle".into();
            p.question = None;
        }
    }
}

fn now_ms() -> u64 {
    crew_core::history::now_ms()
}

fn history_word(c: Change) -> &'static str {
    match c {
        Change::NeedsInput => "needs_input",
        Change::Idle => "idle",
        _ => "working",
    }
}

/// `seamux crew-hook --agent <name> …`.
pub fn main(args: &[String]) -> i32 {
    match (args.first().map(String::as_str), args.get(1).map(String::as_str)) {
        (Some("agy"), Some(event)) => agy(event),
        (Some("opencode"), Some("watch")) => watch(),
        _ => 0,
    }
}

/// One agy hook: change the pane's file, touch its tool marks, print nothing.
fn agy(event: &str) -> i32 {
    let Some((ws, state)) = guard() else { return 0 };
    let payload = read_payload();
    let v: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
    let Some(c) = agy_change(event, &v) else { return 0 };
    let key = status::key(&ws, &surface()).to_string();
    let mark = match c {
        Change::ToolStart => Some(format!("act-{key}")),
        Change::ToolEnd => Some(format!("done-{key}")),
        _ => None,
    };
    if let Some(m) = mark {
        if state.is_dir() {
            let _ = std::fs::write(state.join(m), b"");
        }
    }
    let sid = v.get("conversationId").and_then(Value::as_str).unwrap_or("").to_string();
    let model = v.get("modelName").and_then(Value::as_str).filter(|m| !m.is_empty()).map(str::to_string);
    let mut h = Hook::new(ws, state, payload);
    if matches!(c, Change::NeedsInput | Change::Idle) || event == "SessionStart" {
        h.history(history_word(c), event);
    }
    h.settle_session(&sid, |p| {
        p.agent = Some("agy".into());
        if model.is_some() {
            p.model = model;
        }
        apply(p, c);
    });
    0
}

// ---------------------------------------------------------------- OpenCode ---

/// The pane an OpenCode session belongs to: the one whose file recorded the
/// session; else, for an event that names its directory, the one live
/// OpenCode pane there with no session yet, or the only OpenCode pane there.
/// `live` pairs each live pane with its file.
pub fn bind<'a>(live: &'a [(PaneRow, Pane)], sid: &str, dir: Option<&str>) -> Option<&'a Pane> {
    let opencode = |p: &Pane| p.agent.as_deref() == Some("opencode");
    if let Some((_, p)) = live.iter().find(|(_, p)| opencode(p) && p.session == sid) {
        return Some(p);
    }
    let dir = canon(dir?);
    let here: Vec<&Pane> = live.iter().filter(|(r, p)| opencode(p) && canon(&r.cwd) == dir).map(|(_, p)| p).collect();
    let fresh: Vec<&Pane> = here.iter().copied().filter(|p| p.session.is_empty()).collect();
    match (fresh.as_slice(), here.as_slice()) {
        ([one], _) | ([], [one]) => Some(one),
        _ => None,
    }
}

fn canon(p: &str) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p))
}

/// The live panes and their files: tmux's panes, each with the file its id keys.
fn live_panes(dir: &Path) -> Vec<(PaneRow, Pane)> {
    let rows = crew_core::backend::tmux::TmuxBackend::default().panes(None).unwrap_or_default();
    let files = status::all(dir);
    rows.into_iter()
        .filter_map(|r| {
            let f = files.iter().find(|p| p.key().eq_ignore_ascii_case(&r.id))?.clone();
            Some((r, f))
        })
        .collect()
}

/// The watcher's pid file: one watcher a machine (a cache folder).
fn pid_file(dir: &Path) -> PathBuf {
    dir.join("opencode-watch.pid")
}

/// Whether another live watcher holds the pid file.
fn another_watches(dir: &Path) -> bool {
    std::fs::read_to_string(pid_file(dir))
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .is_some_and(|pid| pid != std::process::id() as i64 && status::pid_alive(pid))
}

/// How long the watcher lives with no OpenCode pane left.
const IDLE_EXIT: Duration = Duration::from_secs(120);

/// Read OpenCode's event stream and move panes, until no OpenCode pane has
/// been live for IDLE_EXIT. The stream is restarted if it drops (the
/// service restarts, a sleep). Started detached by `seamux models mark`.
fn watch() -> i32 {
    let dir = status::pane_dir();
    let _ = std::fs::create_dir_all(&dir);
    if another_watches(&dir) {
        return 0;
    }
    let _ = std::fs::write(pid_file(&dir), std::process::id().to_string());
    let mut last_seen = Instant::now();
    loop {
        if another_watches(&dir) {
            return 0;
        }
        let any = live_panes(&dir).iter().any(|(_, p)| p.agent.as_deref() == Some("opencode"));
        if any {
            last_seen = Instant::now();
        } else if last_seen.elapsed() > IDLE_EXIT {
            break;
        }
        if any {
            stream(&dir);
        }
        std::thread::sleep(Duration::from_secs(5));
    }
    if !another_watches(&dir) {
        let _ = std::fs::remove_file(pid_file(&dir));
    }
    0
}

/// One run of `opencode api GET /api/event`, each event applied as it comes.
/// Returns when the stream ends, or once a minute passes with no OpenCode
/// pane live (checked between events; the service sends heartbeats).
fn stream(dir: &Path) {
    let child = std::process::Command::new("opencode")
        .args(["api", "GET", "/api/event"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn();
    let Ok(mut child) = child else { return };
    let Some(out) = child.stdout.take() else { return };
    let mut checked = Instant::now();
    for line in std::io::BufReader::new(out).lines() {
        let Ok(line) = line else { break };
        if let Some(data) = line.strip_prefix("data:") {
            if let Ok(ev) = serde_json::from_str::<Value>(data.trim()) {
                handle(dir, &ev);
            }
        }
        if checked.elapsed() > Duration::from_secs(60) {
            checked = Instant::now();
            if !live_panes(dir).iter().any(|(_, p)| p.agent.as_deref() == Some("opencode")) {
                break;
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// One event: bind a new session to its pane, or move the pane it names.
fn handle(dir: &Path, ev: &Value) {
    let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
    let change = opencode_change(ev);
    if ty != "session.created" && change.is_none() {
        return;
    }
    let Some(sid) = ev.get("data").and_then(|d| d.get("sessionID")).and_then(Value::as_str) else { return };
    let live = live_panes(dir);
    let Some(p) = bind(&live, sid, event_dir(ev).as_deref()) else { return };
    let (ws, surface) = (p.ws.clone(), p.surface.clone());
    let model = event_model(ev);
    let (_, after, _) = status::update(dir, &ws, &surface, sid, now_ms(), |p| {
        if model.is_some() {
            p.model = model;
        }
        if let Some((_, c)) = change {
            apply(p, c);
        }
    });
    if let Some((_, c)) = change {
        if c != Change::Working {
            crew_core::history::record(&ws, &surface, history_word(c), "opencode", ty);
        }
    }
    let lane = dir.join(format!("lane-{ws}"));
    match after.lane {
        status::Lane::Attention | status::Lane::Review => {
            let _ = std::fs::write(&lane, b"");
        }
        status::Lane::Auto => {
            let _ = std::fs::remove_file(&lane);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn agy_events_map_onto_crew_states() {
        let none = Value::Null;
        assert_eq!(agy_change("SessionStart", &none), Some(Change::Working));
        assert_eq!(agy_change("PreToolUse", &none), Some(Change::ToolStart));
        assert_eq!(agy_change("PostToolUse", &none), Some(Change::ToolEnd));
        assert_eq!(agy_change("Stop", &json!({"terminationReason": "NO_TOOL_CALL", "fullyIdle": true})), Some(Change::Idle));
        assert_eq!(agy_change("Stop", &json!({"continuationActive": true})), Some(Change::Working));
        assert_eq!(agy_change("Whatever", &none), None);
        let mut p = Pane::new("W", "P");
        p.question = Some(json!({}));
        apply(&mut p, Change::ToolStart);
        assert_eq!((p.state.as_str(), p.question.is_none()), ("working", true));
        apply(&mut p, Change::Idle);
        assert_eq!(p.state, "idle");
    }

    #[test]
    fn opencode_events_map_by_session() {
        let ev = |t: &str| json!({"type": t, "data": {"sessionID": "ses_1"}});
        assert_eq!(opencode_change(&ev("session.execution.started")), Some(("ses_1".into(), Change::Working)));
        assert_eq!(opencode_change(&ev("permission.asked")), Some(("ses_1".into(), Change::NeedsInput)));
        assert_eq!(opencode_change(&ev("permission.replied")), Some(("ses_1".into(), Change::Working)));
        assert_eq!(opencode_change(&ev("session.execution.succeeded")), Some(("ses_1".into(), Change::Idle)));
        assert_eq!(opencode_change(&ev("session.text.delta")), None);
        assert_eq!(opencode_change(&json!({"type": "permission.asked"})), None, "no session, no pane");
        let created = json!({"type": "session.created", "data": {"sessionID": "s", "model": {"id": "m-free", "providerID": "opencode"}}});
        assert_eq!(event_model(&created).as_deref(), Some("opencode/m-free"));
    }

    #[test]
    fn a_session_binds_to_its_pane_then_to_the_fresh_one_in_its_folder() {
        let d = std::env::temp_dir().join(format!("sx-agents-bind-{}", std::process::id()));
        let (a, b) = (d.join("a"), d.join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let row = |id: &str, cwd: &Path| PaneRow { id: id.into(), workspace: "W".into(), cwd: cwd.display().to_string(), label: String::new() };
        let pane = |id: &str, agent: &str, sid: &str| {
            let mut p = Pane::new("W", id);
            p.agent = Some(agent.into());
            p.session = sid.into();
            p
        };
        let live = vec![
            (row("P1", &a), pane("P1", "opencode", "ses_old")),
            (row("P2", &a), pane("P2", "opencode", "")),
            (row("P3", &b), pane("P3", "claude", "")),
            (row("P4", &b), pane("P4", "opencode", "ses_b")),
        ];
        let id = |p: Option<&Pane>| p.map(|p| p.surface.clone());
        assert_eq!(id(bind(&live, "ses_old", None)), Some("P1".into()), "by the recorded session");
        assert_eq!(id(bind(&live, "ses_new", Some(&a.display().to_string()))), Some("P2".into()), "the fresh pane in that folder");
        assert_eq!(id(bind(&live, "ses_b2", Some(&b.display().to_string()))), Some("P4".into()), "the only OpenCode pane there: a new session in it");
        assert_eq!(bind(&live, "ses_x", None), None, "no folder, no guess");
        let crowded = vec![(row("P1", &a), pane("P1", "opencode", "s1")), (row("P2", &a), pane("P2", "opencode", "s2"))];
        assert_eq!(bind(&crowded, "s3", Some(&a.display().to_string())), None, "two busy panes: no guess");
        let _ = std::fs::remove_dir_all(&d);
    }
}
