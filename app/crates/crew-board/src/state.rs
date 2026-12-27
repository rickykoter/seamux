//! The board's state: gather, rank, and the notification log's last hours (crew/board/crew-board).
//!
//!   seamux crew-board state [--json] [--fast] [--screens] [--selected ID]
//!   seamux crew-board state --json --fixture FILE   rank {plans, workspaces} from a file
//!                                                   (+ current, pane_files: the cards' panes)
//!   seamux crew-board write-targets [FILE]          the click table from a state
//!
//!   seamux crew-board open | usage                  the served /board or /usage page
//!
//! The board is the page the intent server serves at /board, live on its
//! own: `open` and `usage` open the served pages in the browser.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crew_core::{py, pyjson};

use crate::pyval::{get, py_str, truthy};
use crate::rank;

/// What crew-board prints for an unknown subcommand.
const DOC: &str = "crew-board — the agent board: who needs you, ranked.\n\n    crew-board open            open the served board (/board) in the browser\n    crew-board usage           open the spend dashboard (/usage) in the browser\n    crew-board state [--json]  the ranked state\n\n    crew-board state --json --fixture FILE   rank {\"plans\", \"workspaces\"} from FILE\n    crew-board write-targets [FILE]          the click table from a state (stdin if no FILE)\n\nThe last two are for probes: they let a probe drive the ranking and the click\ntable through the command line.\n\nThe board is served live by crew-board-intent, a loopback HTTP server: the regatta\napp's Board tab frames it. A click carries only (row id, action); crew-board-intent\nresolves the target from the snapshot write_targets() leaves behind.\n\nWhimsy carry-over: the four row states are whimsy's shader events -- EV_ATTEND,\nEV_RUNNING, EV_FAILURE (wilt), EV_SUCCESS (ripple) -- with its Everforest constants and,\nmost importantly, its principle: nothing animates unless something is happening. The\ncat in the header states the same thing in one word, the ranking animates when it\nactually changes, and a board with nothing on it is completely still.";

pub fn state_dir() -> PathBuf {
    py::home().join(".cache").join("cmux-crew")
}

pub fn targets_file() -> PathBuf {
    state_dir().join("board-targets.json")
}

/// The workspace's root: pin (crew-core's worktree), if it has one.
fn pin_of(w: &Value) -> Option<String> {
    crew_core::worktree::root_of(get(w, "description").as_str().unwrap_or("")).filter(|r| std::path::Path::new(r).is_dir())
}

/// How long a folder's git state is kept: a build runs on every pane-file
/// write, and `git status` in each worktree was most of what one cost. A build
/// that reused any says so (took_kept_git), and the feed builds again once it
/// has aged: the edits of a turn that just ended show within this long.
pub const GIT_KEEP: Duration = Duration::from_secs(10);

static KEPT_GIT_USED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Whether a build reused kept git state since this was last asked.
pub fn took_kept_git() -> bool {
    KEPT_GIT_USED.swap(false, std::sync::atomic::Ordering::Relaxed)
}

/// git_state, kept per folder for GIT_KEEP in this process.
fn git_state(dir: &str) -> (String, bool) {
    type Kept = HashMap<String, (std::time::Instant, (String, bool))>;
    static KEPT: Mutex<Option<Kept>> = Mutex::new(None);
    let lock = || KEPT.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((at, st)) = lock().as_ref().and_then(|m| m.get(dir)) {
        if at.elapsed() < GIT_KEEP {
            KEPT_GIT_USED.store(true, std::sync::atomic::Ordering::Relaxed);
            return st.clone();
        }
    }
    let st = git_state_now(dir);
    let mut kept = lock();
    let m = kept.get_or_insert_with(HashMap::new);
    m.retain(|_, (at, _)| at.elapsed() < GIT_KEEP);
    m.insert(dir.to_string(), (std::time::Instant::now(), st.clone()));
    st
}

/// `git branch --show-current` ("none" when detached or not a repo) and
/// whether `git status --porcelain` lists anything, in `dir`.
fn git_state_now(dir: &str) -> (String, bool) {
    let run = |args: &[&str]| {
        std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    };
    // The branch from git's own files (crew_core::githead); only the dirty
    // mark needs git, and only inside a checkout.
    let Some(top) = crew_core::githead::toplevel(std::path::Path::new(dir)) else { return ("none".into(), false) };
    let branch = Some(crew_core::githead::branch(&top)).filter(|b| !b.is_empty()).unwrap_or_else(|| "none".into());
    let dirty = run(&["status", "--porcelain"]).is_some_and(|s| !s.is_empty());
    (branch, dirty)
}

// ------------------------------------------------------------------ gather

/// deep-plan's tracked plans, keyed by worktree root. Works with the backend down.
pub fn plans() -> Map<String, Value> {
    let node = crate::act::node().unwrap_or_else(|| "node".into());
    crew_core::plan_rows::rows(&node).map(by_root).unwrap_or_default()
}

fn by_root(rows: Vec<Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for p in rows {
        if truthy(get(&p, "root")) {
            out.insert(py_str(get(&p, "root")), p);
        }
    }
    out
}

static SLUGS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

/// "owner/repo" for a worktree, from its git remote. Cached per process.
pub fn remote_slug(cwd: &str) -> String {
    if cwd.is_empty() || !std::path::Path::new(cwd).is_dir() {
        return String::new();
    }
    if let Some(s) = SLUGS.lock().unwrap().get_or_insert_with(HashMap::new).get(cwd) {
        return s.clone();
    }
    let (ok, out) = crate::spawn::run("git", &["-C", cwd, "remote", "get-url", "origin"], Duration::from_secs(5));
    let mut slug = String::new();
    if ok && !out.is_empty() {
        let mut u = out.trim().to_string();
        if u.starts_with("git@") {
            u = u.split_once(':').map(|(_, r)| r.to_string()).unwrap_or(u);
        } else if let Some((_, rest)) = u.split_once("://") {
            u = rest.split_once('/').map(|(_, r)| r.to_string()).unwrap_or_else(|| rest.to_string());
        }
        slug = u.strip_suffix(".git").unwrap_or(&u).trim_matches('/').to_string();
    }
    SLUGS.lock().unwrap().get_or_insert_with(HashMap::new).insert(cwd.to_string(), slug.clone());
    slug
}

/// How many log entries the footer lists at most.
pub const NOTES_CAP: usize = 30;

/// The notification log's last RECENT_HOURS, newest first, for the footer.
pub fn notes() -> Value {
    use crew_core::notifications as n;
    let v = n::recent(&n::dir(), crew_core::history::now_ms(), n::RECENT_HOURS, NOTES_CAP);
    Value::Array(v.iter().map(n::Entry::to_json).collect())
}

fn save_json(path: &Path, v: &Value) {
    let _ = std::fs::create_dir_all(state_dir());
    let _ = py::write_atomic(path, pyjson::dumps(v).as_bytes());
}

fn s_or(v: &Value, default: Value) -> Value {
    if truthy(v) { v.clone() } else { default }
}

/// The rows for the tmux backend's workspaces: its registry, each folder's
/// git state and commits, crew-sync's facts for the chips, and the colour
/// crew-color registered for the worktree.
/// What crew-sync last published for a tmux workspace: its description
/// tokens and its pull request ({n, state, url}, or null).
pub type Facts = HashMap<String, (String, Value)>;

pub fn tmux_rows(
    rows: &[crew_core::backend::WorkspaceRow],
    live: &[crew_core::backend::PaneRow],
    forced: Option<&str>,
    pane: &dyn Fn(&str) -> Option<crew_core::status::Pane>,
    facts: &Facts,
    color: &dyn Fn(&str) -> Option<String>,
) -> Vec<Value> {
    rows.iter()
        .map(|w| {
            let (branch, dirty) = if w.cwd.is_empty() { ("none".to_string(), false) } else { git_state(&w.cwd) };
            let mine: Vec<&crew_core::backend::PaneRow> = live.iter().filter(|p| p.workspace.eq_ignore_ascii_case(&w.id)).collect();
            // The phase: token comes from the panes' own files, rolled up as
            // the hook rolls them up.
            let panes: Vec<crew_core::status::Pane> = mine.iter().filter_map(|p| pane(&p.id)).collect();
            let rolled = crew_core::status::rollup_of(&panes);
            let phase = rolled.phase();
            // Working is what the panes' files say, not that a pane is open:
            // a shell or a finished Claude is no work.
            let running = rolled.state == "working";
            // crew-sync's tokens (CI, review, Jira, plan), with the phase
            // always the panes' own: a synced one is as old as the last sync.
            let (synced, pr) = facts.get(&w.id.to_ascii_uppercase()).cloned().unwrap_or_default();
            let desc = synced
                .split_whitespace()
                .filter(|t| !t.starts_with("phase:"))
                .map(String::from)
                .chain((!phase.is_empty()).then(|| format!("phase:{phase}")))
                .collect::<Vec<_>>()
                .join(" ");
            let pr_n = match pr.get("n") {
                Some(Value::Number(n)) => n.to_string(),
                Some(Value::String(n)) if !n.is_empty() => n.clone(),
                _ => "none".to_string(),
            };
            let pr_str = |k: &str| pr.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            // The colour crew-color gave the worktree, keyed by its root (the
            // root: pin, else its folder, or the worktree that folder sits in:
            // colors::peek_within); none when it gave none.
            let color = if w.cwd.is_empty() { String::new() } else {
                color(&crew_core::worktree::root_or(&synced, &w.cwd)).unwrap_or_default()
            };
            json!({
                "id": w.id, "ref": w.id, "title": if w.title.is_empty() { w.id.clone() } else { w.title.clone() },
                "cwd": w.cwd, "desc": desc, "branch": branch, "pr": pr_n, "dirty": dirty, "running": running,
                "raw": "", "color": color, "selected": forced.is_some_and(|f| f.eq_ignore_ascii_case(&w.id)),
                "pr_state": pr_str("state").to_ascii_lowercase(), "pr_url": pr_str("url"),
            })
        })
        .collect()
}

/// [{id, title, cwd, desc, running, branch, pr, ...}] from the app's tmux
/// registry. Empty when it lists none. `fast` asked to reuse cached rows; a
/// registry read is cheap, so it changes nothing here.
pub fn workspaces(_fast: bool, forced: Option<&str>) -> Vec<Value> {
    let b = crate::backend::tmux();
    let rows = b.workspaces().unwrap_or_default();
    let live = b.panes(None).unwrap_or_default();
    let dir = state_dir();
    let facts: Facts = crew_core::backend::tmux::TmuxBackend::default()
        .facts()
        .unwrap_or_default()
        .into_iter()
        .map(|(id, d, pr)| (id.to_ascii_uppercase(), (d, pr)))
        .collect();
    let mut out = tmux_rows(&rows, &live, forced, &|p| crew_core::status::read(&dir, p), &facts, &crew_core::colors::peek_within);
    // The speaking session's task list, as crew-sync last wrote it.
    let todos = crew_core::backend::tmux::TmuxBackend::default().todos().unwrap_or_default();
    for r in out.iter_mut() {
        let id = r.get("id").and_then(Value::as_str).unwrap_or("").to_ascii_uppercase();
        if let (Some(t), Some(o)) = (todos.get(&id), r.as_object_mut()) {
            o.insert("todo".into(), t.clone());
        }
    }
    out
}

/// The last non-empty thing the agent said: the workspace's first pane, read
/// through tmux; one read per workspace, so opt-in.
pub fn last_line(ws_id: &str) -> String {
    use crate::ask::Runner;
    let pane = crate::backend::tmux().panes(Some(ws_id)).ok().and_then(|p| p.into_iter().next());
    let (ok, out) = match pane.and_then(|p| crate::ask::Tmux::for_pane(&p.id).map(|t| (p.id, t))) {
        Some((id, t)) => {
            let (rc, text) = t.run(&["read-screen", "--surface", &id, "--lines", "4"]);
            (rc == 0, text)
        }
        None => (false, String::new()),
    };
    if !ok {
        return String::new();
    }
    for l in py::splitlines(&out).into_iter().rev() {
        let s = l.trim();
        let furniture = ["╭", "│", "╰", "▐", ">", "?"].iter().any(|p| s.starts_with(p));
        if !s.is_empty() && !furniture && s.chars().count() > 8 {
            return s.chars().take(180).collect();
        }
    }
    String::new()
}

// ------------------------------------------------------------------- build

fn local_hms() -> String {
    // SAFETY: localtime_r writes only into the tm we hand it.
    unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        format!("{:02}:{:02}:{:02}", tm.tm_hour, tm.tm_min, tm.tm_sec)
    }
}

/// Options parsed from the argument list, as the Python reads sys.argv.
pub struct Opts {
    pub screens: bool,
    pub fast: bool,
    pub selected: Option<String>,
    pub fixture: Option<(Map<String, Value>, Vec<Value>)>,
    /// A fixture's panes: a current.list result and crew's pane files. Rows
    /// from a fixture list panes only when it has them.
    pub fixture_panes: Option<(Vec<LivePane>, Vec<crew_core::status::Pane>)>,
}

/// A fixture's `current` (a current.list result) and `pane_files` (crew's
/// pane files, as written), when it has either.
pub fn load_fixture_panes(path: &str) -> Option<(Vec<LivePane>, Vec<crew_core::status::Pane>)> {
    let fx: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    if fx.get("current").is_none() && fx.get("pane_files").is_none() {
        return None;
    }
    let files = get(&fx, "pane_files").as_array().into_iter().flatten().filter_map(crew_core::status::Pane::from_json).collect();
    Some((live_panes_of(get(&fx, "current")), files))
}

/// `{"plans": {root: plan} or [plan], "workspaces": [...]}` from a file.
pub fn load_fixture(path: &str) -> Result<(Map<String, Value>, Vec<Value>), String> {
    let fx: Value = std::fs::read_to_string(path)
        .map_err(|e| py::os_error(&e, std::path::Path::new(path)))
        .and_then(|s| serde_json::from_str(&s).map_err(|e| format!("{path}: {e}")))?;
    let ps = s_or(get(&fx, "plans"), json!({}));
    let plans = match ps {
        Value::Array(a) => by_root(a),
        Value::Object(o) => o,
        _ => Map::new(),
    };
    let wss = s_or(get(&fx, "workspaces"), json!([])).as_array().cloned().unwrap_or_default();
    Ok((plans, wss))
}

/// A running terminal pane, as a current.list result describes it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LivePane {
    pub ws: String,
    pub surface: String,
    pub cwd: String,
    /// The pane's title: what the terminal says it is running.
    pub label: String,
    /// The agent seen in the pane (`claude`, ...), if any.
    pub agent: Option<String>,
    /// That agent's state as the list reports it (`unknown` when it gets no
    /// lifecycle hooks from the agent).
    pub state: String,
    /// What its launch marked: the model, the models profile, and whether
    /// it runs ungated in a plan's root.
    pub model: Option<String>,
    pub profile: Option<String>,
    pub ungated: bool,
}

/// The running terminal panes in a current.list result, in its order.
pub fn live_panes_of(v: &Value) -> Vec<LivePane> {
    let sv = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    get(v, "items")
        .as_array()
        .into_iter()
        .flatten()
        .filter(|i| sv(i, "kind") == "terminal" && sv(i, "lifecycle") == "running")
        .filter_map(|i| {
            let p = i.get("projections")?.as_array()?.first()?;
            let agent = i.get("agents").and_then(Value::as_array).and_then(|a| a.first());
            Some(LivePane {
                ws: sv(p, "workspace_id"),
                surface: sv(p, "panel_id"),
                cwd: sv(i, "cwd"),
                label: sv(i, "label"),
                agent: agent.map(|a| sv(a, "kind")).filter(|k| !k.is_empty()),
                state: agent.map(|a| sv(a, "state")).unwrap_or_default(),
                model: agent.map(|a| sv(a, "model")).filter(|k| !k.is_empty()),
                profile: agent.map(|a| sv(a, "profile")).filter(|k| !k.is_empty()),
                ungated: agent.and_then(|a| a.get("ungated")).and_then(Value::as_bool).unwrap_or(false),
            })
        })
        .filter(|p| !p.surface.is_empty())
        .collect()
}

/// Every running terminal pane on the app's tmux; empty when it lists none.
fn live_panes() -> Vec<LivePane> {
    let panes = crate::backend::tmux().panes(None).unwrap_or_default();
    // Pane files live where the hooks and `seamux models mark` write them
    // (status::pane_dir, which honors XDG_CACHE_HOME), not in state_dir.
    let dir = crew_core::status::pane_dir();
    live_panes_of(&crew_core::backend::current_list_with(&panes, &|p| crew_core::backend::pane_agent(&dir, p)))
}

/// A pane row's model, profile (with its slot map) and ungated mark.
fn mark_vendor(m: &mut Value, p: &LivePane) {
    if let Some(x) = &p.model {
        m["model"] = json!(x);
    }
    if let Some(x) = &p.profile {
        m["profile"] = json!(x);
        let dir = (!p.cwd.is_empty()).then(|| std::path::Path::new(&p.cwd));
        if let Some(s) = crew_core::harness::slot_line(dir, x).filter(|s| !s.is_empty()) {
            m["slots"] = json!(s);
        }
    }
    if p.ungated {
        m["ungated"] = json!(true);
    }
}

/// Each workspace's panes, as its card lists them. A row gets `panes`, one
/// entry per running terminal in its workspace:
///
/// ```text
/// {"surface", "kind": "claude"|<agent>|"term", "state", "since": ms|0,
///  "asked": bool, "what": <title>, "plan": <slug>?, "outside": true?,
///  "model": <name>?, "profile": <name>?, "slots": "opus → x, ..."?,
///  "ungated": true?}
/// ```
///
/// An agent's model, profile and ungated mark are what its launch wrote to
/// its pane file; `slots` is the profile's slot map, for the tooltip.
///
/// A pane's state is what crew's hooks last wrote for it (`files`, the same
/// pane files the card's roll-up reads), else what the pane list says, else `shell`
/// for a terminal with no agent. `since` is when the hooks last wrote, so
/// "waiting 4m" means four minutes since the pane asked. Agents come first,
/// the one that needs you on top, then terminals in the list's order.
///
/// Without a pane list (`live` empty) a row lists only its open plans'
/// owner panes, with no state. A row with no panes gets no `panes` key.
pub fn mark_panes(rows: &mut [Value], plans: &Map<String, Value>, wss: &[Value], live: &[LivePane], files: &[crew_core::status::Pane]) {
    let same = |a: &str, b: &str| a.eq_ignore_ascii_case(b);
    let pins: std::collections::HashMap<String, String> =
        wss.iter().filter_map(|w| Some((py_str(get(w, "id")).to_uppercase(), pin_of(w)?))).collect();
    let real = |p: &str| std::fs::canonicalize(p).map(|x| x.to_string_lossy().into_owned()).unwrap_or_else(|_| p.to_string());
    // Open plans' owner panes: (workspace, surface, slug).
    let owners: Vec<(String, String, String)> = plans
        .values()
        .filter(|p| !matches!(get(p, "phase").as_str().unwrap_or(""), "done" | "closed"))
        .filter_map(|p| {
            let o = get(p, "owner");
            let (ws, surface) = (get(o, "workspace").as_str()?, get(o, "surface").as_str()?);
            (!surface.is_empty()).then(|| (ws.to_string(), surface.to_string(), py_str(get(p, "slug"))))
        })
        .collect();
    // A pane's surface is unique, so its plans are found by surface alone.
    let slugs = |surface: &str| -> Option<String> {
        let mut s: Vec<&str> = owners.iter().filter(|(_, x, _)| same(x, surface)).map(|(_, _, g)| g.as_str()).collect();
        s.sort();
        (!s.is_empty()).then(|| s.join(", "))
    };
    for r in rows.iter_mut() {
        let id = py_str(get(r, "id"));
        if id.is_empty() {
            continue;
        }
        let mut out: Vec<(usize, Value)> = Vec::new();
        if live.is_empty() {
            for (_, surface, _) in owners.iter().filter(|(w, _, _)| same(w, &id)) {
                if out.iter().any(|(_, v)| same(v["surface"].as_str().unwrap_or(""), surface)) {
                    continue;
                }
                let mut m = json!({"surface": surface, "kind": "claude", "state": "", "since": 0, "asked": false, "what": ""});
                if let Some(s) = slugs(surface) {
                    m["plan"] = json!(s);
                }
                out.push((0, m));
            }
        }
        // The pin as a real path: a symlinked spelling of the tree is inside.
        let pin = pins.get(&id.to_uppercase()).map(|p| real(p.trim_end_matches('/')).trim_end_matches('/').to_string());
        for p in live.iter().filter(|p| same(&p.ws, &id)) {
            // A pane whose hooks say its Claude ended is a terminal again,
            // unless the pane list still sees an agent there.
            let file = files.iter().find(|f| same(&f.surface, &p.surface));
            let (kind, state, since, asked) = match (file, &p.agent) {
                (Some(f), _) if f.state != "ended" => {
                    (p.agent.clone().unwrap_or_else(|| "claude".into()), f.state.clone(), f.at, f.asked.is_some())
                }
                (_, Some(a)) => (a.clone(), if p.state == "unknown" { String::new() } else { p.state.clone() }, 0, false),
                _ => ("term".to_string(), "shell".to_string(), 0, false),
            };
            let mut m = json!({"surface": p.surface, "kind": kind, "state": state, "since": since, "asked": asked, "what": p.label});
            if kind != "term" {
                mark_vendor(&mut m, p);
            }
            if let Some(s) = slugs(&p.surface) {
                m["plan"] = json!(s);
            }
            if let Some(pin) = &pin {
                let c = real(&p.cwd);
                let inside = c == *pin || c.starts_with(&format!("{pin}/"));
                if !p.cwd.is_empty() && !inside {
                    m["outside"] = json!(true);
                }
            }
            // needs_input, or asked, first; then working, idle, ended; terminals last.
            let rank = if kind == "term" {
                9
            } else if asked {
                0
            } else {
                crew_core::status::RANK.iter().position(|x| *x == state).unwrap_or(4)
            };
            out.push((rank, m));
        }
        out.sort_by_key(|(k, _)| *k);
        if !out.is_empty() {
            if let Some(m) = r.as_object_mut() {
                m.insert("panes".into(), Value::Array(out.into_iter().map(|(_, v)| v).collect()));
            }
        }
    }
}

// ---- limit stops ------------------------------------------------------------
// A pane a usage limit stopped (crew-hooks' stopfail) carries `limited` in its
// file. Its row says so, and whether the app will resume it at the reset
// (seamux-app's resume.json). Only you can restart an unarmed one, so its row
// is lifted to the attend tier; an armed one restarts itself and keeps its
// place. This runs after ranking, as the tuck marks do, so the Python board's
// parity never sees it.

/// ~/.claude/crew/resume.json (CREW_DURABLE_DIR overrides), as seamux-app's
/// resume.rs keeps it. The board only reads it.
pub fn resume_file() -> PathBuf {
    PathBuf::from(crew_store::Paths::from_env().crew_home).join("resume.json")
}

/// The armed worktree roots in resume.json's text.
pub fn armed_roots(text: &str) -> std::collections::HashSet<String> {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return Default::default() };
    v.get("entries").and_then(Value::as_array).into_iter().flatten()
        .filter_map(|e| e.get("path")?.as_str().map(String::from)).collect()
}


/// The worktree a cwd is in, keyed as seamux-app's tuck::root_of keys it:
/// git's top level (else the cwd), through crew_store::wskey. Read from
/// git's own files each call (crew_core::githead), nothing kept.
fn worktree_root(cwd: &str) -> String {
    crew_store::wskey(&crew_core::githead::toplevel(std::path::Path::new(cwd)).map(|t| t.to_string_lossy().into_owned()).unwrap_or_else(|| cwd.to_string()))
}

/// Whether the app tries a stop again by itself, armed or not: an API
/// error that passes (an overload, a server fault, a dropped connection).
pub fn retries(l: &crew_core::status::Limited) -> bool {
    crew_core::status::RETRY_ERRORS.contains(&l.error.as_str())
}

/// The newest limit stop in a workspace's pane files: a pane still stopped
/// (idle, its limit not cleared by a prompt or a tool use).
fn limit_of<'a>(files: &'a [crew_core::status::Pane], ws: &str) -> Option<&'a crew_core::status::Limited> {
    files.iter()
        .filter(|f| f.ws.eq_ignore_ascii_case(ws) && f.state == "idle")
        .filter_map(|f| f.limited.as_ref())
        .max_by_key(|l| l.at)
}

/// Each row whose workspace a limit stopped gets `limited` ({error, window,
/// label, resets_at, next_try, tries, usage, gave_up}) and `armed`; with `any_armed`
/// (resume.json names a worktree) every row with a cwd gets `armed`, which
/// the ⋯ menu labels itself from. An unarmed stopped row is
/// lifted to attend, its jump first, and the rows re-sorted by tier with
/// families regrouped, so a lifted workstream moves its family card rather
/// than leaving it. `armed` says whether a cwd's worktree is armed; `usage`
/// is usage billing (crew-board's billing_mode). With no limit stop the
/// lists come back untouched.
pub fn mark_limits(rows: Vec<Value>, quiet: Vec<Value>, files: &[crew_core::status::Pane],
                   any_armed: bool, armed: &dyn Fn(&str) -> bool, usage: bool) -> (Vec<Value>, Vec<Value>) {
    if !any_armed && !files.iter().any(|f| f.limited.is_some()) {
        return (rows, quiet);
    }
    let mut lifted = false;
    let mut mark = |r: &mut Value| {
        let cwd = py_str(get(r, "cwd"));
        let on = any_armed && !cwd.is_empty() && armed(&cwd);
        if on {
            if let Some(o) = r.as_object_mut() {
                o.insert("armed".into(), json!(true));
            }
        }
        let Some(l) = limit_of(files, &py_str(get(r, "id"))) else { return };
        let api = crew_core::status::API_ERRORS.contains(&l.error.as_str());
        // An error the app retries by itself waits for nobody until it gives up.
        let retry = crate::state::retries(l);
        let label = match (l.window.as_deref(), l.error.as_str()) {
            _ if api => crew_core::status::error_label(&l.error),
            (Some(w), _) => crew_core::limits::window_label(w),
            (None, "billing_error") => "spend limit",
            (None, _) if usage => "rate limited",
            _ => "usage limit",
        };
        let Some(o) = r.as_object_mut() else { return };
        o.insert("limited".into(), json!({"error": l.error, "window": l.window, "label": label, "resets_at": l.resets_at,
                                          "next_try": l.next_try, "tries": l.tries, "usage": usage,
                                          "gave_up": l.gave_up, "api": api, "retry": retry, "detail": l.detail}));
        o.insert("armed".into(), json!(on));
        let retrying = retry && l.gave_up.is_none();
        if !on && !retrying && o.get("kind").and_then(Value::as_str) != Some("attend") {
            o.insert("kind".into(), json!("attend"));
            let mut chips: Vec<Value> = o.get("chips").and_then(Value::as_array).cloned().unwrap_or_default();
            chips.retain(|c| c.as_str() != Some("jump"));
            chips.insert(0, json!("jump"));
            o.insert("chips".into(), Value::Array(chips));
            lifted = true;
        }
    };
    let (mut rows, mut quiet) = (rows, quiet);
    rows.iter_mut().for_each(&mut mark);
    quiet.iter_mut().for_each(&mut mark);
    if !lifted {
        return (rows, quiet);
    }
    let (up, still): (Vec<Value>, Vec<Value>) = quiet.into_iter().partition(|r| r.get("kind").and_then(Value::as_str) == Some("attend"));
    rows.extend(up);
    let tier = |r: &Value| ["attend", "wilt", "running", "done", "quiet"].iter()
        .position(|t| r.get("kind").and_then(Value::as_str) == Some(*t)).unwrap_or(9);
    rows.sort_by_key(tier);
    // group() names an orphaned family on its first member: an old name goes.
    let mut still = still;
    for r in rows.iter_mut().chain(still.iter_mut()) {
        if let Some(o) = r.as_object_mut() {
            o.remove("famlabel");
        }
    }
    crew_core::families::group(rows, still)
}

/// `mark_limits` over the live resume.json and billing mode.
fn mark_limits_live(rows: Vec<Value>, quiet: Vec<Value>, files: &[crew_core::status::Pane]) -> (Vec<Value>, Vec<Value>) {
    let roots = armed_roots(&std::fs::read_to_string(resume_file()).unwrap_or_default());
    if roots.is_empty() && !files.iter().any(|f| f.limited.is_some()) {
        return (rows, quiet);
    }
    let usage = crate::usage::billing_mode() == "usage";
    mark_limits(rows, quiet, files, !roots.is_empty(), &|cwd| roots.contains(&worktree_root(cwd)), usage)
}

/// How many quiet working panes one build reads the screen of, at most.
const INTERRUPT_READS: usize = 4;
/// A pane whose screen was read and found busy (a long tool) is not read
/// again for this long, so it neither costs a read per build nor keeps an
/// interrupted pane from its turn.
const INTERRUPT_RECHECK_MS: u64 = 60_000;
/// When each pane's screen was last read for an interrupt, by surface.
static INTERRUPT_CHECKED: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

/// The suspects to read now, at most INTERRUPT_READS: those not read within
/// INTERRUPT_RECHECK_MS, never-read first, then the longest since a read.
fn interrupt_turn(suspects: Vec<crew_core::status::Pane>, checked: &HashMap<String, u64>, now: u64) -> Vec<crew_core::status::Pane> {
    let at = |p: &crew_core::status::Pane| checked.get(&p.surface.to_uppercase()).copied();
    let mut due: Vec<_> = suspects.into_iter().filter(|p| at(p).is_none_or(|t| now.saturating_sub(t) >= INTERRUPT_RECHECK_MS)).collect();
    due.sort_by_key(|p| at(p).unwrap_or(0));
    due.truncate(INTERRUPT_READS);
    due
}

/// A working pane whose turn ended with no Stop (an Esc) goes idle: each pane
/// quiet past crew_core::status::INTERRUPT_QUIET_MS that is still live has
/// its screen read (tmux capture-pane through the ask runner) and settled
/// (crew_core::status::settle_interrupted). The app's wall does the same with
/// the screens it already reads. A read that fails changes nothing.
pub fn settle_quiet() {
    let now = crew_core::history::now_ms();
    if !crew_core::status::interrupt_suspects(&state_dir(), now).is_empty() {
        settle_interrupts(&live_panes());
    }
}

/// `settle_quiet`, for the live panes a caller has already listed.
fn settle_interrupts(live: &[LivePane]) {
    use crate::ask::Runner;
    let dir = state_dir();
    let now = crew_core::history::now_ms();
    let hist = crew_core::history::dir();
    let suspects: Vec<_> = crew_core::status::interrupt_suspects(&dir, now).into_iter()
        .filter(|p| live.iter().any(|l| l.surface.eq_ignore_ascii_case(&p.surface)))
        .collect();
    if suspects.is_empty() {
        return;
    }
    let mut guard = INTERRUPT_CHECKED.lock().unwrap();
    let checked = guard.get_or_insert_with(HashMap::new);
    // Panes no longer suspect are forgotten, so the map stays small.
    checked.retain(|s, _| suspects.iter().any(|p| p.surface.eq_ignore_ascii_case(s)));
    let due = interrupt_turn(suspects, checked, now);
    for p in &due {
        checked.insert(p.surface.to_uppercase(), now);
    }
    drop(guard);
    for p in due {
        let argv = ["read-screen", "--surface", p.surface.as_str(), "--lines", "20"];
        let (rc, screen) = match crate::ask::Tmux::for_pane(&p.surface) {
            Some(t) => t.run(&argv),
            None => continue,
        };
        if rc == 0 {
            crew_core::status::settle_interrupted(&dir, &hist, &p, &screen, now);
        }
    }
}

/// A workspace runs when crew's pane files say so (ADR: crew's pane files
/// decide whether a pane is working): its live panes' files, rolled up. A
/// row's own `running` counts only for a workspace crew has no live file for. A
/// file whose pane is gone (closed, killed before its hooks ran) is not
/// counted: only panes `live` lists are.
pub fn apply_pane_running(wss: &mut [Value], live: &[LivePane], files: &[crew_core::status::Pane]) {
    for w in wss.iter_mut() {
        let ws = py_str(get(w, "id"));
        let mine: Vec<crew_core::status::Pane> = files.iter()
            .filter(|f| f.state != "ended" && f.ws.eq_ignore_ascii_case(&ws)
                && live.iter().any(|l| l.ws.eq_ignore_ascii_case(&ws) && l.surface.eq_ignore_ascii_case(&f.surface)))
            .cloned().collect();
        if mine.is_empty() {
            continue;
        }
        let working = crew_core::status::rollup_of(&mine).state == "working";
        if let Some(m) = w.as_object_mut() {
            m.insert("running".into(), json!(working));
        }
    }
}

pub fn build(o: &Opts) -> Value {
    let (plan_by_root, mut wss) = match &o.fixture {
        Some((p, w)) => (p.clone(), w.clone()),
        None => (plans(), workspaces(o.fast, o.selected.as_deref())),
    };
    // Each workspace's live panes and their files, before ranking: which is
    // working comes from them.
    let panes: Option<(Vec<LivePane>, Vec<crew_core::status::Pane>)> = if o.fixture.is_none() {
        let live = live_panes();
        settle_interrupts(&live);
        let files = crew_core::status::all(&state_dir());
        Some((live, files))
    } else {
        o.fixture_panes.clone()
    };
    if let Some((live, files)) = &panes {
        apply_pane_running(&mut wss, live, files);
    }
    let stale = wss.is_empty();
    let (rows, quiet) = if stale {
        (rank::rank_plans_only(&plan_by_root), Vec::new())
    } else {
        rank::rank(&wss, &plan_by_root, o.screens)
    };
    // Limit stops, after ranking: an unarmed one is lifted to attend. A
    // fixture's are its own: the live resume.json arms nothing there.
    let (rows, quiet) = match &panes {
        Some((_, files)) if o.fixture.is_none() => mark_limits_live(rows, quiet, files),
        Some((_, files)) => mark_limits(rows, quiet, files, false, &|_| false, crate::usage::billing_mode() == "usage"),
        None => (rows, quiet),
    };
    let mut all: Vec<Value> = rows.into_iter().chain(quiet.iter().cloned()).collect();
    // The app's muted, snoozed and tucked worktrees, and merged rows gone
    // idle (fixtures stay as given). A row that needs you breaks its snooze.
    if o.fixture.is_none() {
        crate::tucked::mark_live(&mut all);
        if let Some((_, files)) = &panes {
            crate::settle::mark_live(&mut all, files);
        }
    }
    crate::tucked::break_snoozes(&mut all);
    // Findings a plan's agent raised for the person (lookout raise): a chip on
    // the plan's card, after ranking, so both rank paths carry it and no
    // tier moves. A fixture reads reviews only from an explicit
    // LOOKOUT_REVIEWS_DIR, never the person's own (L10).
    if o.fixture.is_none() || std::env::var("LOOKOUT_REVIEWS_DIR").is_ok_and(|d| !d.is_empty()) {
        crate::raised::mark(&mut all, &crate::raised::counts());
    }
    // On tmux the diff chip stays: framed by the regatta app, the app runs it
    // and opens the review in the Dock's side column (plan board-tmux-chips).
    // Each workspace's panes: what each is doing, which owns the plan,
    // which has wandered past the pin.
    if let Some((live, files)) = &panes {
        mark_panes(&mut all, &plan_by_root, &wss, live, files);
        // Under each pane, the background sub-agents and runs it started.
        if o.fixture.is_none() {
            crate::agents::mark_agents(&mut all, files);
        }
    }
    let n = plan_by_root.len();
    let mut d = Map::new();
    d.insert("rows".into(), Value::Array(all));
    d.insert("quietCount".into(), json!(quiet.len()));
    d.insert("quiet".into(), json!(if !quiet.is_empty() { "" }
        else if stale { "no workspaces on the app's tmux yet — plan state only" }
        else { "nothing else in flight" }));
    d.insert("stamp".into(), json!(local_hms()));
    d.insert("stale".into(), json!(stale));
    d.insert("src".into(), json!(format!("{} plan{}", n, if n == 1 { "" } else { "s" })));
    // A fixture's board is its own: the live log is not part of it.
    d.insert("notes".into(), if o.fixture.is_some() { json!([]) } else { notes() });
    Value::Object(d)
}

/// Persist the row -> action-target map crew-board-intent resolves clicks from.
pub fn write_targets(d: &Value) {
    let mut targets = Map::new();
    for r in get(d, "rows").as_array().into_iter().flatten() {
        let mut t = Map::new();
        for k in ["id", "ref", "cwd", "pr_url", "slug", "name", "issue_url", "panes"] {
            t.insert(k.into(), r.get(k).cloned().unwrap_or(json!("")));
        }
        let key = match get(r, "id") {
            Value::Null => "null".to_string(),
            Value::Bool(b) => b.to_string(),
            v => py_str(v),
        };
        targets.insert(key, Value::Object(t));
    }
    save_json(&targets_file(), &Value::Object(targets));
}

fn print_state(d: &Value) {
    println!("{} · {}", py_str(get(d, "stamp")), py_str(get(d, "src")));
    for r in get(d, "rows").as_array().into_iter().flatten() {
        let name: String = py_str(get(r, "name")).chars().take(26).collect();
        let said: String = py_str(get(r, "said")).chars().take(76).collect();
        println!("  {:<8} {:<26} {}", py_str(get(r, "kind")), name, said);
    }
    if truthy(get(d, "quiet")) {
        println!("  {:<8} {}", "quiet", py_str(get(d, "quiet")));
    }
    let notes = get(d, "notes").as_array().cloned().unwrap_or_default();
    if !notes.is_empty() {
        println!("notifications · last {}h", crew_core::notifications::RECENT_HOURS);
        for n in notes {
            let mark = if get(&n, "shown") == &json!(false) { "not shown" } else { "" };
            println!("  {:<9} {} · {}", mark, py_str(get(&n, "title")), py_str(get(&n, "body")));
        }
    }
}

fn flag(args: &[String], f: &str) -> bool {
    args.iter().any(|a| a == f)
}

fn after(args: &[String], f: &str) -> Option<String> {
    let i = args.iter().position(|a| a == f)?;
    args.get(i + 1).cloned()
}

fn cmd_state(args: &[String]) -> i32 {
    let fixture = if flag(args, "--fixture") {
        let Some(path) = after(args, "--fixture") else {
            eprintln!("crew-board: --fixture needs a file");
            return 1;
        };
        match load_fixture(&path) {
            Ok(fx) => Some(fx),
            Err(e) => {
                eprintln!("crew-board: {e}");
                return 1;
            }
        }
    } else {
        None
    };
    let o = Opts {
        screens: flag(args, "--screens"),
        fast: flag(args, "--fast"),
        // Python's `if forced`: an empty id is no override.
        selected: after(args, "--selected").filter(|s| !s.is_empty()),
        fixture_panes: after(args, "--fixture").filter(|_| fixture.is_some()).and_then(|p| load_fixture_panes(&p)),
        fixture,
    };
    let d = build(&o);
    if flag(args, "--json") {
        println!("{}", pyjson::dumps_indent(&d, 2));
    } else {
        print_state(&d);
    }
    0
}

fn cmd_write_targets(args: &[String]) -> i32 {
    let mut body = String::new();
    let read = match args.get(1) {
        Some(p) => std::fs::read_to_string(p).map(|s| body = s),
        None => std::io::stdin().read_to_string(&mut body).map(|_| ()),
    };
    if let Err(e) = read {
        eprintln!("crew-board: {e}");
        return 1;
    }
    match serde_json::from_str::<Value>(&body) {
        Ok(d) => {
            write_targets(&d);
            0
        }
        Err(e) => {
            eprintln!("crew-board: the state is not JSON: {e}");
            1
        }
    }
}

/// A served page's URL: the running server's port, else the pin it will take.
fn page_url(path: &str) -> String {
    let port = crate::server::current().map(|c| c.0).unwrap_or_else(|| {
        std::env::var("CREW_INTENT_PORT").ok().and_then(|s| s.trim().parse().ok()).unwrap_or(7345)
    });
    format!("http://127.0.0.1:{port}{path}")
}

/// Start the intent server unless one answers, and wait briefly for it. It
/// runs from $HOME, detached: a server left in a worktree's directory outlives
/// the worktree, and every node child it starts then dies on a missing cwd.
fn ensure_server() -> bool {
    if crate::server::current().is_some() {
        return true;
    }
    // Its stderr goes to the server log, where a failure below sends people:
    // the reasons it cannot start (no port, no token file) are printed there.
    if crate::server::spawn_server(None).is_err() {
        return false;
    }
    // One deadline for the whole wait; each look gets a short timeout of its
    // own, so a slow answer cannot stretch it.
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if crate::server::current_within(left.min(Duration::from_millis(300)).max(Duration::from_millis(50))).is_some() {
            return true;
        }
    }
    false
}

/// Open a served page (/board, /usage) in the browser.
fn open_page(path: &str) -> i32 {
    if !ensure_server() {
        eprintln!("seamux crew-board: the intent server did not start; see {}", crate::server::log_file().display());
        return 1;
    }
    let url = page_url(path);
    let (ok, text) = match crate::companion::open_in_browser(&url) {
        Ok(_) => (true, String::new()),
        Err(e) => (false, e),
    };
    if ok {
        println!("{url}");
        0
    } else {
        eprintln!("seamux crew-board: could not open {url}: {text}");
        1
    }
}

pub fn main(args: &[String]) -> i32 {
    match args.first().map(String::as_str).unwrap_or("state") {
        "state" => cmd_state(args),
        "write-targets" => cmd_write_targets(args),
        "open" => open_page("/board"),
        "usage" => open_page("/usage"),
        _ => {
            println!("{DOC}");
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The raised chip, through build() as the board runs it: a plan whose
    // review holds a raised finding gets "⚑ N raised", and nothing else on
    // its row moves. The reviews are a temp LOOKOUT_REVIEWS_DIR (L10).
    #[test]
    fn a_plan_with_a_raised_finding_wears_the_raised_chip_through_build() {
        let dir = std::env::temp_dir().join(format!("board-raised-build-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Put back however the test ends: other build() tests in this binary
        // must not read this folder after it is gone.
        struct Restore(Option<std::ffi::OsString>);
        impl Drop for Restore {
            fn drop(&mut self) {
                match self.0.take() {
                    Some(v) => std::env::set_var("LOOKOUT_REVIEWS_DIR", v),
                    None => std::env::remove_var("LOOKOUT_REVIEWS_DIR"),
                }
            }
        }
        let _restore = Restore(std::env::var_os("LOOKOUT_REVIEWS_DIR"));
        std::env::set_var("LOOKOUT_REVIEWS_DIR", &dir);
        let mut plans = Map::new();
        plans.insert("/w/raised-chip".into(), json!({"slug": "raised-chip", "phase": "implementing", "gate": {"allow": true},
            "progress": {"open": [{"title": "Runs"}]}}));
        let o = Opts { screens: false, fast: false, selected: None, fixture: Some((plans, Vec::new())), fixture_panes: None };
        let row = |d: &Value| d["rows"].as_array().unwrap().iter().find(|r| r["slug"] == "raised-chip").cloned().unwrap();
        let before = row(&build(&o));
        std::fs::write(dir.join("raised-chip-inc1.json"), json!({"id": "raised-chip-inc1", "source": {"plan": "raised-chip"},
            "findings": [{"id": "f1", "status": "open", "raised": {"why": "unsure", "at": "2026-12-18T12:00:00.000Z"}}]}).to_string()).unwrap();
        let after = row(&build(&o));
        let chips: Vec<&Value> = after["signals"].as_array().unwrap().iter().filter(|s| s["t"] == "⚑ 1 raised").collect();
        assert_eq!(chips.len(), 1, "{after}");
        assert_eq!((chips[0]["c"].as_str(), chips[0].get("a")), (Some(crate::raised::AMBER), None), "a status signal, drawn on bare cards");
        for k in ["kind", "badge", "tier", "said", "id"] {
            assert_eq!(before.get(k), after.get(k), "{k} moved: {before} → {after}");
        }
        std::fs::remove_file(dir.join("raised-chip-inc1.json")).unwrap();
        assert!(!row(&build(&o))["signals"].as_array().unwrap().iter().any(|s| s["t"] == "⚑ 1 raised"), "a close clears it");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_tmux_row_wears_the_colour_crew_color_registered_for_its_root() {
        let rows = vec![
            crew_core::backend::WorkspaceRow { id: "W1".into(), title: "shop".into(), cwd: "/w/shop".into() },
            crew_core::backend::WorkspaceRow { id: "W2".into(), title: "api".into(), cwd: "/w/api".into() },
        ];
        // W1's facts pin its root elsewhere (a folder that exists, or the pin
        // is not followed): the colour is the pinned root's.
        let pinned = std::env::temp_dir().join(format!("board-colour-root-{}", std::process::id()));
        std::fs::create_dir_all(&pinned).unwrap();
        let pinned_s = pinned.to_string_lossy().into_owned();
        let mut facts = Facts::new();
        facts.insert("W1".into(), (format!("root:{pinned_s} ci:pass"), Value::Null));
        let asked = std::cell::RefCell::new(Vec::new());
        let color = |root: &str| {
            asked.borrow_mut().push(root.to_string());
            (root == pinned_s).then(|| "#2aa198".to_string())
        };
        let out = tmux_rows(&rows, &[], None, &|_| None, &facts, &color);
        assert_eq!(out[0]["color"], "#2aa198");
        assert_eq!(out[1]["color"], "", "no registered colour: none");
        assert_eq!(asked.borrow().as_slice(), &[pinned_s.clone(), "/w/api".to_string()]);
        let _ = std::fs::remove_dir_all(&pinned);
    }

    #[test]
    fn tmux_rows_come_from_the_registry_with_git_state_and_no_pr() {
        use crew_core::backend::{PaneRow, WorkspaceRow};
        // A repo of its own on a named branch: CI checks a pull request out
        // on a detached HEAD, where this checkout has no branch.
        let dir = std::env::temp_dir().join(format!("crew-board-rows-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| std::process::Command::new("git").arg("-C").arg(&dir).args(args).output().unwrap();
        git(&["init", "-q", "-b", "dev/rows"]);
        git(&["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"]);
        let here = dir.to_string_lossy().into_owned();
        let rows = vec![
            WorkspaceRow { id: "W1".into(), title: "shop".into(), cwd: here.clone() },
            WorkspaceRow { id: "W2".into(), title: "".into(), cwd: "".into() },
        ];
        let live = vec![PaneRow { id: "P1".into(), workspace: "w1".into(), cwd: here.clone(), label: "Claude".into() }];
        let out = tmux_rows(&rows, &live, Some("W2"), &|_| None, &Facts::new(), &|_| None);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["id"], "W1");
        assert_eq!(out[0]["title"], "shop");
        assert_eq!(out[0]["cwd"], here.as_str());
        assert_eq!(out[0]["running"], false, "a live pane with no file is no work");
        let working = |id: &str| { let mut p = crew_core::status::Pane::new("W1", id); p.state = "working".into(); Some(p) };
        let busy = tmux_rows(&rows, &live, Some("W2"), &working, &Facts::new(), &|_| None);
        assert_eq!(busy[0]["running"], true, "its pane's file says working, matched in any case");
        assert_eq!(out[0]["pr"], "none");
        assert_eq!(out[0]["branch"], "dev/rows", "the repo's branch");
        assert_eq!(out[1]["title"], "W2", "no title: its id");
        assert_eq!((out[1]["running"].clone(), out[1]["selected"].clone(), out[1]["branch"].clone()), (json!(false), json!(true), json!("none")));
        assert_eq!(out[0]["desc"], "", "no pane file: no phase");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_tmux_pane_that_asks_puts_its_row_in_phase_waiting() {
        use crew_core::backend::{PaneRow, WorkspaceRow};
        let rows = vec![WorkspaceRow { id: "W1".into(), title: "shop".into(), cwd: "".into() }];
        let live = vec![
            PaneRow { id: "P1".into(), workspace: "W1".into(), cwd: "".into(), label: "Claude".into() },
            PaneRow { id: "P2".into(), workspace: "W1".into(), cwd: "".into(), label: "Claude".into() },
        ];
        let at = |p1: &'static str, p2: &'static str| {
            move |id: &str| {
                let st = if id == "P1" { p1 } else { p2 };
                crew_core::status::Pane::from_json(&json!({"ws": "W1", "surface": id, "state": st}))
            }
        };
        assert_eq!(tmux_rows(&rows, &live, None, &at("working", "needs_input"), &Facts::new(), &|_| None)[0]["desc"], "phase:waiting");
        assert_eq!(tmux_rows(&rows, &live, None, &at("working", "idle"), &Facts::new(), &|_| None)[0]["desc"], "phase:working");
        assert_eq!(tmux_rows(&rows, &live, None, &at("idle", "idle"), &Facts::new(), &|_| None)[0]["desc"], "");
        // crew-sync's tokens and PR ride along; its stale phase gives way to the panes'.
        let mut facts = Facts::new();
        facts.insert("W1".into(), ("ci:fail phase:working jira:x".into(), json!({"n": 12, "state": "OPEN", "url": "https://x/12"})));
        let r = &tmux_rows(&rows, &live, None, &at("needs_input", "idle"), &facts, &|_| None)[0];
        assert_eq!(r["desc"], "ci:fail jira:x phase:waiting");
        assert_eq!((r["pr"].clone(), r["pr_state"].clone(), r["pr_url"].clone()), (json!("12"), json!("open"), json!("https://x/12")));
    }

    fn live(ws: &str, surface: &str, cwd: &str, label: &str, agent: Option<(&str, &str)>) -> LivePane {
        LivePane {
            ws: ws.into(),
            surface: surface.into(),
            cwd: cwd.into(),
            label: label.into(),
            agent: agent.map(|a| a.0.to_string()),
            state: agent.map(|a| a.1.to_string()).unwrap_or_default(),
            model: None,
            profile: None,
            ungated: false,
        }
    }

    #[test]
    fn a_pane_row_carries_its_launchs_model_profile_and_ungated_mark() {
        let list = json!({"items": [{"kind": "terminal", "lifecycle": "running", "cwd": "", "label": "agy",
            "projections": [{"panel_id": "P1", "workspace_id": "W"}],
            "agents": [{"kind": "agy", "state": "working", "model": "gemini-4-neon", "profile": "zz-no-such-profile", "ungated": true}]},
            {"kind": "terminal", "lifecycle": "running", "cwd": "", "label": "zsh",
            "projections": [{"panel_id": "P2", "workspace_id": "W"}], "agents": [{"kind": "claude", "state": "idle"}]}]});
        let live = live_panes_of(&list);
        assert_eq!((live[0].model.as_deref(), live[0].profile.as_deref(), live[0].ungated), (Some("gemini-4-neon"), Some("zz-no-such-profile"), true));
        assert_eq!((live[1].model.clone(), live[1].profile.clone(), live[1].ungated), (None, None, false));
        let mut rows = vec![json!({"id": "W"})];
        mark_panes(&mut rows, &Map::new(), &[], &live, &[]);
        let ps = rows[0]["panes"].as_array().unwrap();
        let agy = ps.iter().find(|p| p["surface"] == "P1").unwrap();
        assert_eq!((agy["kind"].clone(), agy["model"].clone(), agy["profile"].clone(), agy["ungated"].clone()),
            (json!("agy"), json!("gemini-4-neon"), json!("zz-no-such-profile"), json!(true)));
        // A profile the registry doesn't have gets no slot map.
        assert!(agy.get("slots").is_none());
        let plain = ps.iter().find(|p| p["surface"] == "P2").unwrap();
        assert!(plain.get("model").is_none() && plain.get("profile").is_none() && plain.get("ungated").is_none());
    }

    fn file(ws: &str, surface: &str, state: &str, at: u64) -> crew_core::status::Pane {
        crew_core::status::Pane { state: state.into(), at, ..crew_core::status::Pane::new(ws, surface) }
    }

    fn stopped(ws: &str, surface: &str, window: Option<&str>) -> crew_core::status::Pane {
        let mut p = file(ws, surface, "idle", 5);
        p.limited = Some(crew_core::status::Limited { error: "rate_limit".into(), session: "s".into(), at: 5,
            window: window.map(String::from), resets_at: Some(9_000_000), tries: 0, next_try: None, gave_up: None, detail: None });
        p
    }

    #[test]
    fn an_unarmed_limit_stop_is_lifted_and_an_armed_one_keeps_its_tier() {
        let row = |id: &str, kind: &str, cwd: &str| json!({"id": id, "kind": kind, "cwd": cwd, "chips": ["diff", "wake"]});
        let rows = vec![row("A", "attend", "/w/a"), row("R", "running", "/w/r")];
        let quiet = vec![row("Q1", "quiet", "/w/q1"), row("Q2", "quiet", "/w/q2")];
        // Untouched with no limit stop at all.
        let (r, q) = mark_limits(rows.clone(), quiet.clone(), &[file("Q1", "s1", "idle", 1)], false, &|_| false, false);
        assert_eq!((r, q), (rows.clone(), quiet.clone()));
        // Armed with no stop: the row says so for its menu, and keeps its place.
        let (r, _) = mark_limits(rows.clone(), quiet.clone(), &[], true, &|cwd| cwd == "/w/r", false);
        assert_eq!((r[1]["id"].as_str(), r[1]["armed"].as_bool(), r[0].get("armed")), (Some("R"), Some(true), None));
        let files = [stopped("Q1", "s1", Some("five_hour")), stopped("Q2", "s2", Some("seven_day"))];
        let (r, q) = mark_limits(rows, quiet, &files, true, &|cwd| cwd == "/w/q2", false);
        let ids: Vec<&str> = r.iter().map(|x| x["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["A", "Q1", "R"], "the unarmed stop joins the attend tier, after what was there");
        assert_eq!(r[1]["kind"], "attend");
        assert_eq!(r[1]["chips"], json!(["jump", "diff", "wake"]), "its first verb is to go to it");
        assert_eq!(r[1]["limited"]["label"], "5h limit");
        assert_eq!((r[1]["armed"].clone(), r[1]["limited"]["resets_at"].clone()), (json!(false), json!(9_000_000)));
        assert_eq!(q.len(), 1);
        assert_eq!((q[0]["id"].as_str(), q[0]["kind"].as_str(), q[0]["armed"].as_bool()), (Some("Q2"), Some("quiet"), Some(true)));
        assert_eq!(q[0]["limited"]["label"], "weekly limit");
    }

    #[test]
    fn an_api_error_being_retried_keeps_its_tier_until_the_app_gives_up() {
        let row = |id: &str| json!({"id": id, "kind": "quiet", "cwd": format!("/w/{id}"), "chips": []});
        let api = |ws: &str, error: &str, gave_up: Option<&str>| {
            let mut p = stopped(ws, "s", None);
            let l = p.limited.as_mut().unwrap();
            l.error = error.into();
            l.resets_at = None;
            l.detail = Some("Overloaded".into());
            l.gave_up = gave_up.map(String::from);
            p
        };
        let files = [api("O", "overloaded", None), api("G", "server_error", Some("3 tries did not get through")), api("L", "authentication_failed", None)];
        let (r, q) = mark_limits(vec![], vec![row("O"), row("G"), row("L")], &files, false, &|_| false, false);
        let ids = |v: &[Value]| v.iter().map(|x| x["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(ids(&q), ["O"], "a retry under way waits for nobody");
        assert_eq!(ids(&r), ["G", "L"], "given up, or never retried: it needs you");
        assert_eq!((q[0]["limited"]["label"].as_str(), q[0]["limited"]["retry"].as_bool(), q[0]["limited"]["api"].as_bool()),
                   (Some("API overloaded"), Some(true), Some(true)));
        assert_eq!(q[0]["limited"]["detail"], "Overloaded");
        assert_eq!((r[1]["limited"]["label"].as_str(), r[1]["limited"]["retry"].as_bool()), (Some("logged out"), Some(false)));
    }

    #[test]
    fn a_lifted_workstream_moves_its_family_card() {
        let fam = |id: &str, kind: &str, role: &str| json!({"id": id, "kind": kind, "cwd": format!("/w/{id}"), "chips": [],
                                                           "family": "f", "famrole": role});
        let (rows, quiet) = crew_core::families::group(
            vec![json!({"id": "X", "kind": "running", "cwd": "/w/x", "chips": []})],
            vec![fam("P", "quiet", "parent"), fam("C", "quiet", "child")]);
        assert!(rows.len() == 1 && quiet.len() == 2, "an all-quiet family stays quiet");
        let (r, q) = mark_limits(rows, quiet, &[stopped("C", "s", None)], false, &|_| false, true);
        let ids: Vec<&str> = r.iter().map(|x| x["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["P", "C", "X"], "the family moves up as one, its parent leading");
        assert!(q.is_empty());
        assert_eq!((r[0]["famtier"].as_str(), r[1]["famkid"].as_bool()), (Some("attend"), Some(true)));
        assert_eq!(r[1]["limited"]["label"], "rate limited", "usage billing with no window");
        assert!(armed_roots(r#"{"version":1,"entries":[{"path":"/w/a","at":1},{"at":2}]}"#).contains("/w/a"));
        assert!(armed_roots("nope").is_empty());
    }

    #[test]
    fn a_row_lists_two_claudes_and_a_terminal() {
        // A pin whose directory exists: a dead one is not followed.
        let one = std::env::temp_dir().join(format!("board-pin-{}", std::process::id()));
        std::fs::create_dir_all(one.join("sub")).unwrap();
        let one = std::fs::canonicalize(&one).unwrap().to_string_lossy().into_owned();
        let mut rows = vec![json!({"id": "W1"}), json!({"id": "W2"}), json!({"id": "W3"})];
        let mut plans = Map::new();
        plans.insert("/w/one".into(), json!({"slug": "p", "phase": "implementing", "owner": {"workspace": "w1", "surface": "s-own"}}));
        plans.insert("/w/old".into(), json!({"slug": "q", "phase": "done", "owner": {"workspace": "W2", "surface": "S-X"}}));
        let wss = vec![json!({"id": "W1", "description": format!("ci:green root:{one}")}), json!({"id": "W2", "description": ""})];
        let live = vec![
            live("W1", "S-TERM", "/elsewhere", "cargo test", None),
            live("W1", "S-OWN", &format!("{one}/sub"), "Claude Code", Some(("claude", "idle"))),
            live("W1", "S-TWO", &one, "Claude Code", Some(("claude", "working"))),
            live("W2", "S-X", "/anywhere", "Claude Code", Some(("claude", "unknown"))),
        ];
        // The owner's hooks say it waits on you, and the list's idle loses to them;
        // S-TWO has no file, so the list's working stands.
        let files = vec![file("W1", "S-OWN", "needs_input", 1_000), file("W9", "S-GONE", "working", 5)];
        mark_panes(&mut rows, &plans, &wss, &live, &files);
        assert_eq!(
            rows[0]["panes"],
            json!([
                {"surface": "S-OWN", "kind": "claude", "state": "needs_input", "since": 1000, "asked": false,
                 "what": "Claude Code", "plan": "p"},
                {"surface": "S-TWO", "kind": "claude", "state": "working", "since": 0, "asked": false, "what": "Claude Code"},
                {"surface": "S-TERM", "kind": "term", "state": "shell", "since": 0, "asked": false, "what": "cargo test",
                 "outside": true},
            ])
        );
        // A done plan tags nothing, and a workspace with no pin has no outside.
        assert_eq!(
            rows[1]["panes"],
            json!([{"surface": "S-X", "kind": "claude", "state": "", "since": 0, "asked": false, "what": "Claude Code"}])
        );
        // A workspace with no running pane lists none.
        assert!(rows[2].get("panes").is_none());
    }

    #[test]
    fn an_asked_pane_leads_and_an_ended_claude_is_a_terminal() {
        let mut rows = vec![json!({"id": "W1"})];
        let live = vec![
            live("W1", "A", "", "Claude Code", Some(("claude", "working"))),
            live("W1", "B", "", "zsh", None),
            live("W1", "C", "", "Claude Code", Some(("claude", "idle"))),
        ];
        let mut asked = file("W1", "C", "idle", 7);
        asked.asked = Some("Ship it?".into());
        // B's Claude exited; its pane is a shell now.
        let files = vec![asked, file("W1", "B", "ended", 3)];
        mark_panes(&mut rows, &Map::new(), &[], &live, &files);
        let got: Vec<(&str, &str, &str)> = rows[0]["panes"].as_array().unwrap().iter()
            .map(|p| (p["surface"].as_str().unwrap(), p["kind"].as_str().unwrap(), p["state"].as_str().unwrap()))
            .collect();
        assert_eq!(got, [("C", "claude", "idle"), ("A", "claude", "working"), ("B", "term", "shell")]);
        assert_eq!(rows[0]["panes"][0]["asked"], true);
    }

    /// A busy pane read a moment ago waits its turn; never-read panes go first.
    #[test]
    fn interrupt_reads_skip_a_pane_read_recently_and_take_the_unread_first() {
        let p = |s: &str| crew_core::status::Pane::new("W1", s);
        let now = 1_000_000;
        let checked = HashMap::from([("BUSY".to_string(), now - 5_000), ("OLD".to_string(), now - INTERRUPT_RECHECK_MS - 1)]);
        let got: Vec<String> = interrupt_turn(vec![p("busy"), p("old"), p("new")], &checked, now).into_iter().map(|p| p.surface).collect();
        assert_eq!(got, ["new", "old"]);
        let many: Vec<_> = (0..9).map(|i| p(&format!("P{i}"))).collect();
        assert_eq!(interrupt_turn(many, &HashMap::new(), now).len(), INTERRUPT_READS);
    }

    /// crew's pane files decide working (ADR): a row's own running counts only where
    /// crew has no live file, and a file whose pane is gone is not counted.
    #[test]
    fn running_comes_from_the_live_panes_files_and_the_row_only_without_one() {
        let mut wss = vec![
            json!({"id": "W1", "running": true}),  // the row says running, crew says idle
            json!({"id": "W2", "running": false}), // crew says working
            json!({"id": "W3", "running": true}),  // no file: the row's word stands
            json!({"id": "W4", "running": false}), // only a closed pane's file
        ];
        let live = vec![
            live("W1", "A", "", "Claude Code", Some(("claude", "working"))),
            live("w2", "b", "", "Claude Code", None),
            live("W3", "C", "", "Claude Code", Some(("claude", "working"))),
        ];
        let files = vec![file("W1", "A", "idle", 5), file("W2", "B", "working", 5), file("W4", "GONE", "working", 5)];
        apply_pane_running(&mut wss, &live, &files);
        let got: Vec<bool> = wss.iter().map(|w| w["running"].as_bool().unwrap()).collect();
        assert_eq!(got, [false, true, true, false]);
    }

    #[test]
    fn without_a_pane_list_a_row_lists_its_plan_owners() {
        let mut rows = vec![json!({"id": "W1"})];
        let mut plans = Map::new();
        plans.insert("/w/a".into(), json!({"slug": "a", "phase": "implementing", "owner": {"workspace": "W1", "surface": "S"}}));
        plans.insert("/w/b".into(), json!({"slug": "b", "phase": "planning", "owner": {"workspace": "W1", "surface": "S"}}));
        mark_panes(&mut rows, &plans, &[], &[], &[]);
        assert_eq!(
            rows[0]["panes"],
            json!([{"surface": "S", "kind": "claude", "state": "", "since": 0, "asked": false, "what": "", "plan": "a, b"}])
        );
    }

    #[test]
    fn live_panes_come_from_running_terminals() {
        let v = json!({"items": [
            {"kind": "terminal", "lifecycle": "running", "cwd": "/w", "label": "cargo test",
             "projections": [{"workspace_id": "W", "panel_id": "S1"}], "agents": []},
            {"kind": "terminal", "lifecycle": "running", "cwd": "/w", "label": "Claude Code",
             "projections": [{"workspace_id": "W", "panel_id": "S2"}], "agents": [{"kind": "claude", "state": "unknown"}]},
            {"kind": "terminal", "lifecycle": "exited", "projections": [{"workspace_id": "W", "panel_id": "S3"}]},
            {"kind": "browser", "lifecycle": "running", "projections": [{"workspace_id": "W", "panel_id": "S4"}]},
        ]});
        let got = live_panes_of(&v);
        assert_eq!(got.len(), 2);
        assert_eq!((got[0].label.as_str(), got[0].agent.clone()), ("cargo test", None));
        assert_eq!((got[1].agent.as_deref(), got[1].state.as_str()), (Some("claude"), "unknown"));
    }
}
